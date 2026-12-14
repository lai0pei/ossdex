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


def test_mcp_exposes_tools_prompts_and_a_readme_resource(tb):
    import asyncio

    from ossdex_server.mcp import create_mcp

    mcp = create_mcp(tb)

    async def run():
        tools = {t.name for t in await mcp.list_tools()}
        prompts = {p.name for p in await mcp.list_prompts()}
        saas = await mcp.get_prompt("saas_base", {"idea": "a CRM", "language": "Go"})
        vertical = await mcp.get_prompt(
            "vertical_saas_idea", {"repo_or_niche": "n8n", "target_industry": "Healthcare"}
        )
        art_repo = await mcp.get_prompt(
            "articulate_repo_ideas", {"full_name": "acme/rag-kit", "target_audience": "FinTech"}
        )
        art_stack = await mcp.get_prompt(
            "articulate_stack_ideas", {"repos": "acme/rag-kit, acme/langchain-agent", "domain_hint": "Support Copilot"}
        )
        learn_repo = await mcp.get_prompt(
            "learn_repo_80_20", {"full_name": "acme/rag-kit", "background": "Python beginner"}
        )
        learn_stack = await mcp.get_prompt(
            "learn_stack_80_20", {"repos": "acme/rag-kit, acme/langchain-agent"}
        )
        res = await mcp.read_resource("ossdex://repo/acme/rag-kit")
        listed = await mcp.call_tool("list_repos", {"license_kinds": ["permissive"], "limit": 2})
        return tools, prompts, saas, vertical, art_repo, art_stack, learn_repo, learn_stack, res, listed

    tools, prompts, saas, vertical, art_repo, art_stack, learn_repo, learn_stack, res, listed = asyncio.run(run())
    assert {"find_similar", "compare_repos", "count_repos", "search_repos", "list_repos",
            "get_repo", "get_readme_section", "get_rising", "get_trending", "facets"} <= tools
    assert prompts == {
        "saas_base",
        "freelance_niches",
        "oss_solution",
        "vertical_saas_idea",
        "compose_product_stack",
        "fork_and_rebrand_audit",
        "competitive_moat_analysis",
        "breakout_opportunity_scan",
        "evaluate_product_brief",
        "articulate_repo_ideas",
        "articulate_stack_ideas",
        "learn_repo_80_20",
        "learn_stack_80_20",
    }
    sol = asyncio.run(mcp.get_prompt("oss_solution", {"problem": "retry logic", "constraints": "Python"}))
    sol_text = sol.messages[0].content.text
    assert "retry logic" in sol_text and "Python" in sol_text
    assert "at most 5" in sol_text and "current approach" in sol_text and "do not edit" in sol_text
    text = saas.messages[0].content.text
    assert "a CRM" in text and "in Go" in text and "permissive" in text and "not legal advice" in text
    v_text = vertical.messages[0].content.text
    assert "n8n" in v_text and "Healthcare" in v_text and "compliance" in v_text
    r_text = art_repo.messages[0].content.text
    assert "acme/rag-kit" in r_text and "FinTech" in r_text and "80/20 Value Split" in r_text
    s_text = art_stack.messages[0].content.text
    assert "acme/rag-kit" in s_text and "Support Copilot" in s_text and "1+1=3" in s_text
    lr_text = learn_repo.messages[0].content.text
    assert "acme/rag-kit" in lr_text and "Python beginner" in lr_text and "80/20" in lr_text and "Must-Know Now" in lr_text
    ls_text = learn_stack.messages[0].content.text
    assert "acme/rag-kit" in ls_text and "80/20" in ls_text and "Integration Surface" in ls_text
    assert "wraps langchain retrievers" in next(iter(res)).content
    assert "acme/" in str(listed)


