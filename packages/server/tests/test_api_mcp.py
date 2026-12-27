import pytest
from fastapi.testclient import TestClient
from ossdex_server.api import create_app
from ossdex_server.tools import Toolbox


@pytest.fixture
def tb(db, settings):
    return Toolbox(db, settings)


@pytest.fixture
def client(settings, tb):
    return TestClient(create_app(settings, toolbox=tb))


def test_status(client):
    s = client.get("/api/status").json()
    assert s["repos"] == 6 and s["enriched"] == 5 and s["min_stars"] == "100"
    assert s["history_days"] == 30 and s["require_license"] is True
    assert "index" not in s and s["as_of"].startswith("2026-10-27")
    assert "providers" not in s
    assert "db_path" not in s and s["contact_email"] is None or isinstance(s["contact_email"], str)
    assert "contact_email" in s and "db_path" not in s


def test_repos_list_mode_with_filters(client):
    r = client.get("/api/repos", params={"languages": ["go"], "sort": "stars"}).json()
    assert r["mode"] == "list" and [i["full_name"] for i in r["items"]] == [
        "acme/golang-api", "bare/unenriched"]
    r = client.get("/api/repos", params={"min_gain": 130, "sort": "gain_7d"}).json()
    assert [i["full_name"] for i in r["items"]] == ["acme/langchain-agent", "foo/vector-search"]
    assert r["items"][0]["gain_7d"] == 300
    r = client.get("/api/repos", params={"sort": "gain_1d"}).json()
    assert r["items"][0]["full_name"] == "acme/langchain-agent"
    assert r["items"][0]["gain_1d"] == 50
    # the UI always sends the window as a string
    r = client.get("/api/repos", params={"min_gain": 40, "gain_days": "1"}).json()
    assert [i["full_name"] for i in r["items"]] == ["acme/langchain-agent"]
    r = client.get("/api/repos", params={"min_gain": 500, "gain_days": "30"}).json()
    assert [i["full_name"] for i in r["items"]] == ["acme/langchain-agent"]
    assert client.get("/api/facets", params={"gain_days": "1"}).status_code == 200
    assert client.get("/api/facets", params={"gain_days": "7"}).status_code == 200
    assert client.get("/api/repos", params={"gain_days": "14"}).status_code == 422


def test_repos_search_mode(client):
    r = client.get("/api/repos", params={"q": "langchain"}).json()
    assert r["mode"] == "search" and [i["full_name"] for i in r["items"]] == ["acme/langchain-agent"]
    assert r["items"][0]["why"] == ["name"] and r["total"] == 1
    by_stars = client.get("/api/repos", params={"q": "acme", "sort": "stars"}).json()
    stars = [i["stars"] for i in by_stars["items"]]
    assert by_stars["total"] == 4 and stars == sorted(stars, reverse=True)
    assert client.get("/api/repos", params={"sort": "bogus"}).status_code == 422
    for params in ({"sort": "oldest"}, {"q": "acme", "sort": "oldest"}):
        items = client.get("/api/repos", params=params).json()["items"]
        dated = [i["created_at"] for i in items if i["created_at"]]
        assert dated and dated == sorted(dated)
        assert [i["created_at"] for i in items[len(dated):]] == [None] * (len(items) - len(dated))

    # Opt-in README search
    off = client.get("/api/repos", params={"q": "goroutines"}).json()
    assert off["mode"] == "search" and off["total"] == 0 and off["items"] == []
    on = client.get("/api/repos", params={"q": "goroutines", "readme": "true"}).json()
    assert on["mode"] == "search" and on["total"] == 1
    assert [i["full_name"] for i in on["items"]] == ["acme/golang-api"]
    assert on["items"][0]["why"] == ["readme"] and on["items"][0]["snippet"]

    # readme=true with empty q falls through to the plain list
    plain = client.get("/api/repos").json()
    with_flag = client.get("/api/repos", params={"readme": "true"}).json()
    assert with_flag == plain and with_flag["mode"] == "list"


