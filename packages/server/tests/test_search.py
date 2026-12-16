
import pytest
from ossdex_server import repo_query as rq
from ossdex_server.search import (
    _lexical,
    fts_query,
    query_terms,
    readme_sections,
    refine_ids,
    search,
    search_names,
    search_names_page,
    search_page,
    similar,
)


def names(hits):
    return [h["full_name"] for h in hits]


def test_query_terms_drop_stopwords():
    assert query_terms("what would be the AI project which are based on langchain") == [
        "ai", "based", "langchain"]
    assert query_terms("the and of") == ["the", "and", "of"]  # never empty


def test_lexical_prefilters_mixed_scripts_without_changing_results(db, monkeypatch):
    sqls = []
    real = db.query
    monkeypatch.setattr(db, "query", lambda sql, params=(): sqls.append(sql) or real(sql, params))
    mixed = _lexical(db, ["langchain", "数据库"], None)
    assert "instr(" in sqls[-1]  # an ASCII term next to a CJK one still narrows the table in SQL
    assert mixed == _lexical(db, ["langchain"], None)  # no fixture repo mentions 数据库
    assert mixed and mixed[0][1] > 0
    _lexical(db, ["café", "langchain"], None)
    assert "instr(" not in sqls[-1]  # an accented term can't be matched in SQL: scan everything


def test_langchain_ranks_the_langchain_repo_first(db):
    hits = search(db, "AI projects based on langchain")
    assert names(hits)[0] == "acme/langchain-agent"
    assert "acme/rag-kit" in names(hits)  # README mentions langchain, no topic
    top = hits[0]
    assert {"topic", "keyword"} & set(top["why"])



def test_filters_apply(db):
    hits = search(db, "langchain", rq.RepoFilters(languages=["rust"]))
    assert all(h["language"] == "Rust" for h in hits)
    hits = search(db, "database", rq.RepoFilters(min_stars=2500))
    assert "acme/rust-db" in names(hits)
    assert search(db, "go", rq.RepoFilters(languages=["cobol"])) == []


def test_growth_filter_in_search(db):
    hits = search(db, "database vector langchain", rq.RepoFilters(min_gain=130))
    assert names(hits) and set(names(hits)) <= {"acme/langchain-agent", "foo/vector-search"}
    assert "acme/rust-db" not in names(hits)  # no measurable gain


def test_bare_repos_are_found_by_name_and_language(db):
    hits = search(db, "unenriched")
    assert "bare/unenriched" in names(hits)
    go = search(db, "go projects", rq.RepoFilters(languages=["go"]))
    assert {"bare/unenriched", "acme/golang-api"} <= set(names(go))


def test_gone_repos_never_returned(db):
    assert "gone/deleted" not in names(search(db, "deleted removed"))



def test_snippet_comes_from_readme_chunk(db):
    hit = next(h for h in search(db, "agents with langchain and any llm")
               if h["full_name"] == "acme/langchain-agent")
    assert hit["snippet"] and "langchain" in hit["snippet"].lower()
    assert len(hit["snippet"]) <= 400


def test_readme_sections(db):
    secs = readme_sections(db, 2, "agents")
    assert secs and "langchain" in secs[0]["text"].lower()
    assert readme_sections(db, 6, "anything") == []  # no README



def test_similar_matches_by_description_and_topics_without_the_repo_itself(db):
    res = similar(db, "acme/langchain-agent", limit=3)
    got = names(res["repos"])
    assert got and "acme/langchain-agent" not in got and "acme/rag-kit" in got


def test_similar_honours_filters_and_unknown_repos(db):
    res = similar(db, "acme/langchain-agent", rq.RepoFilters(languages=["rust"]), limit=5)
    assert all(h["language"] == "Rust" for h in res["repos"])
    assert similar(db, "nobody/nothing") is None


@pytest.mark.parametrize("q", ['"unbalanced', "a* OR -b", "NEAR(x y)", "x AND", "col:val", "'; --"])
def test_hostile_query_text_never_breaks_fts(db, q):
    search(db, q)  # must not raise a malformed MATCH error
    match = fts_query(q)
    assert match is None or all(t.startswith('"') for t in match.split(" OR "))


