"""FastAPI app: JSON API for the UI and the built frontend."""

from __future__ import annotations

import functools
import logging
import os
import threading
from collections.abc import Callable
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from ossdex_core.config import ROOT, Settings, load_settings
from pydantic import ValidationError
from starlette.routing import Route

from . import repo_query as rq
from .cache import ApiCacheMiddleware, ResponseCache
from .db import QueryTimeout, open_db
from .limits import Limits, RateLimitMiddleware
from .mcp import create_mcp, public_host, transport_security
from .search import search_page
from .tools import Toolbox

log = logging.getLogger("ossdex.api")

WARM_BUDGET = 60  # seconds the cache warmup may spend on one step (visitors get 5)
WARM_RETRY = 60  # seconds before a failed warmup tries again
LANG_HUB_PAGE = 24  # repos on a language hub page (web/src/LanguagesView.tsx HUB_PAGE)
WARM_HUB_TOPICS = 15  # cap per-worker hub pre-warming so startup doesn't thrash CPU or LRU cache
WARM_HUB_LANGUAGES = 15
WARM_HUB_LISTS = 5

WARM_SEARCH_TERMS = (
    "agent",
    "llm",
    "rag",
    "mcp",
    "react",
    "rust",
    "python",
    "vector",
    "kubernetes",
    "database",
)


def web_dist() -> Path:
    """The built UI: `OSSDEX_WEB_DIST` if set, else `web/dist` in the project."""
    return Path(os.environ.get("OSSDEX_WEB_DIST") or ROOT / "web" / "dist")


def filters_dep(
    languages: Annotated[list[str], Query()] = [],  # noqa: B006 (FastAPI copies defaults)
    topics: Annotated[list[str], Query()] = [],  # noqa: B006
    licenses: Annotated[list[str], Query()] = [],  # noqa: B006
    names: Annotated[list[str], Query()] = [],  # noqa: B006
    license_kinds: Annotated[list[str], Query()] = [],  # noqa: B006
    in_lists: Annotated[list[str], Query()] = [],  # noqa: B006
    owner: str = "",
    mentions_paper: bool = False,
    trended: bool = False,
    money: Annotated[list[str], Query()] = [],  # noqa: B006
    min_stars: int | None = None,
    max_stars: int | None = None,
    min_forks: int | None = None,
    max_forks: int | None = None,
    created_after: date | None = None,
    pushed_after: date | None = None,
    pushed_before: date | None = None,
    with_readme: bool = False,
    licensed_only: bool = False,
    min_gain: int | None = None,
    gain_days: int = 7,
) -> rq.RepoFilters:
    try:
        return rq.RepoFilters.model_validate(locals())
    except ValidationError as e:
        raise HTTPException(422, str(e)) from e


Filters = Annotated[rq.RepoFilters, Depends(filters_dep)]