def test_repos_within_refine_search_and_validation(client, db_path):
    import sqlite3

    c = sqlite3.connect(db_path)
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(701, 'org/split-docs', 'https://github.com/org/split-docs', 'Python', 'Split docs', "
        "'[\"docs\"]', 'MIT', 600, 10, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (701, 'readme', 0, 'Part 1', 'org/split-docs › Part 1\nSupports zephyr protocol.', 'h1')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (701, 'readme', 1, 'Part 2', 'org/split-docs › Part 2\nBuilt for solstice clusters.', 'h2')"
    )
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(702, 'org/one-word', 'https://github.com/org/one-word', 'Python', 'One word', "
        "'[\"docs\"]', 'MIT', 700, 10, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (702, 'readme', 0, 'Intro', 'org/one-word › Intro\nOnly mentions zephyr here.', 'h3')"
    )
    c.commit()
    c.close()

    r1 = client.get("/api/repos", params={"within": ["zephyr"]}).json()
    assert r1["mode"] == "search" and r1["total"] == 2

    r2 = client.get("/api/repos", params={"within": ["zephyr", "solstice"]}).json()
    assert r2["mode"] == "search" and r2["total"] == 1
    assert [i["full_name"] for i in r2["items"]] == ["org/split-docs"]

    r3 = client.get("/api/repos", params={"within": ["zephyr"], "q": "solstice", "readme": "true"}).json()
    assert r3["mode"] == "search" and r3["total"] == 1
    assert [i["full_name"] for i in r3["items"]] == ["org/split-docs"]

    # Name + README across chips
    mixed = client.get("/api/repos", params={"within": ["acme", "goroutines"]}).json()
    assert mixed["mode"] == "search" and mixed["total"] == 1
    assert [i["full_name"] for i in mixed["items"]] == ["acme/golang-api"]
    assert mixed["items"][0]["why"] == ["readme"] and "goroutines" in mixed["items"][0]["snippet"].lower()

    # Blank within with empty q falls through to list mode
    blank = client.get("/api/repos", params={"within": ["   "]}).json()
    assert blank["mode"] == "list"

    # Validation limits: max 8 keywords, each <= 100 chars
    assert client.get("/api/repos", params={"within": [f"k{i}" for i in range(9)]}).status_code == 422
    assert client.get("/api/repos", params={"within": ["a" * 101]}).status_code == 422


def test_pagination_and_names_filter(client):
    r = client.get("/api/repos", params={"page_size": 2, "page": 2}).json()
    assert len(r["items"]) == 2 and r["total"] == 6
    r = client.get("/api/repos", params={"names": ["acme/rag-kit", "Acme/Rust-DB"]}).json()
    assert {i["full_name"] for i in r["items"]} == {"acme/rag-kit", "acme/rust-db"}


def test_owner_filter(client):
    def found(owner):
        items = client.get("/api/repos", params={"owner": owner}).json()["items"]
        return {i["full_name"] for i in items}

    assert found("Acme") == {"acme/golang-api", "acme/langchain-agent", "acme/rag-kit", "acme/rust-db"}
    assert found("acm") == set()  # a whole owner, not a prefix of one
    assert found("foo") == {"foo/vector-search"}


def test_facets_and_detail(client):
    f = client.get("/api/facets", params={"languages": ["rust"]}).json()
    assert {x["value"] for x in f["topics"]} == {"rust", "database"}
    d = client.get("/api/repos/acme/langchain-agent").json()
    assert d["readme_excerpt"].startswith("# langchain-agent") and d["history"]
    assert "readme" not in d and d["readme_url"].endswith("/acme/langchain-agent#readme")
    assert client.get("/api/repos/nope/nope").status_code == 404
    assert client.get("/api/repos/gone/deleted").status_code == 404


def test_licensed_only_query_param(client):
    r = client.get("/api/repos", params={"licensed_only": "true"})
    assert r.status_code == 200 and r.json()["total"] == 6  # every fixture repo has a license


def test_license_kinds_query_param(client):
    ok = client.get("/api/repos", params={"license_kinds": "permissive", "min_forks": "300"})
    assert ok.status_code == 200 and ok.json()["total"] == 2
    assert client.get("/api/repos", params={"license_kinds": "bogus"}).status_code == 422


