"""Collect GitHub Trending repositories and developers (daily, weekly, monthly)."""

from __future__ import annotations

import json
import re
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from html.parser import HTMLParser

import httpx
from ossdex_core.config import Settings
from ossdex_core.store import now_iso, reject_reason, set_meta, today_iso, touch_sync, upsert_repo

from .collect import FAILED, resilient
from .github import REPO_LOOKUP_BATCH, GitHub

SINCES = ("daily", "weekly", "monthly")
TRENDING_URL = "https://github.com/trending"
TRENDING_DEVS_URL = "https://github.com/trending/developers"

Log = Callable[[str], None]

_INT_RX = re.compile(r"[\d,]+")
_GAIN_RX = re.compile(r"([\d,]+)\s+stars?")


class TrendingParseError(RuntimeError):
    """Raised when a 200 OK trending page produces zero parsed entries."""


@dataclass
class TrendingRepo:
    rank: int
    full_name: str
    ghr_id: int | None
    description: str | None
    language: str | None
    stars: int | None
    forks: int | None
    stars_gained: int | None
    built_by: list[str] = field(default_factory=list)


@dataclass
class TrendingDev:
    rank: int
    login: str
    name: str | None
    avatar_url: str | None
    popular_repo: str | None
    popular_repo_desc: str | None


@dataclass
class TrendingReport:
    day: str = ""
    repo_pages: int = 0
    dev_pages: int = 0
    repos_stored: int = 0
    devs_stored: int = 0
    repos_looked_up: int = 0
    repos_upserted: int = 0
    repos_skipped: dict[str, int] = field(default_factory=dict)
    page_errors: int = 0


def _classes(attrs: dict[str, str | None]) -> set[str]:
    return set((attrs.get("class") or "").split())


def _clean_text(parts: list[str]) -> str | None:
    text = " ".join("".join(parts).split())
    return text or None


def _parse_int(text: str | None) -> int | None:
    if not text:
        return None
    m = _INT_RX.search(text)
    return int(m.group(0).replace(",", "")) if m else None


def _parse_gain(text: str | None) -> int | None:
    if not text:
        return None
    m = _GAIN_RX.search(text)
    return int(m.group(1).replace(",", "")) if m else None


def _hydro_record_id(raw: str | None) -> int | None:
    if not raw:
        return None
    try:
        payload = (json.loads(raw) or {}).get("payload") or {}
        rid = payload.get("record_id")
        return int(rid) if rid is not None else None
    except (ValueError, TypeError):
        return None