def create_app(settings: Settings | None = None, *, toolbox: Toolbox | None = None,
               limits: Limits | None = None) -> FastAPI:
    settings = settings or load_settings()
    if toolbox is None:
        toolbox = Toolbox(open_db(settings.db_path), settings)
    tb = toolbox
    db = tb.db
    # The MCP server lives in this process, at exactly /mcp. Stateless + JSON replies, so any worker
    # can answer any request (no per-session memory to share between workers).
    mcp = create_mcp(tb, stateless_http=True, json_response=True,
                     transport_security=transport_security(public_host()))
    mcp_app = mcp.streamable_http_app()

    cache = tb.cache = ResponseCache(db)  # shared by the API middleware and the MCP tools
    warm_lock = threading.Lock()
    warming_version: list[int | None] = [None]
    warm_threads: list[threading.Thread] = []
    stopped = threading.Event()

    def _status_payload() -> dict:
        meta = tb.meta()
        return {
            **tb.stats(), "as_of": meta["as_of"],
            "min_stars": db.meta("min_stars"), "contact_email": settings.contact_email,
        }

    def _search_payload(
        q: str,
        f: rq.RepoFilters,
        *,
        within: list[str],
        readme: bool,
        sort: str,
        page: int,
        page_size: int,
    ) -> dict:
        hits, total = search_page(
            db, q, f, within=within, readme=readme, sort=sort, page=page, page_size=page_size,
        )
        return {"items": rq.enrich_dtos(db, hits), "total": total, "mode": "search"}

    def warm_cache() -> None:
        """Populate first-visit API responses, gain snapshots, and common searches so visitors hit
        warm caches."""
        if stopped.is_set():
            return
        try:
            version = cache.snapshot()
            empty = rq.RepoFilters()
            steps = [
                ("/api/status", "", _status_payload),
                ("/api/facets", "", lambda: rq.facets(db, empty)),
                ("/api/repos", "page=1&page_size=100", lambda: rq.list_repos(db, empty, "stars", 1, 100)),
                ("/api/repos", "", lambda: rq.list_repos(db, empty, "stars", 1, 50)),
            ]
            for path, qs, fn in steps:
                if stopped.is_set() or db.data_version() != version:
                    return
                with db.budget(seconds=WARM_BUDGET, lane="warm"):
                    payload = fn()
                cache.put_api_json(path, qs, payload, version)
            for days in (1, 7, 30):
                if stopped.is_set() or db.data_version() != version:
                    return
                with db.budget(seconds=WARM_BUDGET, lane="warm"):
                    rq.gain_snapshot(db, days)
            explore: dict[str, dict] = {}
            for name, fn in (
                ("topics", lambda: rq.explore_topics(db)),
                ("lists", lambda: rq.explore_lists(db)),
                ("languages", lambda: rq.explore_languages(db)),
            ):
                if stopped.is_set() or db.data_version() != version:
                    return
                with db.budget(seconds=WARM_BUDGET, lane="warm"):
                    explore[name] = fn()
                cache.put_api_json(f"/api/explore/{name}", "", explore[name], version)
                # the web app always sends its sort (and limit) explicitly: same payload, other key
                qs = {"topics": "sort=gain_7d&limit=60", "lists": "sort=repos&limit=60",
                      "languages": "sort=repos"}[name]
                cache.put_api_json(f"/api/explore/{name}", qs, explore[name], version)
            for t in rq.DISCOVER_THEMES:
                if stopped.is_set() or db.data_version() != version:
                    return
                with db.budget(seconds=WARM_BUDGET, lane="warm"):
                    rq.theme_ids(db, t)
            for term in WARM_SEARCH_TERMS:
                for readme_flag in (False, True):
                    if stopped.is_set() or db.data_version() != version:
                        return
                    params: dict[str, str | int] = {"q": term, "page": 1, "page_size": 100}
                    if readme_flag:
                        params["readme"] = "true"
                    qs = urlencode(params)
                    with db.budget(seconds=WARM_BUDGET, lane="warm"):
                        payload = _search_payload(
                            term, empty, within=[], readme=readme_flag, sort="relevance",
                            page=1, page_size=100,
                        )
                    cache.put_api_json("/api/repos", qs, payload, version)
            # Hub pages: the URLs the web app sends for the top topics, every language that fills a
            # page, and the top Awesome lists (queries must match TopicsView/LanguagesView/api.ts).
            hub_steps: list[tuple[str, str, Callable[[], dict]]] = []
            for since in ("daily", "weekly", "monthly"):
                hub_steps.append(("/api/trending", f"since={since}&limit=50&backfill=1",
                                  lambda s=since: rq.trending(db, s, 50, True)))
            hub_steps.append(("/api/discover/niches", "limit=8", lambda: rq.discover_niches(db, limit=8)))
            for c in explore["topics"]["items"][:WARM_HUB_TOPICS]:
                t = c["topic"]
                hub_steps.append((
                    "/api/repos", urlencode({"page": 1, "page_size": 48, "topics": t, "sort": "gain_7d"}),
                    lambda t=t: rq.list_repos(db, rq.RepoFilters(topics=[t]), "gain_7d", 1, 48)))
                hub_steps.append((
                    "/api/explore/topics", urlencode({"q": t, "focus": t, "limit": 5}),
                    lambda t=t: rq.explore_topics(db, q=t, focus=t, limit=5)))
            warm_langs = [
                c["language"]
                for c in explore["languages"]["items"]
                if c["repos"] >= LANG_HUB_PAGE
            ]
            for lang in warm_langs[:WARM_HUB_LANGUAGES]:
                hub_steps.append((
                    "/api/repos", urlencode({"languages": lang, "page_size": LANG_HUB_PAGE,
                               "sort": "gain_7d"}),
                    lambda lang=lang: rq.list_repos(
                        db, rq.RepoFilters(languages=[lang]), "gain_7d", 1, LANG_HUB_PAGE)))
            for c in explore["lists"]["items"][:WARM_HUB_LISTS]:
                full = c["full_name"]
                hub_steps.append((f"/api/explore/lists/{full}", "",
                                  lambda full=full: rq.explore_list_detail(db, full) or {}))
            for path, qs, fn in hub_steps:
                if stopped.is_set() or db.data_version() != version:
                    return
                try:
                    with db.budget(seconds=WARM_BUDGET, lane="warm"):
                        payload = fn()
                except Exception:  # one bad page must not stop the rest of the warmup
                    log.warning("warmup skipped %s?%s", path, qs, exc_info=True)
                    continue
                if not payload or payload.get("backfill_pending"):  # 404s and `no-store` replies
                    continue
                cache.put_api_json(path, qs, payload, version)
        except Exception:  # background warmup must never crash or block serving
            log.warning("cache warmup failed; retrying in %ss", WARM_RETRY, exc_info=True)
            with warm_lock:
                warming_version[0] = None
            retry = threading.Timer(WARM_RETRY, trigger_warmup)
            retry.daemon = True
            retry.start()

    def trigger_warmup(version: int | None = None) -> None:
        if stopped.is_set():
            return
        cur = db.data_version() if version is None else version
        with warm_lock:
            if stopped.is_set() or warming_version[0] == cur:
                return
            warming_version[0] = cur
            t = threading.Thread(target=warm_cache, name="ossdex-warmup", daemon=True)
            warm_threads[:] = [th for th in warm_threads if th.is_alive()]
            warm_threads.append(t)
            t.start()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        async with mcp.session_manager.run():
            cache.on_change = trigger_warmup
            trigger_warmup()
            try:
                yield
            finally:
                with warm_lock:
                    stopped.set()
                    cache.on_change = None
                    active = list(warm_threads)
                for t in active:
                    t.join(timeout=5.0)

    app = FastAPI(title="ossdex", lifespan=lifespan)
    app.state.toolbox = tb
    app.state.mcp = mcp
    app.state.cache = cache
    app.state.warm_cache = warm_cache
    app.add_middleware(ApiCacheMiddleware, cache=cache)
    # added last = outermost: rate limits apply before the cache, so cached replies count too
    app.state.limits = limits or Limits.from_env()
    app.add_middleware(RateLimitMiddleware, limits=app.state.limits)

    @app.exception_handler(QueryTimeout)
    async def busy(_, exc: QueryTimeout) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=503, headers={"Retry-After": "5"})

    def get(path: str):
        """`app.get`, with the handler's queries under one time budget (set in the handler's own
        thread, where the thread-local deadline is read)."""
        def deco(fn):
            @functools.wraps(fn)
            def bounded(*args, **kwargs):
                with db.budget():
                    return fn(*args, **kwargs)
            return app.get(path)(bounded)
        return deco

    @get("/api/status")
    def status() -> dict:
        return _status_payload()

    @get("/api/discover")
    def discover(
        seed: int = Query(..., ge=0, le=2147483647),
        theme: str | None = None,
        per: int = Query(6, ge=1, le=24),
        themes: Annotated[list[str], Query(max_length=30)] = [],  # noqa: B006
        languages: Annotated[list[str], Query(max_length=10)] = [],  # noqa: B006
        permissive_only: bool = False,
        active_only: bool = False,
    ) -> dict:
        try:
            return rq.discover(
                db, seed, per=per, theme=theme or None, themes_filter=themes, languages=languages,
                permissive_only=permissive_only, active_only=active_only,
            )
        except ValueError as e:
            raise HTTPException(422, str(e)) from e

    @get("/api/discover/niches")
    def discover_niches(
        languages: Annotated[list[str], Query(max_length=10)] = [],  # noqa: B006
        permissive_only: bool = False,
        active_only: bool = False,
        limit: int = Query(8, ge=1, le=16),
    ) -> dict:
        return rq.discover_niches(
            db, languages=languages, permissive_only=permissive_only, active_only=active_only,
            limit=limit,
        )

    @get("/api/repos")
    def repos(
        f: Filters,
        q: Annotated[str, Query(max_length=200)] = "",
        within: Annotated[list[str], Query(max_length=8)] = [],  # noqa: B006 (FastAPI copies defaults)
        readme: bool = False,
        sort: str = "",
        page: int = Query(1, ge=1),
        page_size: int = Query(50, ge=1, le=100),
    ) -> dict:
        if any(len(w) > 100 for w in within):
            raise HTTPException(422, "each within keyword must be at most 100 characters")
        within_clean = [w.strip() for w in within if w.strip()]
        has_query = bool(q.strip() or within_clean)
        sort = sort or ("relevance" if has_query else "stars")
        if sort not in rq.SORTS:
            raise HTTPException(422, f"sort must be one of {rq.SORTS}")
        if not has_query:
            return rq.list_repos(db, f, "stars" if sort == "relevance" else sort, page, page_size)
        return _search_payload(
            q, f, within=within_clean, readme=readme, sort=sort, page=page, page_size=page_size,
        )

    @get("/api/facets")
    def facets(f: Filters) -> dict:
        return rq.facets(db, f)

    @get("/api/facets/values")
    def facet_values(
        f: Filters,
        kind: Literal["topics", "lists"],
        q: Annotated[str, Query(min_length=1, max_length=100)],
        limit: int = Query(100, ge=1, le=100),
    ) -> list[dict]:
        return rq.facet_values(db, f, kind, q, limit)

    @get("/api/trending")
    def trending(
        since: rq.TrendingSince = "daily",
        limit: int = Query(50, ge=1, le=50),
        backfill: bool = Query(False, description="top up repos to `limit` with ossdex star gainers"),
    ):
        res = rq.trending(db, since, limit, backfill)
        if res.get("backfill_pending"):
            # Cold gain cache: the client refetches soon, so this reply must not be cached.
            return JSONResponse(res, headers={"Cache-Control": "no-store"})
        return res

    @get("/api/explore/topics")
    def explore_topics(
        q: Annotated[str, Query(max_length=100)] = "",
        sort: Literal["gain_7d", "repos", "stars"] = "gain_7d",
        limit: int = Query(60, ge=1, le=200),
        focus: Annotated[str | None, Query(max_length=100)] = None,
    ) -> dict:
        return rq.explore_topics(db, q=q, sort=sort, limit=limit, focus=focus)

    @get("/api/explore/lists")
    def explore_lists(
        q: Annotated[str, Query(max_length=100)] = "",
        sort: Literal["repos", "stars", "gain_7d", "pushed"] = "repos",
        limit: int = Query(60, ge=1, le=200),
    ) -> dict:
        return rq.explore_lists(db, q=q, sort=sort, limit=limit)

    @get("/api/explore/lists/{owner}/{name}")
    def explore_list_detail(owner: str, name: str) -> dict:
        d = rq.explore_list_detail(db, f"{owner}/{name}")
        if d is None:
            raise HTTPException(404, f"{owner}/{name} is not an Awesome list")
        return d

    @get("/api/explore/languages")
    def explore_languages(
        q: Annotated[str, Query(max_length=100)] = "",
        sort: Literal["repos", "gain_7d", "stars"] = "repos",
        focus: Annotated[str | None, Query(max_length=100)] = None,
    ) -> dict:
        return rq.explore_languages(db, q=q, sort=sort, focus=focus)

    @get("/api/repos/{owner}/{name}")
    def repo(owner: str, name: str) -> dict:
        d = rq.repo_detail(db, f"{owner}/{name}")
        if d is None:
            raise HTTPException(404, f"{owner}/{name} not found")
        return rq.public_detail(d)

    @get("/api/repos/{owner}/{name}/similar")
    def repo_similar(owner: str, name: str, limit: int = Query(6, ge=1, le=20)) -> dict:
        from .search import similar
        res = similar(db, f"{owner}/{name}", limit=limit)
        if res is None:
            raise HTTPException(404, f"{owner}/{name} not found")
        return res

    # Registered before the static mount at "/", which would otherwise swallow /mcp. Adding the
    # routes directly (not mounting the sub-app) keeps the URL /mcp, not /mcp/mcp, with no redirect.
    app.router.routes.extend(mcp_app.routes)
    # /mcp/ answers too (same endpoint, not a redirect: a redirected POST breaks MCP clients)
    app.router.routes.extend(Route(r.path + "/", endpoint=r.endpoint) for r in mcp_app.routes
                             if isinstance(r, Route) and not r.path.endswith("/"))

    dist = web_dist()
    if dist.exists():
        app.mount("/", StaticFiles(directory=dist, html=True), name="web")
    return app


def run_server(host: str = "127.0.0.1", port: int = 8200, workers: int = 1) -> None:
    """Serve the UI, API and MCP. `create_app` is passed as an import string so each worker process
    builds its own app (and its own read-only database connection)."""
    import uvicorn

    os.environ["OSSDEX_WORKERS"] = str(workers)  # the workers split the rate limits between them
    # proxy_headers off: uvicorn would replace the client address with X-Forwarded-For (Cloudflare's
    # edge IP), hiding the real TCP peer that limits.client_key needs to decide whom to believe.
    uvicorn.run("ossdex_server.api:create_app", factory=True, host=host, port=port,
                workers=workers, proxy_headers=False, log_level="info")


__all__ = ["Path", "create_app", "run_server"]