def test_mcp_exposes_nine_small_tools_and_a_readme_resource(tb):
    import asyncio
    import json

    from ossdex_server.mcp import create_mcp

    mcp = create_mcp(tb)

    async def run():
        tools = await mcp.list_tools()
        prompts = await mcp.list_prompts()
        res = await mcp.read_resource("ossdex://repo/acme/rag-kit")
        listed = await mcp.call_tool("list_repos", {"license_kind": "permissive", "limit": 2})
        return tools, prompts, res, listed

    tools, prompts, res, listed = asyncio.run(run())
    assert {t.name for t in tools} == {"find_similar", "compare_repos", "count_repos", "search_repos",
                                       "list_repos", "get_repo", "get_readme_section", "facets",
                                       "trending"}
    assert prompts == []
    # Budget for small local models: the whole tools/list must stay tiny (was ~52k chars).
    assert sum(len(json.dumps(t.model_dump(exclude_none=True))) for t in tools) <= 12_000
    assert all(len(t.inputSchema.get("properties", {})) <= 6 for t in tools)
    assert "wraps langchain retrievers" in next(iter(res)).content
    assert "acme/" in str(listed)


def test_mcp_trending_defaults_to_a_week_and_filters(tb):
    import asyncio

    from ossdex_server.mcp import create_mcp

    mcp = create_mcp(tb)
    props = {t.name: t for t in asyncio.run(mcp.list_tools())}["trending"].inputSchema["properties"]
    assert set(props) == {"period", "language", "topic", "limit"} and props["period"]["default"] == "week"
    res = asyncio.run(mcp.call_tool("trending", {}))
    assert "acme/langchain-agent" in str(res)
    go = asyncio.run(mcp.call_tool("trending", {"period": "day", "language": "go"}))
    assert "golang-api" in str(go) and "langchain-agent" not in str(go)


def test_enrichment_filters_over_http(client, db_path):
    import sqlite3

    c = sqlite3.connect(db_path)
    c.executescript("""
        INSERT INTO repo_money(ghr_id, funding, signals, readme_sha) VALUES (2, '[]', '["enterprise"]', 'x');
    """)
    c.commit()
    c.close()
    def names(p):
        return [i["full_name"] for i in client.get("/api/repos", params=p).json()["items"]]

    assert names({"money": ["enterprise"]}) == ["acme/langchain-agent"]
    assert {"value": "enterprise", "count": 1} in client.get("/api/facets").json()["money"]
    d = client.get("/api/repos/acme/langchain-agent").json()
    assert d["money"]["signals"] == ["enterprise"]
    assert d["repo_type"]["id"] in {"library", "app_service", "ai_dev_tool", "general"}
    assert {"id", "label", "confidence", "evidence"} <= set(d["repo_type"].keys())
    assert isinstance(d["repo_type"]["evidence"], list)


def test_trending_api(client, db_path):
    import sqlite3

    # Empty when no trending snapshot exists yet
    empty = client.get("/api/trending").json()
    assert empty == {"day": None, "since": "daily", "items": []}
    # ...but the web UI's backfill still fills the list with measured gainers
    filled = client.get("/api/trending", params={"backfill": 1, "limit": 30}).json()
    assert filled["day"] is None and filled["items"]
    assert all(i["source"] == "ossdex" for i in filled["items"])

    c = sqlite3.connect(db_path)
    c.executescript("""
        INSERT INTO trending_repos(day, since, rank, full_name, ghr_id, description, language, stars, forks, stars_gained)
        VALUES
          ('2026-10-27', 'daily', 1, 'acme/langchain-agent', 2, 'desc', 'Python', 9000, 900, 320),
          ('2026-10-27', 'daily', 2, 'someone/unindexed', 9999, 'not in repos', 'Rust', 42, 3, 19);
    """)
    c.commit()
    c.close()

    r = client.get("/api/trending", params={"since": "daily"}).json()
    assert r["day"] == "2026-10-27" and len(r["items"]) == 2
    assert [i["source"] for i in r["items"]] == ["ossdex", "ossdex"]
    assert r["items"][0]["indexed"] is True and r["items"][0]["stars_gained"] == 320
    assert r["items"][0]["gain_7d"] == 300
    assert r["items"][1]["indexed"] is False and r["items"][1]["full_name"] == "someone/unindexed"
    assert "kind" not in r and all("built_by" not in i for i in r["items"])

    # Warm the app's own 1-day gain snapshot (the backfill never builds it inside the request).
    client.get("/api/repos", params={"sort": "gain_1d"})
    filled = client.get("/api/trending", params={"since": "daily", "backfill": 1, "limit": 30}).json()
    assert filled["gain_day"] == "2026-10-27" and filled["backfill_pending"] is False
    assert [i["source"] for i in filled["items"][:2]] == ["ossdex", "ossdex"]
    assert len(filled["items"]) > 2 and all(i["source"] == "ossdex" for i in filled["items"][2:])
    assert [i["rank"] for i in filled["items"]] == list(range(1, len(filled["items"]) + 1))

    # the Developers kind is gone: the parameter is ignored and never changes the shape
    legacy = client.get("/api/trending", params={"since": "daily", "kind": "developers"}).json()
    assert "kind" not in legacy and all("login" not in i for i in legacy["items"])

    assert client.get("/api/trending", params={"since": "hourly"}).status_code == 422

    tr_http = client.get("/api/repos", params={"trended": "true"}).json()
    assert [i["full_name"] for i in tr_http["items"]] == ["acme/langchain-agent"]
    assert client.get("/api/facets").json()["trended"] == 1

    # /api/facets/values
    fv = client.get("/api/facets/values", params={"kind": "topics", "q": "lang"}).json()
    assert fv == [{"value": "langchain", "count": 1}]
    assert client.get("/api/facets/values", params={"kind": "topics", "q": ""}).status_code == 422


