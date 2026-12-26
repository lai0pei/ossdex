"""GitHub client for the collector: GraphQL search and lookups with rate-limit handling.

Safe to share across worker threads (`OSSDEX_FETCH_WORKERS`). A primary-limit reset within
`max_auto_wait` is waited out (shared across all workers); a farther one raises `RateLimited` so
the run stops cleanly and can be resumed. Secondary limits back off, drop to 1 worker for the rest
of the run, and retry. 5xx errors back off and retry. The token is only ever sent in the
Authorization header: it is never logged.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
from collections.abc import Callable
from datetime import datetime

import httpx
from ossdex_core.config import load_settings, user_agent

log = logging.getLogger("ossdex.github")

API = "https://api.github.com"
MAX_AUTO_WAIT = 120.0  # seconds we wait for a limit reset on our own
MIN_REMAINING = 50  # stop issuing requests when fewer points are left
RETRIES = 3
SEARCH_PAGE = 100
MIN_SEARCH_PAGE = 25  # GitHub timing out on big pages: halve down to this, then give up
README_BATCH = 20
REPO_LOOKUP_BATCH = 20
DEFAULT_WORKERS = 3
README_FILES = ("README.md", "readme.md", "README.rst", "README")


class GithubError(RuntimeError):
    pass


class ServerError(GithubError):
    """GitHub could not answer (5xx, or a body that is not JSON) even after retries."""


class RateLimited(GithubError):
    def __init__(self, reset_at: float | None, message: str):
        super().__init__(message)
        self.reset_at = reset_at  # epoch seconds, if known


class BudgetExhausted(GithubError):
    pass


REPO_FIELDS = """
  databaseId id nameWithOwner url description homepageUrl
  primaryLanguage { name }
  repositoryTopics(first: 20) { nodes { topic { name } } }
  licenseInfo { spdxId key }
  stargazerCount forkCount openIssues: issues(states: OPEN) { totalCount }
  pushedAt createdAt isArchived isFork isMirror isTemplate
  parent { databaseId nameWithOwner }
  fundingLinks { platform url }
"""

LIGHT_FIELDS = """
  databaseId id nameWithOwner url
  licenseInfo { spdxId key }
  stargazerCount forkCount
  pushedAt isArchived isFork isMirror isTemplate
  parent { databaseId nameWithOwner }