class _RepoParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.items: list[TrendingRepo] = []
        self._in_row = False
        self._article_depth = 0
        self._cur: dict | None = None
        self._capture: str | None = None
        self._buf: list[str] = []
        self._tag_stack: list[str] = []

    def handle_starttag(self, tag: str, attrs_list: list[tuple[str, str | None]]) -> None:
        attrs = dict(attrs_list)
        cls = _classes(attrs)
        if tag == "article" and not self._in_row and "Box-row" in cls:
            self._in_row = True
            self._article_depth = 1
            self._cur = {
                "full_name": None,
                "ghr_id": None,
                "description": None,
                "language": None,
                "stars": None,
                "forks": None,
                "stars_gained": None,
                "built_by": [],
            }
            self._tag_stack = ["article"]
            return
        if not self._in_row or self._cur is None:
            return
        if tag == "article":
            self._article_depth += 1
        self._tag_stack.append(tag)

        href = attrs.get("href") or ""
        if tag == "a" and "h2" in self._tag_stack and href.startswith("/") and href.count("/") == 2:
            self._cur["full_name"] = href.lstrip("/").split("?", 1)[0]
            if self._cur["ghr_id"] is None:
                self._cur["ghr_id"] = _hydro_record_id(attrs.get("data-hydro-click"))
        elif tag == "p" and self._cur["description"] is None and self._capture is None:
            self._capture = "description"
            self._buf = []
        elif tag == "span" and attrs.get("itemprop") == "programmingLanguage":
            self._capture = "language"
            self._buf = []
        elif tag == "a" and href.endswith("/stargazers") and self._cur["stars"] is None:
            self._capture = "stars"
            self._buf = []
        elif tag == "a" and href.endswith("/forks") and self._cur["forks"] is None:
            self._capture = "forks"
            self._buf = []
        elif tag == "span" and "float-sm-right" in cls and self._cur["stars_gained"] is None:
            self._capture = "stars_gained"
            self._buf = []
        elif tag == "img":
            alt = attrs.get("alt") or ""
            if alt.startswith("@") and len(alt) > 1:
                self._cur["built_by"].append(alt[1:])

    def handle_data(self, data: str) -> None:
        if self._capture is not None:
            self._buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        if not self._in_row or self._cur is None:
            return
        if self._capture == "description" and tag == "p":
            self._cur["description"] = _clean_text(self._buf)
            self._capture = None
        elif self._capture == "language" and tag == "span":
            self._cur["language"] = _clean_text(self._buf)
            self._capture = None
        elif self._capture == "stars" and tag == "a":
            self._cur["stars"] = _parse_int(_clean_text(self._buf))
            self._capture = None
        elif self._capture == "forks" and tag == "a":
            self._cur["forks"] = _parse_int(_clean_text(self._buf))
            self._capture = None
        elif self._capture == "stars_gained" and tag == "span":
            self._cur["stars_gained"] = _parse_gain(_clean_text(self._buf))
            self._capture = None

        if self._tag_stack and self._tag_stack[-1] == tag:
            self._tag_stack.pop()
        if tag == "article":
            self._article_depth -= 1
            if self._article_depth <= 0:
                if self._cur["full_name"]:
                    self.items.append(TrendingRepo(rank=len(self.items) + 1, **self._cur))
                self._in_row = False
                self._cur = None
                self._capture = None
                self._tag_stack = []


class _DevParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.items: list[TrendingDev] = []
        self._in_row = False
        self._article_depth = 0
        self._cur: dict | None = None
        self._capture: str | None = None
        self._buf: list[str] = []
        self._in_h1 = False
        self._in_f4 = False
        self._in_pop_h1 = False

    def handle_starttag(self, tag: str, attrs_list: list[tuple[str, str | None]]) -> None:
        attrs = dict(attrs_list)
        cls = _classes(attrs)
        if tag == "article" and not self._in_row and "Box-row" in cls:
            self._in_row = True
            self._article_depth = 1
            row_id = attrs.get("id") or ""
            fallback_login = row_id[3:] if row_id.startswith("pa-") else ""
            self._cur = {
                "rank": None,
                "login": fallback_login,
                "name": None,
                "avatar_url": None,
                "popular_repo": None,
                "popular_repo_desc": None,
            }
            return
        if not self._in_row or self._cur is None:
            return
        if tag == "article":
            self._article_depth += 1
            return

        href = attrs.get("href") or ""
        if self._article_depth == 1:
            if tag == "a" and href.startswith("#pa-") and self._cur["rank"] is None:
                self._capture = "rank"
                self._buf = []
            elif tag == "img" and self._cur["avatar_url"] is None:
                src = attrs.get("src") or ""
                if "avatar" in cls or "avatars.githubusercontent.com" in src:
                    self._cur["avatar_url"] = src or None
            elif tag == "h1":
                self._in_h1 = True
            elif tag == "p" and "f4" in cls:
                self._in_f4 = True
            elif tag == "a" and self._in_h1 and self._cur["name"] is None:
                self._capture = "name"
                self._buf = []
                if not self._cur["login"] and href.startswith("/"):
                    self._cur["login"] = href.lstrip("/").split("/", 1)[0]
            elif tag == "a" and self._in_f4:
                self._capture = "login"
                self._buf = []
        else:  # inside nested "Popular repo" <article>
            if tag == "h1":
                self._in_pop_h1 = True
            elif tag == "a" and self._in_pop_h1 and href.startswith("/") and href.count("/") >= 2:
                self._cur["popular_repo"] = href.lstrip("/").split("?", 1)[0]
            elif (
                tag == "div"
                and "f6" in cls
                and "mt-1" in cls
                and "text-uppercase" not in cls
                and self._cur["popular_repo_desc"] is None
            ):
                self._capture = "popular_repo_desc"
                self._buf = []

    def handle_data(self, data: str) -> None:
        if self._capture is not None:
            self._buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        if not self._in_row or self._cur is None:
            return
        if self._capture == "rank" and tag == "a":
            self._cur["rank"] = _parse_int(_clean_text(self._buf))
            self._capture = None
        elif self._capture == "name" and tag == "a":
            self._cur["name"] = _clean_text(self._buf)
            self._capture = None
        elif self._capture == "login" and tag == "a":
            login = _clean_text(self._buf)
            if login:
                self._cur["login"] = login
            self._capture = None
        elif self._capture == "popular_repo_desc" and tag == "div":
            self._cur["popular_repo_desc"] = _clean_text(self._buf)
            self._capture = None

        if tag == "h1":
            self._in_h1 = False
            self._in_pop_h1 = False
        elif tag == "p":
            self._in_f4 = False
        elif tag == "article":
            self._article_depth -= 1
            if self._article_depth <= 0:
                if self._cur["login"]:
                    rank = self._cur["rank"] or (len(self.items) + 1)
                    self.items.append(
                        TrendingDev(
                            rank=rank,
                            login=self._cur["login"],
                            name=self._cur["name"],
                            avatar_url=self._cur["avatar_url"],
                            popular_repo=self._cur["popular_repo"],
                            popular_repo_desc=self._cur["popular_repo_desc"],
                        )
                    )
                self._in_row = False
                self._cur = None
                self._capture = None
                self._in_h1 = self._in_f4 = self._in_pop_h1 = False