def test_api_cache_respects_no_store(db):
    import asyncio

    from ossdex_server.cache import ApiCacheMiddleware, ResponseCache

    calls = []

    def make(cc):
        async def app(scope, receive, send):
            calls.append(1)
            await send({"type": "http.response.start", "status": 200,
                        "headers": [(b"cache-control", cc), (b"content-type", b"application/json")]})
            await send({"type": "http.response.body", "body": b"{}"})
        return app

    async def hit(mw):
        sent = []

        async def send(m):
            sent.append(m)
        scope = {"type": "http", "method": "GET", "path": "/api/x", "query_string": b""}
        await mw(scope, None, send)
        return dict(sent[0]["headers"])

    cache = ResponseCache(db)
    mw = ApiCacheMiddleware(make(b"no-store"), cache)
    h1 = asyncio.run(hit(mw))
    h2 = asyncio.run(hit(mw))
    assert h1[b"cache-control"] == b"no-store" and h2[b"cache-control"] == b"no-store"
    assert len(calls) == 2  # second call reached the handler: nothing was stored

    calls.clear()
    mw = ApiCacheMiddleware(make(b"private"), ResponseCache(db))
    asyncio.run(hit(mw))
    h = asyncio.run(hit(mw))
    assert len(calls) == 1 and h[b"x-cache"] == b"hit"