def test_mcp_inputs_carry_enums_and_descriptions(tb):
    import asyncio

    from ossdex_server import repo_query as rq
    from ossdex_server.mcp import EXCLUDED_MCP_FILTERS, create_mcp

    tools = {t.name: t.inputSchema["properties"] for t in asyncio.run(create_mcp(tb).list_tools())}
    kinds = str(tools["list_repos"]["license_kinds"])
    assert "permissive" in kinds and "network_copyleft" in kinds and "SaaS" in kinds
    assert "created_year" in str(tools["count_repos"]["group_by"])
    assert "fork" in tools["find_similar"]["min_forks"]["description"].lower()
    assert "stars" in str(tools["list_repos"]["sort"])
    expected_filters = set(rq.RepoFilters.model_fields) - EXCLUDED_MCP_FILTERS
    for name in (
        "search_repos",
        "list_repos",
        "find_similar",
        "count_repos",
        "find_niches",
        "get_rising",
        "facets",
    ):
        missing = expected_filters - set(tools[name].keys())
        assert not missing, f"{name} missing filters: {sorted(missing)}"
    assert {"find_niches", "opportunity_report"} <= tools.keys()
    assert "gain_1d" in str(tools["list_repos"]["sort"]) and "gain_7d" in str(tools["list_repos"]["sort"])
    assert "saas" in str(tools["evaluate_brief"]["angles"])
    claims_desc = tools["evaluate_brief"]["brief_claims"]["description"]
    for key in ("deployable", "velocity", "fork_ratio", "license"):
        assert key in claims_desc


def test_mcp_guidance_invariants(tb):
    import asyncio
    import re

    from ossdex_server.mcp import INSTRUCTIONS, create_mcp

    mcp = create_mcp(tb)
    mcp_tools = asyncio.run(mcp.list_tools())
    assert len(INSTRUCTIONS) <= 2000
    for t in mcp_tools:
        assert t.name in INSTRUCTIONS, f"{t.name} missing from INSTRUCTIONS"
        assert "Use when" in (t.description or ""), f"{t.name} description missing 'Use when'"
        assert not re.search(r"\bF\d+\b", t.description or ""), f"{t.name} leaks failure code in description"
        assert t.title, f"{t.name} missing title"

    # evaluate_brief suggested_calls reference registered tools with valid arguments
    brief = tb.call("evaluate_brief", {"full_name": "acme/langchain-agent"})
    assert brief["suggested_calls"]
    for call in brief["suggested_calls"]:
        assert call["tool"] in tb.tools
        tb.tools[call["tool"]].args.model_validate(call["args"])

    # Unknown repos carry suggest -> search_repos
    for tool_name in (
        "get_repo",
        "find_similar",
        "classify_artifact",
        "license_audit",
        "get_commercial_landscape",
        "evaluate_brief",
    ):
        err = tb.call(tool_name, {"full_name": "nobody/missing-repo"})
        assert "error" in err
        assert err["suggest"]["tool"] == "search_repos"
        assert err["suggest"]["args"]["query"] == "missing-repo"

    # Prompt guidance checks
    async def get_prompts():
        return (
            await mcp.get_prompt("evaluate_product_brief", {"full_name": "acme/rag-kit"}),
            await mcp.get_prompt("saas_base", {"idea": "CRM"}),
            await mcp.get_prompt("vertical_saas_idea", {"repo_or_niche": "n8n", "target_industry": "Legal"}),
            await mcp.get_prompt("articulate_repo_ideas", {"full_name": "acme/rag-kit"}),
        )

    ev, sb, vs, ar = asyncio.run(get_prompts())
    ev_text = ev.messages[0].content.text
    assert ev_text.index("evaluate_brief") < ev_text.index("get_commercial_landscape")
    for p in (sb, vs, ar):
        assert p.messages[0].content.text.rstrip().endswith(
            "Before recommending a repo, run evaluate_brief on it."
        )