def test_search_names_matches_title_only_and_ranks_exact_first(db):
    hits = search_names(db, "langchain")
    assert names(hits) == ["acme/langchain-agent"]  # NOT acme/rag-kit (README-only)
    assert hits[0]["why"] == ["name"] and hits[0]["snippet"] is None

    acme = search_names(db, "acme")
    assert set(names(acme)) == {"acme/langchain-agent", "acme/golang-api", "acme/rust-db", "acme/rag-kit"}
    assert [h["stars"] for h in acme] == sorted((h["stars"] for h in acme), reverse=True)

    # Exact repo name ranks above prefix / word-start / substring
    exact = search_names(db, "rust-db")
    assert names(exact) == ["acme/rust-db"]
    # Hyphens and slashes stay inside terms
    assert names(search_names(db, "acme/rag-kit")) == ["acme/rag-kit"]
    assert names(search_names(db, "vector-search")) == ["foo/vector-search"]


def test_search_names_honours_filters_and_hides_non_ok_repos(db):
    assert search_names(db, "deleted") == []
    assert search_names(db, "below-threshold") == []
    assert search_names(db, "fork-py") == []
    hits = search_names(db, "acme", rq.RepoFilters(languages=["rust"]))
    assert names(hits) == ["acme/rust-db"]


def test_search_names_candidate_query_uses_covering_index(db):
    plan = " ".join(
        r[3] for r in db.query(
            "EXPLAIN QUERY PLAN SELECT ghr_id, lower(full_name) AS name FROM repos "
            "WHERE instr(lower(full_name), ?) > 0",
            ("langchain",),
        )
    )
    assert "COVERING INDEX" in plan


def test_search_names_page_sorts_and_paginates(db):
    items, total = search_names_page(db, "acme", sort="stars", page=1, page_size=2)
    assert total == 4 and len(items) == 2
    assert names(items) == ["acme/langchain-agent", "acme/golang-api"]
    items2, total2 = search_names_page(db, "acme", sort="oldest", page=1, page_size=2)
    assert total2 == 4 and names(items2)[0] == "acme/rust-db"


def test_search_names_page_gain_sort_orders_desc_with_nulls_last(db, monkeypatch):
    import ossdex_server.search as search_mod

    # Cold cache + small candidate set -> chunked SQL path
    items, total = search_names_page(db, "acme", sort="gain_7d", page=1, page_size=10)
    assert total == 4
    assert names(items)[:2] == ["acme/langchain-agent", "acme/golang-api"]
    assert set(names(items)[2:]) == {"acme/rust-db", "acme/rag-kit"}
    assert [i["gain_7d"] for i in items[:2]] == [300, 120]
    assert [i["gain_7d"] for i in items[2:]] == [None, None]

    # Force GainSnapshot path (warm cache / large candidate set) -> identical order
    monkeypatch.setattr(search_mod, "_GAIN_CHUNK_THRESHOLD", 0)
    items_snap, total_snap = search_names_page(db, "acme", sort="gain_7d", page=1, page_size=10)
    assert total_snap == total and names(items_snap) == names(items)
    items_1d, total_1d = search_names_page(db, "acme", sort="gain_1d", page=1, page_size=10)
    assert total_1d == 4 and names(items_1d)[:2] == ["acme/langchain-agent", "acme/golang-api"]