def parse_repos(html: str) -> list[TrendingRepo]:
    """Parse https://github.com/trending HTML into TrendingRepo entries."""
    parser = _RepoParser()
    parser.feed(html)
    parser.close()
    if not parser.items:
        raise TrendingParseError("no trending repositories found in HTML")
    return parser.items


def parse_developers(html: str) -> list[TrendingDev]:
    """Parse https://github.com/trending/developers HTML into TrendingDev entries."""
    parser = _DevParser()
    parser.feed(html)
    parser.close()
    if not parser.items:
        raise TrendingParseError("no trending developers found in HTML")
    return parser.items


def _need_lookup(conn: sqlite3.Connection, candidates: dict[str, int | None]) -> list[str]:
    """Names from `candidates` (`{full_name: ghr_id}`) that are missing or not currently `ok`."""
    gids = [gid for gid in candidates.values() if gid is not None]
    ok_ids: set[int] = set()
    for i in range(0, len(gids), 500):
        part = gids[i:i + 500]
        marks = ",".join("?" * len(part))
        ok_ids.update(
            r[0]
            for r in conn.execute(
                f"SELECT ghr_id FROM repos WHERE ghr_id IN ({marks}) AND enrich_status = 'ok'",
                part,
            )
        )
    ok_names: set[str] = set()
    no_id_names = [name.lower() for name, gid in candidates.items() if gid is None]
    for i in range(0, len(no_id_names), 500):
        part = no_id_names[i:i + 500]
        marks = ",".join("?" * len(part))
        ok_names.update(
            r[0].lower()
            for r in conn.execute(
                f"SELECT full_name FROM repos WHERE lower(full_name) IN ({marks}) AND enrich_status = 'ok'",
                part,
            )
        )
    return [
        name
        for name, gid in candidates.items()
        if (gid is not None and gid not in ok_ids) or (gid is None and name.lower() not in ok_names)
    ]