def test_trending_old_db_without_tables(settings, db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    c.executescript("DROP TABLE trending_repos; DROP TABLE IF EXISTS trending_devs;")
    c.close()
    old_db = ReadDb(db_path)
    try:
        client = TestClient(create_app(settings, toolbox=Toolbox(old_db, settings)))
        assert client.get("/api/trending").json() == {"day": None, "since": "daily", "items": []}
        res = client.get("/api/trending", params={"backfill": 1}).json()
        assert res["day"] is None and res["items"] and all(i["source"] == "ossdex" for i in res["items"])
    finally:
        old_db.close()


def test_discover_api_contract_validation_cache_and_warmup(client, db):
    from ossdex_server import repo_query as rq

    r = client.get("/api/discover", params={"seed": 123})
    assert r.status_code == 200
    assert r.headers.get("x-cache") == "miss"
    body = r.json()
    assert body["seed"] == 123
    assert isinstance(body["themes"], list) and body["themes"]
    first = body["themes"][0]
    assert {"key", "title", "blurb", "total", "items"} == set(first.keys())
    assert first["total"] > 0 and len(first["items"]) <= 6
    assert "full_name" in first["items"][0] and "sparkline" in first["items"][0]

    # Repeated identical call hits the response cache
    r_hit = client.get("/api/discover", params={"seed": 123})
    assert r_hit.status_code == 200 and r_hit.headers.get("x-cache") == "hit"
    assert r_hit.json() == body

    # Empty theme string behaves the same as omitted
    r_empty_theme = client.get("/api/discover", params={"seed": 123, "theme": ""})
    assert r_empty_theme.status_code == 200 and r_empty_theme.json() == body

    # Specific theme and per=2
    one = client.get("/api/discover", params={"seed": 5, "theme": "random", "per": 2})
    assert one.status_code == 200
    one_body = one.json()
    assert len(one_body["themes"]) == 1
    assert one_body["themes"][0]["key"] == "random"
    assert len(one_body["themes"][0]["items"]) == 2

    # Validation errors -> 422
    assert client.get("/api/discover").status_code == 422
    assert client.get("/api/discover", params={"seed": -1}).status_code == 422
    assert client.get("/api/discover", params={"seed": 2147483648}).status_code == 422
    assert client.get("/api/discover", params={"seed": 1, "per": 0}).status_code == 422
    assert client.get("/api/discover", params={"seed": 1, "per": 25}).status_code == 422
    assert client.get("/api/discover", params={"seed": 1, "theme": "bogus"}).status_code == 422

    # lens + themes params
    two = client.get("/api/discover", params=[("seed", 1), ("themes", "random"), ("themes", "rising"), ("per", 24)])
    assert [t["key"] for t in two.json()["themes"]] == ["random", "rising"]
    lens = client.get("/api/discover", params=[("seed", 1), ("theme", "random"), ("per", 24), ("languages", "rust")])
    assert [i["full_name"] for i in lens.json()["themes"][0]["items"]] == ["acme/rust-db"]
    stale = client.get("/api/discover", params={"seed": 1, "theme": "random", "per": 24, "active_only": "true"})
    assert "acme/rust-db" not in {i["full_name"] for i in stale.json()["themes"][0]["items"]}
    nothing = client.get("/api/discover", params=[("seed", 1), ("languages", "cobol")])
    assert nothing.status_code == 200 and nothing.json()["themes"] == []
    assert client.get("/api/discover", params={"seed": 1, "themes": "bogus"}).status_code == 422

    # warm_cache populates theme_ids for all DISCOVER_THEMES
    client.app.state.warm_cache()
    version = db.data_version()
    for t in rq.DISCOVER_THEMES:
        assert db.get_theme_cache(version, t.key) is not None


def test_discover_niches_api_contract(client):
    r = client.get("/api/discover/niches")
    assert r.status_code == 200
    assert r.json() == {"niches": []}  # the fixture has no topic with 5 gaining repos
    ok = client.get("/api/discover/niches", params=[("languages", "go"), ("permissive_only", "true"),
                                                     ("active_only", "true"), ("limit", 16)])
    assert ok.status_code == 200 and isinstance(ok.json()["niches"], list)
    assert client.get("/api/discover/niches", params={"limit": 0}).status_code == 422
    assert client.get("/api/discover/niches", params={"limit": 17}).status_code == 422


def test_explore_api_contract(client, db_path):
    import sqlite3

    c = sqlite3.connect(db_path)
    c.execute("INSERT INTO repo_lists(ghr_id, list_id, section) VALUES (2, 4, 'Agents')")
    c.commit()
    c.close()

    topics = client.get("/api/explore/topics", params={"sort": "repos", "limit": 5}).json()
    assert {"total_topics", "items"} <= set(topics) and len(topics["items"]) <= 5
    assert "related_topics" not in topics
    focused = client.get("/api/explore/topics", params={"focus": "llm"}).json()
    assert focused["related_topics"] and focused["language_breakdown"]
    assert client.get("/api/explore/topics", params={"sort": "bogus"}).status_code == 422
    assert client.get("/api/explore/topics", params={"limit": 0}).status_code == 422

    lists = client.get("/api/explore/lists").json()
    assert [i["full_name"] for i in lists["items"]] == ["acme/rust-db"]
    assert lists["total_lists"] == 1
    assert client.get("/api/explore/lists", params={"sort": "pushed"}).status_code == 200
    assert client.get("/api/explore/lists", params={"sort": "nope"}).status_code == 422
    detail = client.get("/api/explore/lists/acme/rust-db").json()
    assert detail["sections"] == [{"name": "Agents", "count": 1}]
    assert detail["repos"][0]["full_name"] == "acme/langchain-agent"
    assert detail["repos"][0]["list_section"] == "Agents"
    assert client.get("/api/explore/lists/acme/rag-kit").status_code == 404
    assert client.get("/api/explore/lists/no/such").status_code == 404

    langs = client.get("/api/explore/languages").json()
    assert set(langs) == {"total_languages", "total_repos", "total_gain_7d", "items"}
    assert langs["total_languages"] == 3
    one = client.get("/api/explore/languages", params={"focus": "go"}).json()
    assert [i["language"] for i in one["items"]] == ["Go"]
    assert client.get("/api/explore/languages", params={"sort": "x"}).status_code == 422


def test_explore_warmup_fills_cache(client, tb, db_path, monkeypatch):
    import sqlite3

    from ossdex_server import api, repo_query

    c = sqlite3.connect(db_path)
    c.execute("INSERT INTO repo_lists(ghr_id, list_id, section) VALUES (2, 4, 'Agents')")
    c.commit()
    c.close()
    monkeypatch.setattr(api, "LANG_HUB_PAGE", 1)  # the fixture has only a few repos per language
    real = repo_query.explore_list_detail
    monkeypatch.setattr(repo_query, "explore_list_detail",
                        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("one bad list")))
    tb.cache.snapshot()
    client.app.state.warm_cache()  # a failing step must not stop the steps after it
    monkeypatch.setattr(repo_query, "explore_list_detail", real)
    for path in ("/api/explore/topics", "/api/explore/lists", "/api/explore/languages"):
        assert tb.cache.get(("api", path, ())) is not None

    # The URLs the web app sends. The first request for each must already be a cache hit: that
    # only happens when the warmed key equals the key the middleware builds from the request.
    topic = repo_query.explore_topics(tb.db)["items"][0]["topic"]
    lang = repo_query.explore_languages(tb.db)["items"][0]["language"]
    for url in (
        "/api/explore/topics?sort=gain_7d&limit=60",
        "/api/explore/lists?sort=repos&limit=60",
        "/api/explore/languages?sort=repos",
        f"/api/repos?page=1&page_size=48&topics={topic}&sort=gain_7d",
        f"/api/explore/topics?q={topic}&focus={topic}&limit=5",
        f"/api/repos?languages={lang}&page_size=1&sort=gain_7d",
        "/api/discover/niches?limit=8",
        "/api/trending?since=weekly&limit=50&backfill=1",
    ):
        r = client.get(url)
        assert r.status_code == 200, url
        if "backfill_pending" in r.text:  # never cached, by design
            continue
        assert r.headers["x-cache"] == "hit", url
    # the list-detail warm step failed above, so that page is a miss, but the others still warmed
    assert client.get("/api/explore/lists/acme/rust-db").headers["x-cache"] == "miss"