def test_filtered_search_keeps_readme_recall_beyond_global_candidates(db_path, monkeypatch):
    import sqlite3

    import ossdex_server.search as search_mod
    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    # 5 Python repos that repeat "quantumflux" heavily in their README so they dominate global bm25
    for i in range(5):
        gid = 500 + i
        c.execute(
            "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
            "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
            "(?, ?, ?, 'Python', 'python helper', '[\"python\"]', 'MIT', 1000, 10, 'ok', "
            "'2026-10-25', '2025-01-01', ?)",
            (gid, f"py/helper-{i}", f"https://github.com/py/helper-{i}", "quantumflux " * 20),
        )
        c.execute(
            "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
            "VALUES (?, 'readme', 0, 'Intro', ?, 'h')",
            (gid, f"py/helper-{i}\n" + ("quantumflux " * 20)),
        )
    # 1 Rust repo whose name, description and topics do NOT mention "quantumflux" — only its README does
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(600, 'rusty/stealth-engine', 'https://github.com/rusty/stealth-engine', 'Rust', "
        "'Fast storage engine', '[\"storage\"]', 'MIT', 800, 20, 'ok', '2026-10-25', '2025-01-01', "
        "'# Stealth Engine\\nSupports quantumflux indexing natively.')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (600, 'readme', 0, 'Intro', 'rusty/stealth-engine\\nSupports quantumflux indexing natively.', 'h2')"
    )
    c.commit()
    c.close()

    monkeypatch.setattr(search_mod, "CANDIDATES", 3)
    rdb = ReadDb(db_path)
    try:
        hits = search(rdb, "quantumflux", rq.RepoFilters(languages=["rust"]))
        assert names(hits) == ["rusty/stealth-engine"]
        assert "keyword" in hits[0]["why"]

        where, wparams = rq.where_clause(rq.RepoFilters(languages=["rust"]), rdb.latest_day())
        plan = " ".join(
            r[3] for r in rdb.query(
                "EXPLAIN QUERY PLAN SELECT f.rowid AS id, c.ghr_id, c.kind "
                "FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
                f"WHERE chunks_fts MATCH ? AND c.ghr_id IN (SELECT r.ghr_id FROM repos r WHERE {where}) "
                "ORDER BY bm25(chunks_fts) LIMIT ?",
                ['"quantumflux"', *wparams, 3],
            )
        )
        assert "LIST SUBQUERY" in plan
    finally:
        rdb.close()


def test_search_page_readme_off_matches_name_search(db):
    assert search_page(db, "langchain", readme=False) == search_names_page(db, "langchain")
    assert search_page(db, "goroutines", readme=False) == ([], 0)


def test_search_page_readme_finds_readme_only_and_ranks_name_first(db):
    # "goroutines" appears only in acme/golang-api's README
    items, total = search_page(db, "goroutines", readme=True)
    assert total == 1 and names(items) == ["acme/golang-api"]
    assert items[0]["why"] == ["readme"]
    assert items[0]["snippet"] and "goroutines" in items[0]["snippet"].lower()

    # "langchain" matches acme/langchain-agent by name and acme/rag-kit by README only
    items, total = search_page(db, "langchain", readme=True, sort="relevance")
    assert total == 2 and names(items) == ["acme/langchain-agent", "acme/rag-kit"]
    assert items[0]["why"] == ["name"] and items[0]["snippet"] is None
    assert items[1]["why"] == ["readme"] and items[1]["snippet"]
    assert "langchain" in items[1]["snippet"].lower()


