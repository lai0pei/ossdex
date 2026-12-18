import json

import pytest
from ossdex_server.tools import Toolbox, cap


@pytest.fixture
def tb(db, settings):
    return Toolbox(db, settings)


def test_schemas_cover_all_tools(tb):
    schemas = {s["name"]: s for s in tb.schemas()}
    expected = {"search_repos", "list_repos", "get_repo", "get_readme_section", "find_similar",
                "compare_repos", "count_repos", "facets", "trending"}
    assert set(schemas) == expected
    assert "query" in schemas["search_repos"]["input_schema"]["properties"]
    assert all(s["description"] for s in schemas.values())


def test_search_repos_tool(tb):
    res = tb.call("search_repos", {"query": "langchain agents", "limit": 3})
    assert res["repos"][0]["repo"] == "acme/langchain-agent"
    assert res["as_of"] == "2026-10-27T06:13:21Z"
    assert set(res["repos"][0]) <= {"repo", "stars", "language", "license_kind", "description", "topics"}
    assert "data_coverage" not in res and "sources" not in res


def test_list_repos_tool_and_sort(tb):
    res = tb.call("list_repos", {"language": "go", "sort": "stars"})
    assert [r["repo"] for r in res["repos"]] == ["acme/golang-api", "bare/unenriched"]
    assert res["total_matching"] == 2


def test_get_repo_and_errors(tb):
    res = tb.call("get_repo", {"full_name": "acme/langchain-agent"})
    assert res["readme_intro"].startswith("# langchain-agent")
    assert res["open_issues"] == 2 and res["github_url"] == "https://github.com/acme/langchain-agent"
    assert "not in the database" in tb.call("get_repo", {"full_name": "x/y"})["error"]
    assert "note" in tb.call("get_repo", {"full_name": "bare/unenriched"})
    assert tb.call("nope", {})["error"].startswith("unknown tool")
    assert tb.call("search_repos", {})["error"] == "invalid arguments"


def test_trending_ranks_by_star_gain(tb):
    res = tb.call("trending", {"period": "week"})
    assert [r["repo"] for r in res["repos"]] == ["acme/langchain-agent", "foo/vector-search",
                                                  "acme/golang-api"]
    assert res["repos"][0]["stars_gained"] == 300
    res1 = tb.call("trending", {"period": "day", "language": "go"})
    assert [r["repo"] for r in res1["repos"]] == ["acme/golang-api"]
    assert "note" in tb.call("trending", {"period": "day", "language": "rust"})  # nothing measurable


def test_facets_tool_and_readme_tool(tb):
    f = tb.call("facets", {"kind": "languages"})
    assert {x["value"] for x in f["languages"]} >= {"go", "python", "rust"}
    r = tb.call("get_readme_section", {"full_name": "acme/rag-kit", "query": "langchain"})
    assert "langchain" in r["sections"][0]["text"].lower()


def test_cap_trims_lists_to_the_size_limit():
    res = cap({"repos": [{"repo": f"a/{i}", "description": "x" * 500} for i in range(100)]}, 5000)
    assert len(json.dumps(res)) <= 5200 and "truncated" in res and len(res["repos"]) < 100


def test_unlicensed_repos_are_flagged_for_the_model(db_path, settings):
    import sqlite3

    from ossdex_server.db import ReadDb
    d = ReadDb(db_path)
    try:
        licensed = Toolbox(d, settings)
        assert licensed.stats()["require_license"] is True
    finally:
        d.close()
    with sqlite3.connect(db_path) as c:
        c.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('require_license', '0')")
    d = ReadDb(db_path)
    try:
        tb = Toolbox(d, settings)
        assert tb.stats()["require_license"] is False
    finally:
        d.close()


def test_find_similar_compare_and_count_tools(tb):
    sim = tb.call("find_similar", {"full_name": "acme/langchain-agent", "limit": 2})
    assert sim["repos"][0]["repo"] == "acme/rag-kit"
    assert "error" in tb.call("find_similar", {"full_name": "no/such"})

    cmp_ = tb.call("compare_repos", {"full_names": ["acme/golang-api", "acme/rust-db", "x/missing"]})
    assert [r["repo"] for r in cmp_["repos"]] == ["acme/golang-api", "acme/rust-db"]
    assert cmp_["missing"] == ["x/missing"]
    row = cmp_["repos"][0]
    assert row["forks_per_100_stars"] == 8.0 and row["license_kind"] == "permissive"
    assert "closed" in row["license_note"] and row["days_since_push"] is not None
    assert "error" in tb.call("compare_repos", {"full_names": ["acme/golang-api"]})  # needs 2+

    cnt = tb.call("count_repos", {"group_by": "license_kind"})
    assert cnt["groups"] == [{"value": "permissive", "repos": 6, "total_stars": 21100,
                              "median_stars": 2750}] and "permissive" in cnt["notes"]
    assert tb.call("count_repos", {"group_by": "language", "min_stars": 3000})["total_matching"] >= 1


def test_license_filter_and_filters_in_the_tools(tb):
    got = tb.call("list_repos", {"license_kind": "permissive", "language": "go"})
    assert {r["repo"] for r in got["repos"]} == {"acme/golang-api", "bare/unenriched"}
    assert "error" in tb.call("list_repos", {"license_kind": "nonsense"})
    assert "license_note" in tb.call("get_repo", {"full_name": "acme/rag-kit"})
    assert tb.call("get_repo", {"full_name": "acme/rag-kit"})["license_kind"] == "permissive"


def test_get_readme_section_hides_hidden_repos(tb):
    for name in ("gone/deleted", "old/archived-go", "low/below-threshold"):
        res = tb.call("get_readme_section", {"full_name": name, "query": "x"})
        assert "is not in the database" in res["error"] and "suggest" in res
    ok = tb.call("get_readme_section", {"full_name": "acme/rag-kit", "query": "rag"})
    assert "error" not in ok and ok["repo"] == "acme/rag-kit"


def test_hints_guide_a_small_model(tb):
    top = tb.call("search_repos", {"query": "langchain agents", "limit": 3})
    assert "get_repo(full_name='acme/langchain-agent')" in top["next"]
    assert "hint" in tb.call("search_repos", {"query": "zzzqqq"})
    bad = tb.call("search_repos", {"query": "x", "limit": 999})
    assert "limit" in bad["hint"] and "Example: search_repos(" in bad["hint"]
    assert "Example:" in tb.call("get_repo", {})["hint"]
    assert "search_repos" in tb.call("get_repo", {"full_name": "x/y"})["error"]
    assert "readme_section" in tb.call("get_repo", {"full_name": "acme/rag-kit"})["next"]
    assert "hint" in tb.call("nope", {})
    assert "next" in tb.call("facets", {})
    assert all("Example:" in s["description"] for s in tb.schemas())


def test_every_example_call_in_a_description_is_valid(tb):
    import ast

    from ossdex_server.tools import EXAMPLES

    assert set(EXAMPLES) == set(tb.tools)
    for name, text in EXAMPLES.items():
        call = ast.parse(text, mode="eval").body
        assert call.func.id == name
        kwargs = {k.arg: ast.literal_eval(k.value) for k in call.keywords}
        tb.tools[name].args.model_validate(kwargs)  # raises if a parameter was renamed or mistyped