def test_small_model_mistakes_work_through_the_mcp_layer(tb):
    import asyncio
    import json
    from typing import get_args

    from ossdex_core.licenses import LicenseKind
    from ossdex_server.mcp import create_mcp

    mcp = create_mcp(tb)

    def call(name, args):
        res = asyncio.run(mcp.call_tool(name, args))
        content = res[0] if isinstance(res, tuple) else res  # (content, structured) on newer mcp
        text = content[0].text
        return text, json.loads(text)

    for kind in get_args(LicenseKind):  # every kind the schema offers must be accepted
        assert "error" not in call("list_repos", {"license_kind": kind})[1], kind
    assert "acme/" in str(call("trending", {"period": "weekly"})[1])  # the old spelling
    link = call("get_repo", {"full_name": "https://github.com/acme/rag-kit.git"})[1]
    assert link["repo"] == "acme/rag-kit"
    text, _ = call("list_repos", {})
    assert "\n" not in text  # compact JSON
    props = {t.name: t for t in asyncio.run(mcp.list_tools())}["search_repos"].inputSchema["properties"]
    assert props["limit"]["maximum"] == 25


def test_api_repo_detail_exposes_parent_and_tracked_forks(client, db_path):
    import sqlite3

    with sqlite3.connect(db_path) as c:
        c.execute(
            "UPDATE repos SET is_fork = 1, parent_ghr_id = 1, parent_full_name = 'acme/golang-api' "
            "WHERE ghr_id = 2"
        )
    parent = client.get("/api/repos/acme/golang-api").json()
    assert parent["is_fork"] is False
    assert parent["parent"] is None
    assert parent["tracked_forks_total"] == 1
    assert [f["full_name"] for f in parent["tracked_forks"]] == ["acme/langchain-agent"]

    child = client.get("/api/repos/acme/langchain-agent").json()
    assert child["is_fork"] is True
    assert child["parent"]["indexed"] is True
    assert child["parent"]["full_name"] == "acme/golang-api"