"""

RATE = "rateLimit { cost remaining resetAt }"

SEARCH = ("query($q: String!, $first: Int!, $after: String) { " + RATE +
          " search(query: $q, type: REPOSITORY, first: $first, after: $after) {"
          " repositoryCount pageInfo { hasNextPage endCursor }"
          " nodes { ... on Repository { " + REPO_FIELDS + " } } } }")
COUNT = ("query($q: String!) { " + RATE +
         " search(query: $q, type: REPOSITORY, first: 1) { repositoryCount } }")
TOP = ("query($q: String!) { " + RATE +
       " search(query: $q, type: REPOSITORY, first: 1) {"
       " repositoryCount nodes { ... on Repository { stargazerCount } } } }")
NODES = ("query($ids: [ID!]!) { " + RATE +
         " nodes(ids: $ids) { ... on Repository { " + REPO_FIELDS + " } } }")
NODES_LIGHT = ("query($ids: [ID!]!) { " + RATE +
               " nodes(ids: $ids) { ... on Repository { " + LIGHT_FIELDS + " } } }")


def _epoch(iso: str | None) -> float | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso).timestamp()
    except ValueError:
        return None


def _header_reset(resp: httpx.Response, now: float) -> float | None:
    retry_after = resp.headers.get("retry-after")
    if retry_after:
        try:
            return now + float(retry_after)
        except ValueError:
            pass
    reset = resp.headers.get("x-ratelimit-reset")
    if reset:
        try:
            return float(reset)
        except ValueError:
            pass
    return None


def _default_workers() -> int:
    raw = os.environ.get("OSSDEX_FETCH_WORKERS")
    try:
        return max(1, int(raw)) if raw else DEFAULT_WORKERS
    except ValueError:
        return DEFAULT_WORKERS


class GitHub:
    def __init__(self, token: str, *, client: httpx.Client | None = None,
                 sleep: Callable[[float], None] = time.sleep,
                 now: Callable[[], float] = time.time, min_interval: float = 0.25,
                 budget: int | None = None, base_url: str = API,
                 workers: int | None = None, max_auto_wait: float = MAX_AUTO_WAIT):
        if not token:
            raise GithubError("a GitHub token is required: set GITHUB_TOKEN in .env "
                              "(or log in with `gh auth login`)")
        self.http = client or httpx.Client(
            timeout=60, headers={"Authorization": f"Bearer {token}", "User-Agent": user_agent(load_settings()),
                                 "Accept": "application/vnd.github+json"})
        self.sleep, self.now, self.min_interval = sleep, now, min_interval
        self.budget, self.base_url = budget, base_url.rstrip("/")
        self.workers = max(1, _default_workers() if workers is None else int(workers))
        self.max_auto_wait = max_auto_wait
        self.backed_off = False
        self.remaining: int | None = None
        self.reset_at: float | None = None
        self.spent = 0
        self.requests = 0
        self._next_start = 0.0
        self._paused_until = 0.0
        self._lock = threading.Lock()
        self.search_first = SEARCH_PAGE

    # ---- plumbing ----

    def _plan_wait_locked(self, reset_at: float | None, why: str, now: float) -> float:
        target = (reset_at + 1.0) if reset_at is not None else (now + 60.0)
        if self._paused_until > now and target <= self._paused_until + 1.0:
            return self._paused_until - now
        wait = target - now
        if wait > self.max_auto_wait:
            raise RateLimited(
                reset_at,
                f"GitHub rate limit ({why}); resets in {int(wait)}s. "
                "Run the command again later to resume.",
            )
        wait = max(wait, 0.0)
        self._paused_until = max(self._paused_until, now + wait)
        log.info("rate limit (%s): waiting %.0fs", why, wait)
        return wait

    def _wait_for_reset(self, reset_at: float | None, why: str) -> None:
        with self._lock:
            before = self.now()
            wait = self._plan_wait_locked(reset_at, why, before)
        if wait > 0:
            self.sleep(wait)
            if wait >= 0.05 and self.now() - before < 0.001:
                with self._lock:
                    if self._paused_until <= before + wait + 1e-6:
                        self._paused_until = 0.0

    def _back_off_workers(self) -> None:
        with self._lock:
            if self.workers > 1:
                self.workers = 1
                self.backed_off = True
                log.warning("secondary rate limit hit: dropping to 1 worker for the rest of this run")

    def _before(self) -> None:
        while True:
            with self._lock:
                if self.budget is not None and self.spent >= self.budget:
                    raise BudgetExhausted(f"used the {self.budget}-point budget for this run")
                now = self.now()
                if self._paused_until > now:
                    wait = self._paused_until - now
                    recheck = True
                elif self.remaining is not None and self.remaining < MIN_REMAINING:
                    wait = self._plan_wait_locked(self.reset_at, f"only {self.remaining} points left", now)
                    self.remaining = None
                    recheck = True
                else:
                    slot = max(now, self._next_start)
                    self._next_start = slot + self.min_interval
                    wait = slot - now
                    if wait <= 0:
                        return
                    recheck = False
            self.sleep(wait)
            if wait >= 0.05 and self.now() - now < 0.001:
                with self._lock:
                    if self._paused_until <= now + wait + 1e-6:
                        self._paused_until = 0.0
                return
            if not recheck:
                with self._lock:
                    if self.budget is not None and self.spent >= self.budget:
                        raise BudgetExhausted(f"used the {self.budget}-point budget for this run")
                    if self._paused_until <= self.now():
                        return

    def _send(self, method: str, url: str, **kw) -> httpx.Response:
        for attempt in range(1, RETRIES + 2):
            self._before()
            try:
                resp = self.http.request(method, url, **kw)
            except httpx.TransportError as e:
                if attempt > RETRIES:
                    raise GithubError(f"network error: {type(e).__name__}") from e
                self.sleep(2.0 * attempt)
                continue
            finally:
                with self._lock:
                    self.requests += 1
            if resp.status_code in (403, 429):
                retry_after = resp.headers.get("retry-after")
                reset = resp.headers.get("x-ratelimit-reset")
                if resp.headers.get("x-ratelimit-remaining") == "0" and reset:
                    self._wait_for_reset(float(reset), "primary limit")
                elif retry_after:
                    self._back_off_workers()
                    self._wait_for_reset(self.now() + float(retry_after), "retry-after")
                elif resp.status_code == 403 and "rate limit" not in resp.text.lower():
                    raise GithubError(f"GitHub {resp.status_code}: {resp.text[:200]}")
                else:
                    self._back_off_workers()
                    self._wait_for_reset(self.now() + 60.0 * attempt, "secondary limit")
                if attempt > RETRIES:
                    raise RateLimited(None, "GitHub keeps rate limiting; try again later")
                continue
            if resp.status_code >= 500:
                if attempt > RETRIES:
                    raise ServerError(f"GitHub {resp.status_code} after {RETRIES} retries")
                self.sleep(2.0 ** attempt)
                continue
            return resp
        raise GithubError("unreachable")  # pragma: no cover

    def graphql(self, query: str, variables: dict | None = None) -> dict:
        """Run a query and return its `data`. A NOT_FOUND error just leaves that field null (a
        deleted repo); any other error (a timeout, "something went wrong", a blocked repo) is
        retried with a backoff and then raised, so a half-answered query is never used."""
        for attempt in range(1, RETRIES + 2):
            resp = self._send("POST", f"{self.base_url}/graphql",
                              json={"query": query, "variables": variables or {}})
            if resp.status_code == 401:
                raise GithubError("GitHub rejected the token (401): check GITHUB_TOKEN")
            if resp.status_code != 200:
                raise GithubError(f"GitHub GraphQL {resp.status_code}: {resp.text[:200]}")
            try:
                payload = resp.json()
            except ValueError:  # an HTML error page, an empty or cut-off body
                payload = None
            if not isinstance(payload, dict):
                if attempt > RETRIES:
                    raise ServerError("GitHub sent a response that is not JSON (HTTP 200)")
                self.sleep(2.0 ** attempt)
                continue
            data = payload.get("data")
            errors = [e for e in (payload.get("errors") or []) if (e or {}).get("type") != "NOT_FOUND"]
            if data is not None:
                self._note_rate(data.get("rateLimit"))
            if any((e or {}).get("type") == "RATE_LIMITED" for e in errors):
                reset = _header_reset(resp, self.now())
                if reset is None:
                    with self._lock:
                        reset = self.reset_at
                self._wait_for_reset(reset, "GraphQL rate limit")
                if attempt > RETRIES:
                    raise RateLimited(reset, "GitHub GraphQL rate limit reached")
                continue
            if data is not None and not errors:
                return data
            if attempt > RETRIES:
                raise GithubError(f"GitHub GraphQL error: {json.dumps(errors)[:300]}")
            self.sleep(2.0 ** attempt)
        raise GithubError("unreachable")  # pragma: no cover

    def _note_rate(self, rate: dict | None) -> None:
        if not rate:
            return
        cost = int(rate.get("cost") or 0)
        rem = rate.get("remaining")
        reset = _epoch(rate.get("resetAt"))
        with self._lock:
            self.spent += cost
            now = self.now()
            if reset is not None and reset <= max(now, self._paused_until - 1.0):
                return
            if reset is not None and (self.reset_at is None or reset > self.reset_at):
                self.reset_at = reset
                if rem is not None:
                    self.remaining = int(rem)
            elif rem is not None and (reset is None or self.reset_at is None or reset == self.reset_at):
                rem_i = int(rem)
                self.remaining = rem_i if self.remaining is None else min(self.remaining, rem_i)

    # ---- search ----

    def search_count(self, q: str) -> int:
        return self.graphql(COUNT, {"q": q})["search"]["repositoryCount"]

    def top_stars(self, q: str) -> int | None:
        """Stars of the most-starred repo matching `q`."""
        nodes = self.graphql(TOP, {"q": f"{q} sort:stars-desc"})["search"]["nodes"]
        return (nodes[0] or {}).get("stargazerCount") if nodes else None

    def search_page(self, q: str, after: str | None = None) -> tuple[list[dict], dict, int]:
        while True:
            with self._lock:
                first = self.search_first
            try:
                s = self.graphql(SEARCH, {"q": f"{q} sort:stars-desc", "first": first,
                                          "after": after})["search"]
                break
            except ServerError:
                # big pages are what time out: ask for smaller ones for the rest of the run
                with self._lock:
                    if self.search_first == first:
                        if self.search_first // 2 < MIN_SEARCH_PAGE:
                            raise
                        self.search_first //= 2
                        log.warning("GitHub is struggling: search pages of %d from now on",
                                    self.search_first)
                    elif self.search_first > first:
                        raise
        if s is None:
            raise GithubError("GitHub returned no search result")
        return [n for n in s["nodes"] if n], s["pageInfo"], s["repositoryCount"]

    # ---- lookups ----

    def nodes_by_ids(self, node_ids: list[str], *, light: bool = False) -> list[dict | None]:
        """Repos by GraphQL node id, in order; None where the repo no longer exists."""
        return self.graphql(NODES_LIGHT if light else NODES, {"ids": node_ids})["nodes"]

    def repos_by_names(self, names: list[str]) -> list[dict | None]:
        """Repos by `'owner/repo'` full name, in order; None where missing."""
        if not names:
            return []
        parts = []
        for i, full_name in enumerate(names):
            owner, name = full_name.split("/", 1)
            parts.append(
                f"r{i}: repository(owner: {json.dumps(owner)}, name: {json.dumps(name)}) "
                f"{{ {REPO_FIELDS} }}"
            )
        data = self.graphql("query { " + RATE + " " + " ".join(parts) + " }")
        return [data.get(f"r{i}") for i in range(len(names))]

    def readmes(self, repos: list[tuple[int, str]]) -> dict[int, tuple[str, str] | None]:
        """{ghr_id: (text, sha)} for each (ghr_id, full_name); None when the repo has no README
        (or its id no longer matches the name)."""
        parts = []
        for i, (_, full_name) in enumerate(repos):
            owner, name = full_name.split("/", 1)
            blobs = " ".join(
                f"f{j}: object(expression: {json.dumps('HEAD:' + f)}) "
                f"{{ ... on Blob {{ text oid }} }}" for j, f in enumerate(README_FILES))
            parts.append(f"r{i}: repository(owner: {json.dumps(owner)}, name: {json.dumps(name)}) "
                         f"{{ databaseId {blobs} }}")
        data = self.graphql("query { " + RATE + " " + " ".join(parts) + " }")
        out: dict[int, tuple[str, str] | None] = {}
        for i, (ghr_id, full_name) in enumerate(repos):
            node = data.get(f"r{i}")
            if node is None or node.get("databaseId") != ghr_id:
                out[ghr_id] = None
                continue
            found = next((node[f"f{j}"] for j in range(len(README_FILES))
                          if (node.get(f"f{j}") or {}).get("text") is not None), None)
            if found is None:
                text = self.readme_rest(full_name)  # another file name (README.markdown, ...)
                out[ghr_id] = (text, hashlib.sha1(text.encode()).hexdigest()) if text else None
            else:
                out[ghr_id] = (found["text"], found["oid"])
        return out

    def readme_rest(self, full_name: str) -> str | None:
        resp = self._send("GET", f"{self.base_url}/repos/{full_name}/readme",
                          headers={"Accept": "application/vnd.github.raw+json"})
        return resp.text if resp.status_code == 200 else None