def collect_trending(
    gh: GitHub,
    conn: sqlite3.Connection,
    settings: Settings,
    *,
    http: httpx.Client | None = None,
    log: Log = lambda m: None,
    delay: float = 2.0,
) -> TrendingReport:
    """Fetch GitHub Trending repos + developers (daily/weekly/monthly), store snapshots, and
    backfill qualifying repos into `repos`."""
    day = today_iso()
    report = TrendingReport(day=day)
    exclude = tuple(settings.exclude_topics)
    own_http = http is None
    client = http or httpx.Client(timeout=30, headers={"User-Agent": "ossdex"}, follow_redirects=True)
    candidates: dict[str, int | None] = {}
    fetched_any = False

    try:
        step = 0
        for kind, url in (("repos", TRENDING_URL), ("developers", TRENDING_DEVS_URL)):
            for since in SINCES:
                if step and delay > 0:
                    time.sleep(delay)
                step += 1
                try:
                    resp = client.get(url, params={"since": since})
                    resp.raise_for_status()
                    if kind == "repos":
                        entries = parse_repos(resp.text)
                        conn.execute("DELETE FROM trending_repos WHERE day = ? AND since = ?", (day, since))
                        conn.executemany(
                            "INSERT INTO trending_repos (day, since, rank, full_name, ghr_id, "
                            "description, language, stars, forks, stars_gained, built_by) "
                            "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                            [
                                (
                                    day,
                                    since,
                                    e.rank,
                                    e.full_name,
                                    e.ghr_id,
                                    e.description,
                                    e.language,
                                    e.stars,
                                    e.forks,
                                    e.stars_gained,
                                    json.dumps(e.built_by),
                                )
                                for e in entries
                            ],
                        )
                        conn.commit()
                        report.repo_pages += 1
                        report.repos_stored += len(entries)
                        fetched_any = True
                        for e in entries:
                            candidates.setdefault(e.full_name, e.ghr_id)
                        log(f"trending repos ({since}): {len(entries)}")
                    else:
                        devs = parse_developers(resp.text)
                        conn.execute("DELETE FROM trending_devs WHERE day = ? AND since = ?", (day, since))
                        conn.executemany(
                            "INSERT INTO trending_devs (day, since, rank, login, name, avatar_url, "
                            "popular_repo, popular_repo_desc) VALUES (?,?,?,?,?,?,?,?)",
                            [
                                (
                                    day,
                                    since,
                                    d.rank,
                                    d.login,
                                    d.name,
                                    d.avatar_url,
                                    d.popular_repo,
                                    d.popular_repo_desc,
                                )
                                for d in devs
                            ],
                        )
                        conn.commit()
                        report.dev_pages += 1
                        report.devs_stored += len(devs)
                        fetched_any = True
                        log(f"trending developers ({since}): {len(devs)}")
                except (httpx.HTTPError, TrendingParseError) as e:
                    report.page_errors += 1
                    log(f"trending {kind} ({since}) failed: {e}")
    finally:
        if own_http:
            client.close()

    todo = _need_lookup(conn, candidates)
    now = now_iso()
    for i in range(0, len(todo), REPO_LOOKUP_BATCH):
        batch = todo[i:i + REPO_LOOKUP_BATCH]
        for req_name, node in resilient(batch, gh.repos_by_names):
            report.repos_looked_up += 1
            if node is FAILED or node is None:
                continue
            gid = node.get("databaseId")
            if gid is not None:
                conn.execute(
                    "UPDATE trending_repos SET ghr_id = ? "
                    "WHERE day = ? AND lower(full_name) = lower(?) AND ghr_id IS NULL",
                    (gid, day, req_name),
                )
            why = reject_reason(node, exclude, require_license=settings.require_license)
            if why:
                report.repos_skipped[why] = report.repos_skipped.get(why, 0) + 1
                continue
            upsert_repo(conn, node, now=now, day=day)
            report.repos_upserted += 1
        conn.commit()

    if fetched_any:
        set_meta(conn, "trending_day", day)
        touch_sync(conn)
        conn.commit()
    return report