def test_search_page_readme_cross_chunk_all_words_and_card_exclusion(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    # Repo with two words split across two different README chunks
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
    # Repo with only one of the two words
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
    # Repo whose card chunk (NOT readme chunk) mentions "cardonlytoken"
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(703, 'org/card-only', 'https://github.com/org/card-only', 'Rust', 'cardonlytoken desc', "
        "'[]', 'MIT', 500, 5, 'ok', '2026-10-25', '2025-01-01', NULL)"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (703, 'card', 0, NULL, 'org/card-only — cardonlytoken desc', 'h4')"
    )
    c.commit()
    c.close()

    rdb = ReadDb(db_path)
    try:
        items, total = search_page(rdb, "zephyr solstice", readme=True)
        assert total == 1 and names(items) == ["org/split-docs"]
        assert items[0]["why"] == ["readme"] and items[0]["snippet"]

        # kind='card' chunks must never match README search
        assert search_page(rdb, "cardonlytoken", readme=True) == ([], 0)
    finally:
        rdb.close()


def test_search_page_readme_sorts_paginates_and_hydrates_snippets(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    # High-star README-only match + low-star name match to test cross-kind star & gain ordering
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(710, 'small/nebula', 'https://github.com/small/nebula', 'Go', 'Small name match', "
        "'[]', 'MIT', 200, 10, 'ok', '2026-10-25', '2025-01-01', NULL)"
    )
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(711, 'big/engine', 'https://github.com/big/engine', 'Go', 'Big README match', "
        "'[]', 'MIT', 20000, 500, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (711, 'readme', 0, 'Overview', 'big/engine › Overview\nRuns on nebula runtime.', 'h11')"
    )
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(712, 'mid/toolkit', 'https://github.com/mid/toolkit', 'Rust', 'Mid README match', "
        "'[]', 'MIT', 5000, 100, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (712, 'readme', 0, 'Overview', 'mid/toolkit › Overview\nIntegrates with nebula clusters.', 'h12')"
    )
    c.executemany(
        "INSERT INTO repo_stats(ghr_id, day, stars, forks) VALUES (?, ?, ?, ?)",
        [
            (710, "2026-10-20", 190, 10), (710, "2026-10-27", 200, 10),
            (711, "2026-10-20", 19900, 500), (711, "2026-10-27", 20000, 500),
            (712, "2026-10-20", 4500, 100), (712, "2026-10-27", 5000, 100),
        ],
    )
    c.commit()
    c.close()

    rdb = ReadDb(db_path)
    try:
        # Relevance: name match first
        rel, total = search_page(rdb, "nebula", readme=True, sort="relevance", page_size=10)
        assert total == 3 and names(rel)[0] == "small/nebula"

        # Stars: whole union ordered by stars; pages joined equal one big page; snippets populated
        all_stars, total_s = search_page(rdb, "nebula", readme=True, sort="stars", page=1, page_size=10)
        assert total_s == 3 and names(all_stars) == ["big/engine", "mid/toolkit", "small/nebula"]
        p1, _ = search_page(rdb, "nebula", readme=True, sort="stars", page=1, page_size=2)
        p2, _ = search_page(rdb, "nebula", readme=True, sort="stars", page=2, page_size=2)
        assert names(p1 + p2) == names(all_stars)
        assert p1[0]["why"] == ["readme"] and p1[0]["snippet"] and "nebula" in p1[0]["snippet"].lower()
        assert p1[1]["why"] == ["readme"] and p1[1]["snippet"] and "nebula" in p1[1]["snippet"].lower()
        assert p2[0]["why"] == ["name"] and p2[0]["snippet"] is None

        # Gain sort across union: 712 (+500) > 711 (+100) > 710 (+10)
        by_gain, total_g = search_page(rdb, "nebula", readme=True, sort="gain_7d", page_size=10)
        assert total_g == 3 and names(by_gain) == ["mid/toolkit", "big/engine", "small/nebula"]
        assert by_gain[0]["snippet"] and "nebula" in by_gain[0]["snippet"].lower()
    finally:
        rdb.close()


def test_search_page_readme_snippet_centering_and_heading_fallback(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    filler = " ".join(["preamble"] * 90)  # > 700 chars before the match
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(720, 'org/deep-match', 'https://github.com/org/deep-match', 'Python', 'Deep README', "
        "'[]', 'MIT', 400, 5, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (720, 'readme', 0, 'Long', ?, 'h20')",
        (f"org/deep-match › Long\n{filler} supports hyperion streaming cleanly.",),
    )
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(721, 'org/heading-only', 'https://github.com/org/heading-only', 'Python', 'Heading README', "
        "'[]', 'MIT', 400, 5, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (721, 'readme', 0, 'Orion Protocol', 'org/heading-only › Orion Protocol\nDetails follow below.', 'h21')"
    )
    c.commit()
    c.close()

    rdb = ReadDb(db_path)
    try:
        items, _ = search_page(rdb, "hyperion", readme=True)
        assert names(items) == ["org/deep-match"]
        snip = items[0]["snippet"]
        assert snip and "hyperion" in snip.lower() and snip.startswith("…")

        items2, _ = search_page(rdb, "orion", readme=True)
        assert names(items2) == ["org/heading-only"]
        snip2 = items2[0]["snippet"]
        assert snip2 and "orion" in snip2.lower()
    finally:
        rdb.close()


@pytest.mark.parametrize("q", ['"unbalanced', "a* OR -b", "x AND", "---", "!!!"])
def test_search_page_readme_filters_and_hostile_queries(db, q):
    search_page(db, q, readme=True)  # must not raise
    filtered, total = search_page(db, "langchain", rq.RepoFilters(languages=["rust"]), readme=True)
    assert filtered == [] and total == 0
    py_hits, py_total = search_page(db, "langchain", rq.RepoFilters(languages=["python"]), readme=True)
    assert py_total == 2 and set(names(py_hits)) == {"acme/langchain-agent", "acme/rag-kit"}


def test_refine_search_chains_keywords_across_readme_and_name(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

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

    rdb = ReadDb(db_path)
    try:
        items1, total1 = search_page(rdb, "", within=["zephyr"])
        assert total1 == 2 and {i["ghr_id"] for i in items1} == {701, 702}
        assert all(i["why"] == ["readme"] and i["snippet"] for i in items1)

        items2, total2 = search_page(rdb, "", within=["zephyr", "solstice"])
        assert total2 == 1 and [i["ghr_id"] for i in items2] == [701]
        assert items2[0]["why"] == ["readme"] and items2[0]["snippet"]

        # Live q + within with readme=True vs readme=False
        items3, total3 = search_page(rdb, "solstice", within=["zephyr"], readme=True)
        assert total3 == 1 and [i["ghr_id"] for i in items3] == [701]
        assert items3[0]["why"] == ["readme"] and "solstice" in items3[0]["snippet"].lower()
        assert search_page(rdb, "solstice", within=["zephyr"], readme=False) == ([], 0)

        # Repo whose name matches k1 and whose README matches k2
        mixed, mixed_total = search_page(rdb, "", within=["split-docs", "solstice"])
        assert mixed_total == 1 and [i["ghr_id"] for i in mixed] == [701]
        assert mixed[0]["why"] == ["readme"] and "solstice" in mixed[0]["snippet"].lower()

        acme_go, acme_total = search_page(rdb, "", within=["acme", "goroutines"])
        assert acme_total == 1 and names(acme_go) == ["acme/golang-api"]
        assert acme_go[0]["why"] == ["readme"] and "goroutines" in acme_go[0]["snippet"].lower()

        # Live name query inside a README-matched chip keeps README snippet and reports both why tags
        live_name, live_total = search_page(rdb, "acme", within=["goroutines"], readme=False)
        assert live_total == 1 and names(live_name) == ["acme/golang-api"]
        assert live_name[0]["why"] == ["name", "readme"]
        assert live_name[0]["snippet"] and "goroutines" in live_name[0]["snippet"].lower()

        # Unknown word yields empty
        assert search_page(rdb, "", within=["zephyr", "nonexistentxyz"]) == ([], 0)
    finally:
        rdb.close()


def test_refine_search_relevance_ranks_name_before_readme_and_honours_explicit_sort(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(730, 'small/nebula', 'https://github.com/small/nebula', 'Go', 'Small name match', "
        "'[]', 'MIT', 200, 10, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (730, 'readme', 0, 'Intro', 'small/nebula › Intro\nUnrelated readme text.', 'h730')"
    )
    c.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(731, 'big/engine', 'https://github.com/big/engine', 'Go', 'Big README match', "
        "'[]', 'MIT', 20000, 500, 'ok', '2026-10-25', '2025-01-01', 'stub')"
    )
    c.execute(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) "
        "VALUES (731, 'readme', 0, 'Overview', 'big/engine › Overview\nRuns on nebula runtime.', 'h731')"
    )
    c.commit()
    c.close()

    rdb = ReadDb(db_path)
    try:
        rel, total = search_page(rdb, "", within=["nebula"], sort="relevance")
        assert total == 2 and names(rel) == ["small/nebula", "big/engine"]
        # Pure name match has no misleading README badge or unrelated README snippet
        assert rel[0]["why"] == ["name"] and rel[0]["snippet"] is None
        assert rel[1]["why"] == ["readme"] and rel[1]["snippet"] and "nebula" in rel[1]["snippet"].lower()

        by_stars, total_s = search_page(rdb, "", within=["nebula"], sort="stars")
        assert total_s == 2 and names(by_stars) == ["big/engine", "small/nebula"]
    finally:
        rdb.close()


def test_refine_ids_edge_cases_and_immutability(db):
    allowed = rq.matching_ids(db, rq.RepoFilters())
    snapshot = set(allowed)
    assert refine_ids(db, ["---"], allowed) == set()
    assert refine_ids(db, ["!!!"], allowed) == set()
    assert refine_ids(db, ["   "], allowed) == snapshot
    assert allowed == snapshot  # caller's set was not mutated

    # Punctuation-only and blank within in search_page never raise
    assert search_page(db, "", within=["---"]) == ([], 0)
    assert search_page(db, "", within=["   "]) == ([], 0)

    # Slashes and hyphens stay intact for name matching
    items, total = search_page(db, "", within=["acme/rag-kit"])
    assert total == 1 and names(items) == ["acme/rag-kit"]
    assert items[0]["why"] == ["name"] and items[0]["snippet"] is None


def test_multilingual_query_terms_and_normalization():
    # Mixed CJK + Latin without spaces splits at script boundaries
    assert query_terms("AI工具") == ["ai", "工具"]
    assert query_terms("中文LLM框架") == ["中文", "llm", "框架"]
    # Full-width ASCII and ideographic space normalize via NFKC
    assert query_terms("ＡＩ　深度学习、微调") == ["ai", "深度学习", "微调"]
    # Single-character CJK ideographs are kept (meaningful words), unlike 1-letter English noise
    assert query_terms("python 书") == ["python", "书"]
    assert query_terms("a python b") == ["python"]
    # Other world scripts stay intact
    assert query_terms("日本語テスト") == ["日本語テスト"]
    assert query_terms("한국어 검색") == ["한국어", "검색"]
    assert query_terms("ภาษาไทย ค้นหา") == ["ภาษาไทย", "ค้นหา"]
    assert query_terms("Tiếng Việt") == ["tiếng", "việt"]
    assert query_terms("Москва библиотека") == ["москва", "библиотека"]


def test_cjk_and_multilingual_search_across_descriptions_readmes_within_and_mcp(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb

    c = sqlite3.connect(db_path)
    long_cjk_prefix = "这是一个很长的中文项目介绍段落，用来测试搜索摘要是否能够准确居中定位到匹配关键词的位置。" * 8
    c.executemany(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(?, ?, ?, ?, ?, ?, 'MIT', ?, 10, 'ok', '2026-10-25', '2025-01-01', 'stub')",
        [
            (801, "cn/llm-book", "https://github.com/cn/llm-book", "Python",
             "《动手学大模型》开源免费的中文教程", '["llm"]', 9000),
            (802, "cn/seg-engine", "https://github.com/cn/seg-engine", "Rust",
             "开源免费的简易中文分词系统", '["nlp"]', 3000),
            (803, "cn/readme-only-llm", "https://github.com/cn/readme-only-llm", "Python",
             "Fast inference runtime", '["llm"]', 5000),
            (804, "jp/nlp-kit", "https://github.com/jp/nlp-kit", "Python",
             "日本語自然言語処理ライブラリ", '["japanese"]', 4000),
            (805, "kr/search-kr", "https://github.com/kr/search-kr", "Go",
             "한국어로 빠르게 검색하는 엔진", '["korean"]', 3500),
            (806, "th/thai-nlp", "https://github.com/th/thai-nlp", "Python",
             "ระบบประมวลผลภาษาไทยโอเพนซอร์ส", '["thai"]', 2500),
            (807, "eu/cafe-app", "https://github.com/eu/cafe-app", "TypeScript",
             "Application de café et résumé — Tiếng Việt & Москва", '["i18n"]', 2000),
        ],
    )
    c.executemany(
        "INSERT INTO chunks(ghr_id, kind, ord, heading, text, text_hash) VALUES (?, 'readme', 0, ?, ?, ?)",
        [
            (801, "简介", "cn/llm-book › 简介\n本书介绍大语言模型与深度学习实践。", "hc1"),
            (802, "特性", "cn/seg-engine › 特性\n支持高速中文分词与词性标注。", "hc2"),
            (803, "说明", f"cn/readme-only-llm › 说明\n{long_cjk_prefix}全面支持本地大模型推理与微调工具。", "hc3"),
            (804, "概要", "jp/nlp-kit › 概要\n高速な日本語形態素解析を提供します。", "hc4"),
            (805, "소개", "kr/search-kr › 소개\n한국어와 영어를 함께 지원합니다.", "hc5"),
            (806, "ภาพรวม", "th/thai-nlp › ภาพรวม\nเครื่องมือตัดคำภาษาไทยที่รวดเร็ว", "hc6"),
            (807, "Guide", "eu/cafe-app › Guide\nGère le café, le résumé, Tiếng Việt et библиотека Москва.", "hc7"),
        ],
    )
    c.commit()
    c.close()

    rdb = ReadDb(db_path)
    try:
        # 1. Default search (readme=False) finds Chinese descriptions even though repo names are ASCII
        items, total = search_page(rdb, "大模型", readme=False)
        assert total == 1 and names(items) == ["cn/llm-book"]
        assert items[0]["why"] == ["description"] and items[0]["snippet"] is None

        # 2. Substring inside continuous Chinese text ("分词" inside "开源免费的简易中文分词系统")
        seg, seg_total = search_page(rdb, "分词", readme=False)
        assert seg_total == 1 and names(seg) == ["cn/seg-engine"]

        # 3. README search finds continuous unspaced Chinese matches AND centers the snippet around the match
        rm_items, rm_total = search_page(rdb, "大模型", readme=True)
        assert rm_total == 2 and names(rm_items) == ["cn/llm-book", "cn/readme-only-llm"]
        assert rm_items[0]["why"] == ["description"]
        assert rm_items[1]["why"] == ["readme"]
        snip = rm_items[1]["snippet"]
        assert snip and "大模型" in snip and snip.startswith("…")

        # 4. Mixed Latin + CJK without spaces ("inference大模型" / "Python 分词")
        mixed_rm, mixed_total = search_page(rdb, "微调工具", readme=True)
        assert mixed_total == 1 and names(mixed_rm) == ["cn/readme-only-llm"]

        # 5. Refine-search (`within`) chains CJK + English seamlessly
        chained, chained_total = search_page(rdb, "", within=["大模型", "微调"])
        assert chained_total == 1 and names(chained) == ["cn/readme-only-llm"]
        assert chained[0]["why"] == ["readme"] and "微调" in chained[0]["snippet"]

        # 6. Japanese, Korean (with particle suffix), Thai, Cyrillic, Vietnamese, and accented Latin
        assert names(search_page(rdb, "日本語", readme=True)[0]) == ["jp/nlp-kit"]
        assert names(search_page(rdb, "形態素", readme=True)[0]) == ["jp/nlp-kit"]
        assert names(search_page(rdb, "한국어", readme=False)[0]) == ["kr/search-kr"]
        assert names(search_page(rdb, "ภาษาไทย", readme=True)[0]) == ["th/thai-nlp"]
        assert names(search_page(rdb, "москва", readme=False)[0]) == ["eu/cafe-app"]
        assert names(search_page(rdb, "tiếng", readme=False)[0]) == ["eu/cafe-app"]
        # Diacritic-folded accented Latin matches ASCII repo name first ("café" -> "eu/cafe-app")
        cafe_items, _ = search_page(rdb, "café", readme=False)
        assert names(cafe_items) == ["eu/cafe-app"] and cafe_items[0]["why"] == ["name"]

        # 7. MCP hybrid search() finds unspaced Chinese matches in both descriptions and README chunks
        mcp_hits = search(rdb, "微调工具")
        assert "cn/readme-only-llm" in names(mcp_hits)
        mcp_seg = search(rdb, "分词")
        assert "cn/seg-engine" in names(mcp_seg)
    finally:
        rdb.close()


def test_exact_name_pinned_first_and_synonyms_expand(db):
    assert names(search(db, "langchain-agent"))[0] == "acme/langchain-agent"
    from ossdex_server.search import expand_synonyms
    assert expand_synonyms(["k8s"]) == ["k8s", "kubernetes"]


def test_similar_ranks_by_shared_topics_before_falling_back_to_keywords(db, db_path):
    import sqlite3
    with sqlite3.connect(db_path) as w:  # give rag-kit two topics in common with langchain-agent
        w.executemany("INSERT OR IGNORE INTO repo_topics(topic, ghr_id) VALUES (?, 3)",
                      [("ai",), ("llm",)])
    res = similar(db, "acme/langchain-agent", limit=1)
    assert names(res["repos"]) == ["acme/rag-kit"] and "topics" in res["note"]
    assert "keywords" in similar(db, "acme/langchain-agent", limit=3)["note"]  # too few: falls back