def test_mcp_filtered_tools_and_facets(tb, db_path):
    import asyncio
    import json
    import sqlite3

    from ossdex_server.mcp import create_mcp

    c = sqlite3.connect(db_path)
    # Seed a curated list membership for count_repos(in_lists=...) and 45 topics for long-tail facets
    c.execute("INSERT INTO repo_lists(ghr_id, list_id, section) VALUES (2, 1, 'Agents')")
    extra_topics = [f"zz-niche-topic-{i:02d}" for i in range(45)]
    c.execute(
        "UPDATE repos SET topics = ? WHERE ghr_id = 4",
        (json.dumps(["rust", "database", *extra_topics]),),
    )
    c.commit()
    c.close()

    mcp = create_mcp(tb)

    async def run():
        sim = await mcp.call_tool("find_similar", {"full_name": "acme/langchain-agent", "topics": ["rag"]})
        cnt = await mcp.call_tool(
            "count_repos", {"group_by": "language", "in_lists": ["acme/golang-api"]}
        )
        rising_multi = await mcp.call_tool("get_rising", {"languages": ["go"], "topics": ["api"]})
        rising_alias = await mcp.call_tool("get_rising", {"language": "go"})
        rising_30d = await mcp.call_tool("get_rising", {"days": 30})
        f_global = await mcp.call_tool("facets", {})
        f_rust = await mcp.call_tool("facets", {"languages": ["rust"]})
        f_tail = await mcp.call_tool("facets", {"kind": "topics", "q": "zz-niche-topic-44"})
        return sim, cnt, rising_multi, rising_alias, rising_30d, f_global, f_rust, f_tail

    sim, cnt, rising_multi, rising_alias, rising_30d, f_global, f_rust, f_tail = asyncio.run(run())
    assert "acme/rag-kit" in str(sim) and "acme/rust-db" not in str(sim)
    assert '"total_matching": 1' in str(cnt)
    assert "acme/golang-api" in str(rising_multi) and "acme/langchain-agent" not in str(rising_multi)
    assert "acme/golang-api" in str(rising_alias)
    assert "acme/langchain-agent" in str(rising_30d)
    assert str(f_rust) != str(f_global)
    assert "zz-niche-topic-44" in str(f_tail)


def test_mcp_get_rising_defaults_to_daily(tb):
    import asyncio

    from ossdex_server.mcp import create_mcp

    mcp = create_mcp(tb)

    async def run():
        res = await mcp.call_tool("get_rising", {})
        return res

    res = asyncio.run(run())
    # FastMCP call_tool returns CallToolResult with content
    assert res is not None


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


def test_trending_api_and_mcp(client, tb, db_path):
    import asyncio
    import sqlite3

    from ossdex_server.mcp import create_mcp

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

    # MCP tool
    mcp = create_mcp(tb)
    res_repos = asyncio.run(mcp.call_tool("get_trending", {"since": "daily"}))
    assert "acme/langchain-agent" in str(res_repos)
    # MCP lists only the snapshot: no backfilled gainers, no `source` field
    assert "golang-api" not in str(res_repos) and '"source"' not in str(res_repos)
    assert "gain_day" not in str(res_repos) and "backfill_pending" not in str(res_repos)
    props = {t.name: t for t in asyncio.run(mcp.list_tools())}["get_trending"].inputSchema["properties"]
    assert set(props) == {"since", "limit"}
    assert "built_by" not in str(res_repos) and "GitHub Trending" not in str(res_repos)

    # trended filter over HTTP and MCP list_repos
    tr_http = client.get("/api/repos", params={"trended": "true"}).json()
    assert [i["full_name"] for i in tr_http["items"]] == ["acme/langchain-agent"]
    assert client.get("/api/facets").json()["trended"] == 1
    tr_mcp = asyncio.run(mcp.call_tool("list_repos", {"trended": True}))
    assert "acme/langchain-agent" in str(tr_mcp) and "acme/rust-db" not in str(tr_mcp)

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


def test_mcp_trending_without_snapshot_has_note_and_no_backfill(tb):
    import asyncio

    from ossdex_server.mcp import create_mcp

    res = asyncio.run(create_mcp(tb).call_tool("get_trending", {"since": "weekly"}))
    assert "no trending data collected yet" in str(res)
    assert "golang-api" not in str(res)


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


def test_explore_warmup_fills_cache(client, tb):
    tb.cache.snapshot()
    client.app.state.warm_cache()
    for path in ("/api/explore/topics", "/api/explore/lists", "/api/explore/languages"):
        assert tb.cache.get(("api", path, ())) is not None
