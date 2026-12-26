import json
import sqlite3

import pytest
from ossdex_server import repo_query as rq
from ossdex_server.db import DbError, ReadDb

from testsupport.helpers import build_fixture_db


def names(res):
    return [i["full_name"] for i in res["items"]]


def test_default_hides_gone_filtered_and_below(db):
    res = rq.list_repos(db, rq.RepoFilters())
    assert set(names(res)) == {"acme/golang-api", "acme/langchain-agent", "acme/rag-kit",
                               "acme/rust-db", "bare/unenriched", "foo/vector-search"}
    assert res["total"] == 6
    for hidden in ("gone/deleted", "old/archived-go", "acme/fork-py", "low/below-threshold"):
        assert hidden not in names(res)


def test_language_is_case_insensitive(db):
    res = rq.list_repos(db, rq.RepoFilters(languages=["go"]))
    assert set(names(res)) == {"acme/golang-api", "bare/unenriched"}  # "Go" and "GO"


def test_topics_require_all(db):
    assert names(rq.list_repos(db, rq.RepoFilters(topics=["langchain"]))) == ["acme/langchain-agent"]
    assert rq.list_repos(db, rq.RepoFilters(topics=["langchain", "go"]))["total"] == 0


def test_star_range_license_and_readme_filters(db):
    assert rq.list_repos(db, rq.RepoFilters(min_stars=3000))["total"] == 3
    assert rq.list_repos(db, rq.RepoFilters(max_stars=1000))["total"] == 1
    assert rq.list_repos(db, rq.RepoFilters(licenses=["apache-2.0"]))["total"] == 1
    with_readme = rq.list_repos(db, rq.RepoFilters(with_readme=True))
    assert "bare/unenriched" not in names(with_readme) and with_readme["total"] == 5


def test_date_filters(db):
    from datetime import date

    assert rq.list_repos(db, rq.RepoFilters(created_after=date(2025, 1, 1)))["total"] == 2
    assert set(names(rq.list_repos(db, rq.RepoFilters(pushed_after=date(2026, 10, 15))))) == {
        "acme/golang-api", "acme/langchain-agent", "foo/vector-search"}


def test_growth_is_measured_from_the_newest_snapshot(db):
    by = {i["full_name"]: i for i in rq.list_repos(db, rq.RepoFilters())["items"]}
    assert by["acme/langchain-agent"]["gain_1d"] == 50 and by["acme/langchain-agent"]["gain_7d"] == 300
    assert by["acme/golang-api"]["gain_1d"] == 20 and by["acme/golang-api"]["gain_7d"] == 120
    assert by["foo/vector-search"]["gain_1d"] == 30 and by["foo/vector-search"]["gain_7d"] == 150
    assert by["acme/rust-db"]["gain_1d"] is None  # only today's snapshot
    assert by["acme/rust-db"]["gain_7d"] is None


def test_min_gain_filter(db):
    got = rq.list_repos(db, rq.RepoFilters(min_gain=130, gain_days=7))
    assert set(names(got)) == {"acme/langchain-agent", "foo/vector-search"}
    got = rq.list_repos(db, rq.RepoFilters(min_gain=40, gain_days=1))
    assert names(got) == ["acme/langchain-agent"]


def test_min_gain_without_any_snapshots_matches_nothing(tmp_path):
    path = build_fixture_db(tmp_path / "empty.db")
    c = sqlite3.connect(path)
    c.execute("DELETE FROM repo_stats")
    c.commit()
    c.close()
    d = ReadDb(path)
    assert d.latest_day() is None and d.history_days() == 0
    assert rq.list_repos(d, rq.RepoFilters(min_gain=1))["total"] == 0
    assert rq.list_repos(d, rq.RepoFilters())["total"] == 6
    d.close()


def test_sorts_put_missing_values_last(db):
    by_gain = names(rq.list_repos(db, rq.RepoFilters(), sort="gain_7d"))
    assert by_gain[:3] == ["acme/langchain-agent", "foo/vector-search", "acme/golang-api"]
    assert by_gain[3:] == ["acme/rust-db", "acme/rag-kit", "bare/unenriched"]  # no gain: by stars
    assert names(rq.list_repos(db, rq.RepoFilters(), sort="gain_1d"))[:3] == [
        "acme/langchain-agent", "foo/vector-search", "acme/golang-api"]
    assert names(rq.list_repos(db, rq.RepoFilters(), sort="stars"))[0] == "acme/langchain-agent"
    assert names(rq.list_repos(db, rq.RepoFilters(), sort="forks"))[:2] == [
        "acme/langchain-agent", "acme/golang-api"]


def test_sort_oldest(db):
    items = rq.list_repos(db, rq.RepoFilters(), sort="oldest")["items"]
    dated = [i["created_at"] for i in items if i["created_at"]]
    assert dated == sorted(dated) and items[0]["full_name"] == "acme/rust-db"
    assert items[-1]["created_at"] is None  # no creation date -> last
    newest = [i["created_at"] for i in rq.list_repos(db, rq.RepoFilters(), sort="created")["items"]
              if i["created_at"]]
    assert dated == newest[::-1]


def test_pagination(db):
    p1 = rq.list_repos(db, rq.RepoFilters(), page=1, page_size=4)
    p2 = rq.list_repos(db, rq.RepoFilters(), page=2, page_size=4)
    assert len(p1["items"]) == 4 and len(p2["items"]) == 2 and p1["total"] == 6


def test_facets_ignore_own_filter_and_merge_case(db):
    f = rq.facets(db, rq.RepoFilters(languages=["rust"]))
    langs = {x["value"]: x["count"] for x in f["languages"]}
    assert langs["go"] == 2 and langs["python"] == 3 and "rust" in langs  # not limited to rust
    topics = {x["value"] for x in f["topics"]}
    assert topics == {"rust", "database"}  # topic facet follows the language filter


def test_repo_detail(db):
    d = rq.repo_detail(db, "ACME/Langchain-Agent")
    assert d["full_name"] == "acme/langchain-agent" and d["has_readme"] is True
    assert d["github_url"] == "https://github.com/acme/langchain-agent"
    assert [h["day"] for h in d["history"]] == ["2026-09-27", "2026-10-20", "2026-10-26", "2026-10-27"]
    assert d["history"][-1]["stars"] == 9000 and d["open_issues"] == 2
    assert d["readme"].startswith("# langchain-agent") and d["card"].startswith("acme/langchain-agent")
    assert rq.repo_detail(db, "gone/deleted") is None
    assert rq.repo_detail(db, "low/below-threshold") is None
    assert rq.repo_detail(db, "nope/nope") is None


def test_schema_version_is_checked(db_path):
    c = sqlite3.connect(db_path)
    c.execute("PRAGMA user_version = 7")
    c.commit()
    c.close()
    try:
        ReadDb(db_path)
        raise AssertionError("expected DbError")
    except DbError as e:
        assert "schema version 7" in str(e)


def test_db_is_read_only(db):
    try:
        db.conn.execute("DELETE FROM repos")
        raise AssertionError("write succeeded")
    except sqlite3.OperationalError as e:
        assert "readonly" in str(e)


def test_reader_works_while_the_collector_holds_a_write_transaction(db_path):
    from ossdex_core.store import connect

    writer = connect(db_path)
    writer.execute("BEGIN IMMEDIATE")
    writer.execute("UPDATE repos SET stars = 1 WHERE ghr_id = 1")  # uncommitted
    reader = ReadDb(db_path)
    try:
        assert reader.scalar("SELECT stars FROM repos WHERE ghr_id = 1") == 5000  # not 1
        assert rq.list_repos(reader, rq.RepoFilters())["total"] == 6
    finally:
        reader.close()
        writer.rollback()
        writer.close()


def test_licensed_only_skips_repos_without_a_license(db_path):
    with sqlite3.connect(db_path) as c:
        c.execute("UPDATE repos SET license = NULL WHERE full_name = 'acme/rag-kit'")
    d = ReadDb(db_path)
    try:
        everyone = names(rq.list_repos(d, rq.RepoFilters(), "stars", 1, 50))
        licensed = names(rq.list_repos(d, rq.RepoFilters(licensed_only=True), "stars", 1, 50))
        assert "acme/rag-kit" in everyone and "acme/rag-kit" not in licensed
        assert len(licensed) == len(everyone) - 1
    finally:
        d.close()


def test_license_kinds_filter(db_path):
    with sqlite3.connect(db_path) as c:
        c.execute("UPDATE repos SET license = 'AGPL-3.0' WHERE full_name = 'acme/rag-kit'")
        c.execute("UPDATE repos SET license = 'NOASSERTION' WHERE full_name = 'acme/rust-db'")
        c.execute("UPDATE repos SET license = 'GPL-3.0-only' WHERE full_name = 'acme/golang-api'")
        c.execute("UPDATE repos SET license = NULL WHERE full_name = 'bare/unenriched'")
    d = ReadDb(db_path)
    try:
        def kinds(*k):
            return set(names(rq.list_repos(d, rq.RepoFilters(license_kinds=list(k)), "stars", 1, 50)))

        assert kinds("permissive") == {"acme/langchain-agent", "foo/vector-search"}
        assert kinds("network_copyleft") == {"acme/rag-kit"}
        assert kinds("copyleft") == {"acme/golang-api"}
        assert kinds("other") == {"acme/rust-db"}
        assert kinds("none") == {"bare/unenriched"}
        assert kinds("permissive", "other") == {"acme/langchain-agent", "foo/vector-search",
                                                  "acme/rust-db"}
        dto = rq.list_repos(d, rq.RepoFilters(license_kinds=["copyleft"]), "stars", 1, 5)["items"][0]
        assert dto["license_kind"] == "copyleft"
    finally:
        d.close()


def test_min_forks_and_offset(db):
    big = rq.list_repos(db, rq.RepoFilters(min_forks=300), "stars", 1, 50)
    assert set(names(big)) == {"acme/golang-api", "acme/langchain-agent"}
    first = names(rq.list_repos(db, rq.RepoFilters(), "stars", 1, 2))
    second = names(rq.list_repos(db, rq.RepoFilters(), "stars", 1, 2, offset=2))
    assert len(first) == 2 and not set(first) & set(second)
    assert first + second == names(rq.list_repos(db, rq.RepoFilters(), "stars", 1, 4))


def test_grouped_counts(db):
    by_lang = rq.grouped_counts(db, rq.RepoFilters(), "language")
    langs = {g["value"]: g for g in by_lang["groups"]}
    assert by_lang["total_matching"] == 6 and langs["python"]["repos"] == 3
    assert langs["python"]["total_stars"] == 9000 + 1200 + 2500
    assert langs["python"]["median_stars"] == 2500
    assert langs["go"]["repos"] == 2  # "Go" and "GO" are one language
    kinds = {g["value"]: g["repos"] for g in rq.grouped_counts(db, rq.RepoFilters(), "license_kind")["groups"]}
    assert kinds == {"permissive": 6}
    topics = {g["value"] for g in rq.grouped_counts(db, rq.RepoFilters(), "topic")["groups"]}
    assert {"go", "langchain", "rust"} <= topics
    years = {g["value"] for g in rq.grouped_counts(db, rq.RepoFilters(), "created_year")["groups"]}
    assert {"2022", "2024"} <= years
    only_go = rq.grouped_counts(db, rq.RepoFilters(languages=["go"]), "language")
    assert only_go["total_matching"] == 2
    with pytest.raises(ValueError):
        rq.grouped_counts(db, rq.RepoFilters(), "stars")


def test_enrichment_filters_facets_detail(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb
    from ossdex_server.repo_query import RepoFilters, facets, list_repos, repo_detail

    conn = sqlite3.connect(db_path)
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS repo_lists (ghr_id INTEGER, list_id INTEGER, section TEXT,
                                               PRIMARY KEY (ghr_id, list_id));
        CREATE TABLE IF NOT EXISTS repo_papers (ghr_id INTEGER, arxiv_id TEXT, PRIMARY KEY (ghr_id, arxiv_id));
        CREATE TABLE IF NOT EXISTS papers (arxiv_id TEXT PRIMARY KEY, title TEXT, published TEXT, fetched_at TEXT);
        INSERT INTO repo_lists VALUES (2, 4, 'Agents');
        INSERT INTO repo_papers VALUES (3, '2301.00001');
        INSERT INTO papers VALUES ('2301.00001', 'A Paper', NULL, NULL);
    """)
    conn.commit()
    conn.close()
    db = ReadDb(db_path)
    got = list_repos(db, RepoFilters(in_lists=["ACME/rust-db"]))
    assert [r["full_name"] for r in got["items"]] == ["acme/langchain-agent"]
    got = list_repos(db, RepoFilters(mentions_paper=True))
    assert [r["full_name"] for r in got["items"]] == ["acme/rag-kit"]
    assert facets(db, RepoFilters())["lists"] == [{"value": "acme/rust-db", "count": 1}]
    assert repo_detail(db, "acme/langchain-agent")["lists"][0]["section"] == "Agents"
    assert repo_detail(db, "acme/rag-kit")["papers"][0]["title"] == "A Paper"
    db.close()


def test_old_database_without_enrichment_tables(db_path):
    import sqlite3

    from ossdex_server.db import ReadDb
    from ossdex_server.repo_query import RepoFilters, facets, repo_detail

    conn = sqlite3.connect(db_path)
    conn.executescript("DROP TABLE repo_lists; DROP TABLE repo_papers; DROP TABLE papers;")
    conn.close()
    db = ReadDb(db_path)
    assert not db.has_enrich
    assert facets(db, RepoFilters())["lists"] == []
    assert repo_detail(db, "acme/rag-kit")["papers"] == []
    db.close()


def test_trended_filter_respects_30_day_window_and_missing_table(db_path):
    conn = sqlite3.connect(db_path)
    conn.executescript("""
        INSERT INTO trending_repos(day, since, rank, full_name, ghr_id)
        VALUES
          ('2026-10-27', 'daily', 1, 'acme/langchain-agent', 2),
          ('2026-10-01', 'weekly', 1, 'acme/rust-db', 4),
          ('2026-08-01', 'monthly', 1, 'acme/golang-api', 1);
    """)
    conn.commit()
    conn.close()

    db = ReadDb(db_path)
    try:
        res = rq.list_repos(db, rq.RepoFilters(trended=True))
        assert set(names(res)) == {"acme/langchain-agent", "acme/rust-db"}
        assert res["total"] == 2
        # Combined with language filter
        rust = rq.list_repos(db, rq.RepoFilters(trended=True, languages=["rust"]))
        assert names(rust) == ["acme/rust-db"]
        # facets()["trended"] respects other filters while ignoring its own toggle
        assert rq.facets(db, rq.RepoFilters())["trended"] == 2
        assert rq.facets(db, rq.RepoFilters(languages=["rust"]))["trended"] == 1
        assert rq.facets(db, rq.RepoFilters(trended=True, languages=["rust"]))["trended"] == 1
    finally:
        db.close()

    # Old database without trending_repos returns empty, not an error
    conn = sqlite3.connect(db_path)
    conn.executescript("DROP TABLE trending_repos;")
    conn.close()
    old = ReadDb(db_path)
    try:
        empty = rq.list_repos(old, rq.RepoFilters(trended=True))
        assert empty["items"] == [] and empty["total"] == 0
        assert rq.facets(old, rq.RepoFilters())["trended"] == 0
    finally:
        old.close()


def test_facets_returns_all_lists_and_languages_and_facet_values_finds_long_tail(db_path):
    conn = sqlite3.connect(db_path)
    # Add 55 distinct lists and 55 distinct topics plus a rare topic outside the top 50
    for i in range(100, 155):
        conn.execute(
            "INSERT INTO repos (ghr_id, full_name, language, topics, stars, enrich_status) "
            "VALUES (?, ?, ?, ?, ?, 'ok')",
            (i, f"lists/awesome-item-{i}", f"Lang{i}", json.dumps([f"topic-{i}"]), 500 + i),
        )
        # Make each repo a list linking to repo 2 (and repo 1 for the first 10)
        conn.execute("INSERT INTO repo_lists (ghr_id, list_id, section) VALUES (2, ?, 'Main')", (i,))
    # Repo 1 gets two topics to test exact > prefix > substring ranking
    conn.execute(
        "UPDATE repos SET topics = ? WHERE ghr_id = 1",
        (json.dumps(["go", "api", "zig", "zigzag", "my-zig-tool"]),),
    )
    conn.commit()
    conn.close()

    db = ReadDb(db_path)
    try:
        f = rq.facets(db, rq.RepoFilters())
        assert len(f["lists"]) == 55
        assert len(f["languages"]) >= 55
        assert len(f["topics"]) == 50  # default menu capped at 50

        # Topic outside top 50 found via facet_values, ranked exact -> prefix -> substring
        vals = rq.facet_values(db, rq.RepoFilters(), "topics", "zig")
        assert [v["value"] for v in vals] == ["zig", "zigzag", "my-zig-tool"]
        # Respects other filters (only Go repo has zig topics)
        assert rq.facet_values(db, rq.RepoFilters(languages=["rust"]), "topics", "zig") == []
        # Lists search works across all lists
        list_vals = rq.facet_values(db, rq.RepoFilters(), "lists", "awesome-item-154")
        assert [v["value"] for v in list_vals] == ["lists/awesome-item-154"]
    finally:
        db.close()


def test_gain_sort_pagination_matches_single_page_order(db):
    for sort in ("gain_1d", "gain_7d", "gain_30d"):
        full = rq.list_repos(db, rq.RepoFilters(), sort=sort, page=1, page_size=50)
        expected = names(full)
        assert full["total"] == len(expected) == 6
        paged = []
        for p in range(1, full["total"] + 1):
            res = rq.list_repos(db, rq.RepoFilters(), sort=sort, page=p, page_size=1)
            assert res["total"] == full["total"]
            assert len(res["items"]) == 1
            paged.append(res["items"][0]["full_name"])
        assert paged == expected
        # Past-the-end page returns empty items with accurate total
        empty = rq.list_repos(db, rq.RepoFilters(), sort=sort, page=99, page_size=1)
        assert empty["items"] == [] and empty["total"] == full["total"]
    # Explicit NULLS LAST tie-break check: acme/rust-db (2500*) > acme/rag-kit (1200*) > bare/unenriched (800*)
    assert names(rq.list_repos(db, rq.RepoFilters(), sort="gain_7d"))[3:] == [
        "acme/rust-db", "acme/rag-kit", "bare/unenriched"
    ]


def test_gain_sort_with_filters_and_hidden_exclusion(db):
    # Filter with covering index (language) must still hide non-visible repos (e.g. old/archived-go)
    go = rq.list_repos(db, rq.RepoFilters(languages=["go"]), sort="gain_7d")
    assert names(go) == ["acme/golang-api", "bare/unenriched"]
    assert go["total"] == 2

    # min_gain with matching and differing gain_days
    same_win = rq.list_repos(db, rq.RepoFilters(min_gain=130, gain_days=7), sort="gain_7d")
    assert names(same_win) == ["acme/langchain-agent", "foo/vector-search"]
    assert same_win["total"] == 2

    diff_win = rq.list_repos(db, rq.RepoFilters(min_gain=130, gain_days=7), sort="gain_1d")
    assert names(diff_win) == ["acme/langchain-agent", "foo/vector-search"]
    assert diff_win["total"] == 2

    # Filter that matches nothing
    none = rq.list_repos(db, rq.RepoFilters(languages=["cobol"]), sort="gain_1d")
    assert none == {"items": [], "total": 0, "mode": "list"}


def test_gain_snapshot_uses_covering_indexes_and_invalidates_on_commit(db_path):
    db = ReadDb(db_path)
    try:
        anchor = db.latest_day()
        plan = " ".join(
            r[3] for r in db.query("EXPLAIN QUERY PLAN " + rq._gain_snapshot_sql(1), (anchor,))
        )
        assert "COVERING INDEX repos_stars" in plan
        assert "COVERING INDEX repos_status" in plan
        assert "SCAN r " not in plan

        # Populate gain cache
        before = names(rq.list_repos(db, rq.RepoFilters(), sort="gain_1d"))
        assert before[0] == "acme/langchain-agent"

        # Another connection commits higher stars for acme/golang-api (ghr_id=1): gain_1d becomes 5020 > 50
        with sqlite3.connect(db_path) as writer:
            writer.execute("UPDATE repos SET stars = 10000 WHERE ghr_id = 1")

        # Same ReadDb instance immediately sees the updated ranking via data_version()
        after = names(rq.list_repos(db, rq.RepoFilters(), sort="gain_1d"))
        assert after[0] == "acme/golang-api"
    finally:
        db.close()


def test_trending_backfill(db_path):
    conn = sqlite3.connect(db_path)
    base = conn.execute("SELECT * FROM repos WHERE ghr_id = 2").fetchone()
    cols = [r[1] for r in conn.execute("PRAGMA table_info(repos)")]
    day = conn.execute("SELECT MAX(day) FROM repo_stats").fetchone()[0]
    old = conn.execute("SELECT date(?, '-1 days')", (day,)).fetchone()[0]
    for i in range(40):
        row = dict(zip(cols, base))
        row.update(ghr_id=1000 + i, full_name=f"fill/repo{i}", stars=5000 + i)
        if "name" in row:
            row["name"] = f"repo{i}"
        conn.execute(f"INSERT INTO repos({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", list(row.values()))
        conn.execute("INSERT INTO repo_stats(ghr_id, day, stars) VALUES (?,?,?)", (1000 + i, old, 5000 + i - 1 - i))
        conn.execute("INSERT INTO repo_stats(ghr_id, day, stars) VALUES (?,?,?)", (1000 + i, day, 5000 + i))
    conn.execute(
        "INSERT INTO trending_repos(day, since, rank, full_name, ghr_id, stars_gained) VALUES "
        "('2026-10-27','daily',1,'FILL/repo39',NULL,5),('2026-10-27','daily',2,'x/unindexed',9999,3)"
    )
    conn.commit()
    conn.close()
    db = ReadDb(db_path)
    try:
        # Cold gain cache: GitHub rows only, flagged pending, nothing built inside the request.
        cold = rq.trending(db, "daily", 30, backfill=True)
        assert [i["source"] for i in cold["items"]] == ["ossdex", "ossdex"]
        assert cold["backfill_pending"] is True and cold["gain_day"] == day
        assert "backfill_pending" not in rq.trending(db, "daily", 30)

        rq.gain_snapshot(db, 1)
        res = rq.trending(db, "daily", 30, backfill=True)
        assert res["backfill_pending"] is False and res["gain_day"] == day
        items = res["items"]
        assert len(items) == 30
        assert [i["rank"] for i in items] == list(range(1, 31))
        assert [i["source"] for i in items[:2]] == ["ossdex", "ossdex"]
        assert all(i["source"] == "ossdex" and i["indexed"] for i in items[2:])
        names_l = [i["full_name"].lower() for i in items]
        assert len(set(names_l)) == 30  # no duplicates (fill/repo39 only once)
        gains = [i["stars_gained"] for i in items[2:]]
        assert all(g > 0 for g in gains) and gains == sorted(gains, reverse=True)
        # without the flag only snapshot rows come back
        plain = rq.trending(db, "daily", 30)["items"]
        assert [i["source"] for i in plain] == ["ossdex", "ossdex"]
        # limit smaller than github rows: no backfill
        assert [i["source"] for i in rq.trending(db, "daily", 1, backfill=True)["items"]] == ["ossdex"]
    finally:
        db.close()


def test_trending_backfill_skips_hidden_repos(db_path, monkeypatch):
    conn = sqlite3.connect(db_path)
    base = conn.execute("SELECT * FROM repos WHERE ghr_id = 2").fetchone()
    cols = [r[1] for r in conn.execute("PRAGMA table_info(repos)")]
    day = conn.execute("SELECT MAX(day) FROM repo_stats").fetchone()[0]
    old = conn.execute("SELECT date(?, '-1 days')", (day,)).fetchone()[0]
    for i in range(5):
        row = dict(zip(cols, base))
        row.update(ghr_id=2000 + i, full_name=f"hid/repo{i}", stars=90000 + i,
                   enrich_status="gone")
        if "name" in row:
            row["name"] = f"repo{i}"
        conn.execute(f"INSERT INTO repos({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                     list(row.values()))
        conn.execute("INSERT INTO repo_stats(ghr_id, day, stars) VALUES (?,?,?)",
                     (2000 + i, old, 1000))
        conn.execute("INSERT INTO repo_stats(ghr_id, day, stars) VALUES (?,?,?)",
                     (2000 + i, day, 90000 + i))
    conn.execute(
        "INSERT INTO trending_repos(day, since, rank, full_name, ghr_id, stars_gained) "
        "VALUES (?, 'daily', 1, 'x/unindexed', 9999, 3)", (day,))
    conn.commit()
    conn.close()
    db = ReadDb(db_path)
    try:
        # repo_facts can lag behind enrich_status, so hidden repos may still lead a snapshot
        real = rq.gain_snapshot(db, 1)
        hidden = (2000, 2001, 2002, 2003, 2004)
        stale = rq.GainSnapshot(
            ranked=hidden + real.ranked,
            gains={**{g: 99999 for g in hidden}, **real.gains},
        )
        monkeypatch.setattr(rq, "gain_snapshot", lambda *a, **k: stale)
        items = rq.trending(db, "daily", 5, backfill=True)["items"]
        assert not any(i["full_name"].startswith("hid/") for i in items)
        real_pos = [g for g, v in real.gains.items() if v > 0]
        assert len(items) == 1 + len(real_pos)  # every visible gainer made it in despite hidden leaders
        assert [i["rank"] for i in items] == list(range(1, len(items) + 1))
    finally:
        db.close()


def test_trending_backfill_timeout_without_github_rows(db, monkeypatch):
    from ossdex_server.db import QueryTimeout

    def boom(*a, **k):
        raise QueryTimeout("budget spent")

    monkeypatch.setattr(rq, "gain_snapshot", boom)
    res = rq.trending(db, "weekly", 30, backfill=True)
    assert res["items"] == [] and res["backfill_pending"] is False


def test_trending_no_snapshot_falls_back_to_gainers(db):
    res = rq.trending(db, "weekly", 30)
    assert res == {"day": None, "since": "weekly", "items": []}
    res = rq.trending(db, "weekly", 30, backfill=True)
    assert res["day"] is None
    assert res["items"] and all(i["source"] == "ossdex" for i in res["items"])
    assert [i["rank"] for i in res["items"]] == list(range(1, len(res["items"]) + 1))
    assert all(i["stars_gained"] == i["gain_7d"] > 0 for i in res["items"])


def test_trending_missing_gain_data_returns_github_only(db_path):
    conn = sqlite3.connect(db_path)
    conn.execute("DELETE FROM repo_stats")
    conn.execute(
        "INSERT INTO trending_repos(day, since, rank, full_name, ghr_id, stars_gained) "
        "VALUES ('2026-10-27','daily',1,'acme/langchain-agent',2,9)"
    )
    conn.commit()
    conn.close()
    db = ReadDb(db_path)
    try:
        res = rq.trending(db, "daily", 30, backfill=True)
        assert [i["source"] for i in res["items"]] == ["ossdex"]
        assert rq.trending(db, "monthly", 30, backfill=True)["items"] == []
    finally:
        db.close()


def _seed_discover_db(path):
    """Add enough visible and hidden repos across themes so all-shelves sampling is deterministic."""
    from ossdex_core.store import rebuild_facts

    c = sqlite3.connect(path)
    base = c.execute("SELECT * FROM repos WHERE ghr_id = 2").fetchone()
    cols = [r[1] for r in c.execute("PRAGMA table_info(repos)")]
    next_id = 3000

    def add(full_name, topics, stars=1500, pushed="2026-10-20", created="2024-01-01", status="ok", signals=None, funding="[]",
            language=None, license=None, gain=None, description=None):
        nonlocal next_id
        ghr_id = next_id
        row = dict(zip(cols, base))
        row.update(
            ghr_id=ghr_id,
            node_id=f"node{ghr_id}",
            full_name=full_name,
            url=f"https://github.com/{full_name}",
            topics=json.dumps(topics),
            stars=stars,
            enrich_status=status,
            pushed_at=pushed,
            created_at=created,
        )
        if language:
            row["language"] = language
        if description is not None:
            row["description"] = description
        if license:
            row["license"] = license
        c.execute(f"INSERT INTO repos({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", list(row.values()))
        if signals is not None or funding != "[]":
            c.execute(
                "INSERT INTO repo_money(ghr_id, funding, signals, readme_sha) VALUES (?, ?, ?, ?)",
                (ghr_id, funding, json.dumps(signals or []), f"sha{ghr_id}"),
            )
        if gain is not None:  # 7-day star gain measured back from the newest snapshot day
            c.executemany(
                "INSERT INTO repo_stats(ghr_id, day, stars, forks) VALUES (?, ?, ?, 0)",
                [(ghr_id, "2026-10-20", stars - gain), (ghr_id, "2026-10-27", stars)],
            )
        next_id += 1
        return ghr_id

    # open theme (only name after '/' starting with open)
    add("org/open-alpha", ["tools"])
    add("org/open-beta", ["tools"])
    add("open/not-matching", ["tools"])
    add("org/my-open-tool", ["tools"])
    add("org/open-hidden", ["tools"], status="filtered")
    # topic themes (OR-ed)
    add("org/alt-one", ["self-hosted"])
    add("org/alt-two", ["alternative", "self-hosted"])
    add("org/llm-one", ["ollama"])
    add("org/ship-one", ["deployment", "hosting"])  # two weak topics
    add("org/ship-two", ["paas"])
    add("org/auto-one", ["automation", "workflow"])
    add("org/auto-two", ["scraping", "bot"])
    add("org/prod-one", ["dotfiles"])
    add("org/prod-two", ["productivity", "notes"])
    add("org/cagent-one", ["claude-code"])
    add("org/cagent-two", ["gemini-cli"])
    add("org/cagent-hidden", ["claude-code"], status="filtered")
    add("org/llm-two", ["chatgpt"])
    add("org/agent-one", ["mcp"])
    add("org/agent-two", ["ai-agents"])
    # money theme (business-model signals, excluding sponsors-only and hidden repos)
    add("org/money-one", ["misc"], signals=["hosted_cloud", "pricing"])
    add("org/money-two", ["misc"], signals=["enterprise", "support_consulting"])
    add("org/money-hidden", ["misc"], status="filtered", signals=["hosted_cloud"])
    add("org/sponsors-only", ["misc"], signals=[], funding='[{"platform":"GITHUB","url":"https://github.com/sponsors/org"}]')
    # finance theme
    add("org/fin-one", ["trading"])
    add("org/fin-two", ["bitcoin"])
    add("org/ml-one", ["pytorch"])
    add("org/ml-two", ["nlp"])
    add("org/dev-one", ["cli"])
    add("org/dev-two", ["devops", "terminal"])
    add("org/sec-one", ["security"])
    add("org/sec-two", ["privacy", "security"])
    # profile themes
    add("org/start-one", ["saas"])
    add("org/start-two", ["boilerplate"])
    add("org/infra-one", ["kubernetes"])
    add("org/infra-two", ["redis"])
    add("org/ui-one", ["react"])
    add("org/ui-two", ["svelte"])
    add("org/learn-one", ["roadmap"])
    add("org/learn-two", ["course"])
    # quality gates: one weak topic, stale push, and no description keep a repo off topic shelves
    add("org/weak-one", ["template"])  # one weak starters topic: not enough
    add("org/weak-two", ["starter", "template"])  # two weak starters topics: enough
    add("org/stale-start", ["saas"], pushed="2025-01-01")
    add("org/nodesc-start", ["saas"], description="")
    add("org/nodesc-both", ["saas"], stars=2000, created="2026-06-01", description="")  # also a gem and new
    paper_id = add("org/paper-one", ["misc"])
    add("org/paper-hidden", ["misc"], status="filtered")
    c.execute("INSERT INTO repo_papers(ghr_id, arxiv_id) VALUES (?, '2401.00001')", (paper_id,))
    c.execute("INSERT INTO repo_papers(ghr_id, arxiv_id) VALUES (?, '2401.00001')", (next_id - 1,))
    list_id = add("org/awesome-list", ["awesome"])
    cur_id = add("org/curated-one", ["misc"])
    c.execute("INSERT INTO repo_lists(ghr_id, list_id) VALUES (?, ?)", (cur_id, list_id))
    # five Rust repos gaining stars under one non-language topic (a "niche"), plus a weak one
    for n, g in enumerate((300, 200, 100, 60, 40)):
        add(f"org/surge-{n}", ["surging", "rust"], stars=2000, language="Rust", gain=g,
            license="GPL-3.0" if n == 4 else None, pushed="2026-10-20" if n else "2026-06-01")
    add("org/tiny-rise", ["lonely"], stars=2000, gain=30)
    add("org/flat", ["surging"], stars=2000, gain=0)
    # hidden gem & new this year
    add("org/gem-one", ["misc"], stars=2000, pushed="2026-10-20", created="2022-01-01")
    add("org/new-one", ["misc"], stars=5000, pushed="2026-10-20", created="2026-06-01")
    c.commit()
    rebuild_facts(c)
    c.close()


def test_discover_themes_determinism_dedup_and_facts_parity(db_path):
    _seed_discover_db(db_path)
    hidden = {"gone/deleted", "old/archived-go", "acme/fork-py", "low/below-threshold", "org/open-hidden", "org/money-hidden"}

    db_facts = ReadDb(db_path)
    try:
        assert db_facts.has_facts
        open_ids = rq.theme_ids(db_facts, "open")
        open_names = {d["full_name"] for d in rq.dtos_for_ids(db_facts, list(open_ids))}
        assert open_names == {"org/open-alpha", "org/open-beta"}

        money_ids = rq.theme_ids(db_facts, "money")
        money_names = {d["full_name"] for d in rq.dtos_for_ids(db_facts, list(money_ids))}
        assert money_names == {"org/money-one", "org/money-two"}
        assert not (money_names & hidden)

        def names(key):
            return {d["full_name"] for d in rq.dtos_for_ids(db_facts, list(rq.theme_ids(db_facts, key)))}

        assert names("starters") == {"org/start-one", "org/start-two", "org/weak-two"}
        assert names("infra") == {"org/infra-one", "org/infra-two", "acme/rust-db"}
        assert names("frontend") == {"org/ui-one", "org/ui-two"}
        assert names("ship") == {"org/ship-one", "org/ship-two"}
        assert names("automate") == {"org/auto-one", "org/auto-two"}
        assert names("productivity") == {"org/prod-one", "org/prod-two"}
        assert names("coding_agents") == {"org/cagent-one", "org/cagent-two"}
        assert names("learning") == {"org/learn-one", "org/learn-two"}
        assert names("papers") == {"org/paper-one"}
        assert names("curated") == {"org/curated-one"}
        rising = names("rising")
        assert {"org/surge-0", "org/surge-4", "org/tiny-rise"} <= rising
        assert "org/flat" not in rising and not (rising & hidden)

        finance_ids = rq.theme_ids(db_facts, "finance")
        finance_names = {d["full_name"] for d in rq.dtos_for_ids(db_facts, list(finance_ids))}
        assert finance_names == {"org/fin-one", "org/fin-two"}

        a1 = rq.discover(db_facts, seed=42, per=2)
        a2 = rq.discover(db_facts, seed=42, per=2)
        assert a1 == a2
        assert [s["key"] for s in a1["themes"]] == [t.key for t in rq.DISCOVER_THEMES]

        # Different seeds produce different random picks
        r1 = [i["full_name"] for i in rq.discover(db_facts, seed=1, per=6, theme="random")["themes"][0]["items"]]
        r2 = [i["full_name"] for i in rq.discover(db_facts, seed=999, per=6, theme="random")["themes"][0]["items"]]
        assert r1 != r2

        # All-shelves response does not duplicate repos across shelves when enough candidates exist
        all_1 = rq.discover(db_facts, seed=7, per=1)
        picked_names = [i["full_name"] for s in all_1["themes"] for i in s["items"]]
        assert len(picked_names) == len(set(picked_names))
        assert not (set(picked_names) & hidden)

        # theme= returns one shelf and respects per
        one = rq.discover(db_facts, seed=7, per=2, theme="ml")
        assert len(one["themes"]) == 1 and one["themes"][0]["key"] == "ml"
        assert len(one["themes"][0]["items"]) == 2
        assert one["themes"][0]["items"][0]["sparkline"] is not None
        assert "lists_count" in one["themes"][0]["items"][0]

        # Verify theme_ids matches without repo_facts (has_facts=False fallback)
        c = sqlite3.connect(db_path)
        c.execute("DELETE FROM meta WHERE key = 'facts_ready'")
        c.commit()
        c.close()

        db_raw = ReadDb(db_path)
        try:
            assert not db_raw.has_facts
            for t in rq.DISCOVER_THEMES:
                assert rq.theme_ids(db_raw, t) == rq.theme_ids(db_facts, t)
        finally:
            db_raw.close()
    finally:
        db_facts.close()


def test_discover_relevance_and_quality_floor(db_path):
    _seed_discover_db(db_path)
    db = ReadDb(db_path)
    try:
        def names(key):
            return {d["full_name"] for d in rq.dtos_for_ids(db, list(rq.theme_ids(db, key)))}

        starters = names("starters")
        assert "org/weak-one" not in starters and "org/weak-two" in starters
        assert not {"org/stale-start", "org/nodesc-start", "org/nodesc-both"} & starters
        assert not {"org/stale-start", "org/nodesc-start", "org/nodesc-both"} & names("random")
        # rule shelves keep their own rules: no description floor
        assert "org/nodesc-both" in names("gems") and "org/nodesc-both" in names("new")
    finally:
        db.close()


def test_discover_weights_favor_popular_repos(db_path):
    if rq._pick_weight(1_000_000, 0) == rq._pick_weight(10, 0):
        pytest.skip("_pick_weight is still the uniform stub")
    from ossdex_core.store import rebuild_facts

    _seed_discover_db(db_path)
    c = sqlite3.connect(db_path)
    # one giant joins the three small starters repos (start-one, start-two, weak-two)
    c.execute("UPDATE repos SET topics = '[\"saas\"]', stars = 900000 WHERE full_name = 'org/gem-one'")
    c.commit()
    rebuild_facts(c)
    c.close()
    db = ReadDb(db_path)
    try:
        wins = sum(
            any(i["full_name"] == "org/gem-one" for i in
                rq.discover(db, seed=s, per=1, theme="starters")["themes"][0]["items"])
            for s in range(200)
        )
        assert wins > 200 / 4 * 1.5  # uniform odds are 1 in 4
    finally:
        db.close()


def test_discover_omits_empty_themes_handles_missing_stats_and_invalidates_cache(db_path):
    c = sqlite3.connect(db_path)
    c.execute("DELETE FROM repo_stats")
    c.commit()
    c.close()

    d = ReadDb(db_path)
    try:
        assert d.latest_day() is None
        res = rq.discover(d, seed=10, per=6)
        keys = [s["key"] for s in res["themes"]]
        assert "open" not in keys  # fixture has no */open* repos
        assert "security" not in keys
        assert "llm" in keys and "random" in keys
        for s in res["themes"]:
            assert s["total"] > 0 and len(s["items"]) <= 6
            for item in s["items"]:
                assert item["full_name"] not in {"gone/deleted", "old/archived-go", "acme/fork-py", "low/below-threshold"}

        # Unknown theme raises ValueError
        with pytest.raises(ValueError):
            rq.discover(d, seed=10, theme="nonexistent")

        # Cache invalidates when another connection commits
        before = rq.theme_ids(d, "open")
        assert before == ()
        with sqlite3.connect(db_path) as writer:
            writer.execute(
                "INSERT INTO repos (ghr_id, full_name, language, topics, license, stars, enrich_status) "
                "VALUES (4001, 'acme/open-new', 'Python', '[]', 'MIT', 1500, 'ok')"
            )
        after = rq.theme_ids(d, "open")
        assert after == (4001,)
    finally:
        d.close()


def test_discover_lenses_theme_filter_and_niches(db_path):
    _seed_discover_db(db_path)
    db = ReadDb(db_path)
    try:
        def shelf_names(res):
            return {s["key"]: {i["full_name"] for i in s["items"]} for s in res["themes"]}

        # themes_filter selects and orders shelves; unknown keys raise
        res = rq.discover(db, seed=3, per=24, themes_filter=["gems", "ml", "gems"])
        assert [s["key"] for s in res["themes"]] == ["gems", "ml"]
        with pytest.raises(ValueError):
            rq.discover(db, seed=3, themes_filter=["bogus"])

        # language lens: shelves hold only matching repos and totals shrink to match
        plain = rq.discover(db, seed=3, per=24, theme="rising")["themes"][0]
        rust = rq.discover(db, seed=3, per=24, theme="rising", languages=["Rust"])["themes"][0]
        assert {i["language"] for i in rust["items"]} == {"Rust"}
        assert rust["total"] == len(rust["items"]) < plain["total"]

        # active lens drops surge-0 (pushed in June), permissive lens drops the GPL repo
        act = shelf_names(rq.discover(db, seed=3, per=24, theme="rising", languages=["rust"], active_only=True))
        assert "org/surge-0" not in act["rising"] and "org/surge-1" in act["rising"]
        perm = shelf_names(rq.discover(db, seed=3, per=24, theme="rising", languages=["rust"], permissive_only=True))
        assert "org/surge-4" not in perm["rising"] and "org/surge-3" in perm["rising"]

        # a lens that matches nothing omits every shelf
        assert rq.discover(db, seed=3, languages=["cobol"])["themes"] == []

        # niches: language names and topics under 5 gaining repos are not niches
        niches = rq.discover_niches(db)["niches"]
        top = niches[0]
        assert top["topic"] == "surging" and top["repos"] == 5
        assert top["gain_7d"] == 700 and top["median_gain"] == 100 and top["top_repo"] == "org/surge-0"
        assert {"rust", "lonely"}.isdisjoint(n["topic"] for n in niches)
        assert [n["topic"] for n in rq.discover_niches(db, limit=1)["niches"]] == ["surging"]
        assert rq.discover_niches(db, permissive_only=True)["niches"] == []  # only 4 left
        assert rq.discover_niches(db, permissive_only=True, min_repos=4)["niches"][0]["repos"] == 4
        assert rq.discover_niches(db, languages=["cobol"])["niches"] == []

        # same answers without repo_facts (older databases)
        c = sqlite3.connect(db_path)
        c.execute("DELETE FROM meta WHERE key = 'facts_ready'")
        c.commit()
        c.close()
        raw = ReadDb(db_path)
        try:
            assert not raw.has_facts
            assert rq.discover_niches(raw)["niches"] == niches
            assert rq.theme_ids(raw, "rising") == rq.theme_ids(db, "rising")
        finally:
            raw.close()
    finally:
        db.close()


def test_discover_new_themes_survive_missing_enrich_and_history(db_path):
    c = sqlite3.connect(db_path)
    for t in ("repo_lists", "repo_papers", "papers"):
        c.execute(f"DROP TABLE {t}")
    c.execute("DELETE FROM repo_stats")
    c.commit()
    c.close()
    db = ReadDb(db_path)
    try:
        assert not db.has_enrich
        for key in ("papers", "curated", "rising"):
            assert rq.theme_ids(db, key) == ()
        assert rq.discover_niches(db) == {"niches": []}
        assert rq.discover(db, seed=1)["themes"]
    finally:
        db.close()


# ---- explore pages ----
@pytest.fixture(params=[False, True], ids=["raw", "facts"])
def xdb(request, db_path):
    from ossdex_core.store import rebuild_facts

    c = sqlite3.connect(db_path)
    if request.param:
        rebuild_facts(c)
        c.commit()
    c.close()
    d = ReadDb(db_path)
    assert d.has_facts is request.param
    yield d
    d.close()


def test_explore_topics_shape_visibility_and_sorts(xdb):
    res = rq.explore_topics(xdb)
    by = {i["topic"]: i for i in res["items"]}
    assert res["total_topics"] == len(res["items"]) == len(by)
    assert "related_topics" not in res and "language_breakdown" not in res
    assert set(by["llm"]) == {"topic", "repos", "total_stars", "gain_7d", "active_pct",
                              "top_language", "top_repos"}
    # hidden repos (gone/filtered/below) contribute nothing: only golang-api has the "go" topic
    assert by["go"]["repos"] == 1 and by["go"]["total_stars"] == 5000
    assert "python" not in by  # only the hidden fork carries it
    assert by["llm"]["gain_7d"] == 300 and by["llm"]["top_language"] == "Python"
    assert by["llm"]["top_repos"] == [{"full_name": "acme/langchain-agent", "stars": 9000, "gain_7d": 300}]
    assert res["items"][0]["topic"] == "llm" or res["items"][0]["gain_7d"] == 300  # fastest first
    assert [i["gain_7d"] for i in res["items"]] == sorted((i["gain_7d"] for i in res["items"]), reverse=True)
    assert rq.explore_topics(xdb, sort="repos")["items"][0]["repos"] == 1
    assert rq.explore_topics(xdb, sort="stars")["items"][0]["total_stars"] == 9000
    assert [i["topic"] for i in rq.explore_topics(xdb, q="LANG")["items"]] == ["langchain"]
    assert rq.explore_topics(xdb, q="LANG")["total_topics"] == 1
    assert len(rq.explore_topics(xdb, limit=2)["items"]) == 2


def test_explore_topics_focus(xdb):
    res = rq.explore_topics(xdb, focus="AI", limit=1, q="zzz")
    assert res["items"][0]["topic"] == "ai"  # the focus card is always present
    assert res["related_topics"] == [{"topic": "langchain", "count": 1}, {"topic": "llm", "count": 1}]
    assert res["language_breakdown"] == [{"language": "Python", "count": 1}]
    none = rq.explore_topics(xdb, focus="nope")
    assert none["related_topics"] == [] and none["language_breakdown"] == []


def test_explore_languages(xdb):
    res = rq.explore_languages(xdb)
    assert (res["total_languages"], res["total_repos"]) == (3, 6)
    assert res["total_gain_7d"] == 300 + 120 + 150
    by = {i["language"]: i for i in res["items"]}
    assert set(by) == {"Python", "Go", "Rust"}  # one display spelling per language
    assert res["items"][0]["language"] == "Python"  # most repos first
    py = by["Python"]
    assert py["repos"] == 3 and py["total_stars"] == 12700 and py["gain_7d"] == 450
    assert py["permissive_pct"] == 100 and py["active_pct"] == 100
    assert py["top_repos"][0] == {"full_name": "acme/langchain-agent", "stars": 9000, "gain_7d": 300}
    assert "python" not in py["top_topics"] and "langchain" in py["top_topics"]
    assert rq.explore_languages(xdb, sort="gain_7d")["items"][0]["language"] == "Python"
    assert rq.explore_languages(xdb, sort="stars")["items"][-1]["language"] == "Rust"
    assert [i["language"] for i in rq.explore_languages(xdb, q="RU")["items"]] == ["Rust"]
    hub = rq.explore_languages(xdb, focus="rust")
    assert [i["language"] for i in hub["items"]] == ["Rust"] and hub["total_languages"] == 3
    assert rq.explore_languages(xdb, focus="cobol")["items"] == []


def test_explore_lists_and_detail(db_path):
    from ossdex_core.store import rebuild_facts

    c = sqlite3.connect(db_path)
    c.executescript("""
        INSERT INTO repo_lists VALUES (2, 4, 'Agents');
        INSERT INTO repo_lists VALUES (3, 4, 'Agents');
        INSERT INTO repo_lists VALUES (9, 4, 'Search');
        INSERT INTO repo_lists VALUES (8, 4, 'Hidden');
        INSERT INTO repo_lists VALUES (1, 4, NULL);
        INSERT INTO repo_lists VALUES (2, 7, 'Gone list');
        INSERT INTO repo_lists VALUES (2, 1, 'Not a list');
    """)
    c.commit()
    results = []
    for facts in (False, True):
        if facts:
            rebuild_facts(c)
            c.commit()
        db = ReadDb(db_path)
        assert db.has_facts is facts
        res = rq.explore_lists(db)
        detail = rq.explore_list_detail(db, "ACME/rust-db")
        results.append((res, detail))
        db.close()
    c.close()
    assert results[0] == results[1]  # facts and raw agree
    res, detail = results[0]
    # list 7 is hidden (gone); acme/golang-api (1) has members only because of the 'Not a list' row
    assert [i["full_name"] for i in res["items"]] == ["acme/rust-db", "acme/golang-api"]
    assert res["total_lists"] == 2
    card = res["items"][0]
    assert card["curated_repos"] == 4  # the hidden member (8) is not counted
    assert card["list_stars"] == 3000 and card["sections_count"] == 2
    assert card["top_sections"] == [{"name": "Agents", "count": 2}, {"name": "Search", "count": 1}]
    assert card["gain_7d"] == 300 + 150 + 120 and card["description"].startswith("Embedded")
    assert card["sample_repos"][0]["full_name"] == "acme/langchain-agent"
    assert detail["sections"] == card["top_sections"] and detail["full_name"] == "acme/rust-db"
    got = {r["full_name"]: r["list_section"] for r in detail["repos"]}
    assert got == {"acme/langchain-agent": "Agents", "acme/rag-kit": "Agents",
                   "foo/vector-search": "Search", "acme/golang-api": None}
    assert [r["stars"] for r in detail["repos"]] == sorted((r["stars"] for r in detail["repos"]),
                                                           reverse=True)
    assert "sparkline" in detail["repos"][0]
    assert rq.explore_lists(ReadDb(db_path), q="embedded")["total_lists"] == 1
    assert rq.explore_lists(ReadDb(db_path), q="nothing-here")["items"] == []
    assert rq.explore_lists(ReadDb(db_path), sort="stars")["items"][0]["full_name"] == "acme/golang-api"
    assert rq.explore_list_detail(ReadDb(db_path), "acme/rag-kit") is None
    assert rq.explore_list_detail(ReadDb(db_path), "gone/deleted") is None


def test_explore_without_enrichment_tables(db_path):
    c = sqlite3.connect(db_path)
    c.executescript("DROP TABLE repo_lists; DROP TABLE repo_papers; DROP TABLE papers;")
    c.close()
    db = ReadDb(db_path)
    assert not db.has_enrich
    assert rq.explore_lists(db) == {"total_lists": 0, "items": []}
    assert rq.explore_list_detail(db, "acme/rust-db") is None
    assert rq.explore_topics(db)["total_topics"] > 0 and rq.explore_languages(db)["total_languages"] == 3
    db.close()


def test_explore_topic_cards_are_built_on_demand_and_match_the_roll_up(xdb):
    d = rq._explore_data(xdb)
    for light in d["topic_cards"]:
        ids = d["by_topic"][light["topic"]]
        full = rq._topic_card(d, light["topic"])
        roll = d["rollup"](ids)
        assert (light["repos"], light["total_stars"], light["gain_7d"]) == (
            roll["repos"], roll["total_stars"], roll["gain_7d"])
        assert full == {"topic": light["topic"], "repos": roll["repos"],
                        "total_stars": roll["total_stars"], "gain_7d": roll["gain_7d"],
                        "active_pct": roll["active_pct"], "top_language": d["dominant"](ids),
                        "top_repos": d["top_repos"](ids, 3)}


def test_explore_topics_presorted_matches_fresh_sort(xdb):
    d = rq._explore_data(xdb)
    for sort, key in rq._TOPIC_SORTS.items():
        want = [c["topic"] for c in sorted(d["topic_cards"], key=key)]
        assert [c["topic"] for c in rq.explore_topics(xdb, sort=sort, limit=500)["items"]] == want
    assert rq.explore_topics(xdb, sort="bogus", limit=500) == rq.explore_topics(
        xdb, sort="gain_7d", limit=500)


def test_concurrent_cold_explore_builds_once(xdb, monkeypatch):
    import threading
    import time

    real, calls = rq._build_explore, []

    def slow(db):
        calls.append(1)
        time.sleep(0.2)
        return real(db)

    monkeypatch.setattr(rq, "_build_explore", slow)
    xdb._memo = (None, {})
    threads = [threading.Thread(target=rq._explore_data, args=(xdb,)) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(calls) == 1


def test_unfiltered_facets_are_computed_once_per_version(xdb):
    if not xdb.has_facts:
        pytest.skip("needs the repo_facts tables")
    seen = []
    real = xdb.query

    def counting(sql, params=()):
        seen.append(" ".join(sql.split()))
        return real(sql, params)

    xdb.query = counting
    rq.facets(xdb, rq.RepoFilters(languages=["python"]))  # fills the cache for every other facet
    seen.clear()
    rq.facets(xdb, rq.RepoFilters(languages=["python"], topics=["x"]))
    assert not any(q.startswith(("SELECT topic AS v", "SELECT signal AS v")) for q in seen)
    seen.clear()
    rq.facets(xdb, rq.RepoFilters(min_stars=1))  # languages and licenses are filtered now
    assert any("GROUP BY r.language" in q for q in seen)


@pytest.mark.parametrize("days,gain", [(1, 40), (7, 130), (30, 500)])
def test_facets_min_gain_uses_snapshot_and_matches_the_sql_path(db, monkeypatch, days, gain):
    f = rq.RepoFilters(min_gain=gain, gain_days=days)
    fast = rq.facets(db, f)
    monkeypatch.setattr(rq, "gain_snapshot", lambda *a, **k: None)  # force the per-row SQL
    assert fast == rq.facets(db, f)
    assert fast["languages"] or days == 30  # the window really matched something


def test_build_wait_is_limited_by_the_remaining_request_budget(db):
    import time
    db.query_timeout = 30  # the old code would have waited this long
    lock = rq.threading.Lock()
    lock.acquire()
    start = time.monotonic()
    with pytest.raises(rq.QueryTimeout), db.budget(0.2), rq._one_build(lock, db):
        pass
    assert time.monotonic() - start < 2


def test_repo_detail_parent_and_tracked_forks(db_path):
    with sqlite3.connect(db_path) as c:
        # Visible child fork of repo 1 (acme/golang-api)
        c.execute(
            "UPDATE repos SET is_fork = 1, parent_ghr_id = 1, parent_full_name = 'old/name' "
            "WHERE ghr_id = 2"
        )
        # Second visible child fork of repo 1 with fewer stars
        c.execute(
            "UPDATE repos SET is_fork = 1, parent_ghr_id = 1, parent_full_name = 'acme/golang-api' "
            "WHERE ghr_id = 3"
        )
        # Hidden child fork of repo 1 must not appear in tracked_forks
        c.execute(
            "UPDATE repos SET is_fork = 1, parent_ghr_id = 1, parent_full_name = 'acme/golang-api' "
            "WHERE ghr_id = 8"
        )
        # Fork whose parent is hidden/absent in DB falls back to GitHub link
        c.execute(
            "UPDATE repos SET is_fork = 1, parent_ghr_id = 7, parent_full_name = 'gone/deleted' "
            "WHERE ghr_id = 4"
        )
        # Self-referencing parent is ignored
        c.execute(
            "UPDATE repos SET is_fork = 1, parent_ghr_id = 9, parent_full_name = 'foo/vector-search' "
            "WHERE ghr_id = 9"
        )

    d = ReadDb(db_path)
    try:
        parent = rq.repo_detail(d, "acme/golang-api")
        assert parent["parent"] is None
        assert parent["tracked_forks_total"] == 2
        assert [f["full_name"] for f in parent["tracked_forks"]] == [
            "acme/langchain-agent", "acme/rag-kit"
        ]

        child = rq.repo_detail(d, "acme/langchain-agent")
        assert child["is_fork"] is True
        assert child["parent"]["indexed"] is True
        assert child["parent"]["full_name"] == "acme/golang-api"
        assert child["parent"]["stars"] == 5000

        orphan = rq.repo_detail(d, "acme/rust-db")
        assert orphan["parent"] == {
            "full_name": "gone/deleted",
            "url": "https://github.com/gone/deleted",
            "stars": None,
            "indexed": False,
        }

        self_ref = rq.repo_detail(d, "foo/vector-search")
        assert self_ref["parent"] is None
        assert self_ref["tracked_forks"] == []
    finally:
        d.close()


def test_repo_detail_caps_tracked_forks_at_limit(db_path):
    with sqlite3.connect(db_path) as c:
        for i in range(100, 152):
            c.execute(
                "INSERT INTO repos(ghr_id, full_name, url, stars, forks, is_fork, "
                "parent_ghr_id, parent_full_name, enrich_status) "
                "VALUES (?, ?, ?, ?, 10, 1, 1, 'acme/golang-api', 'ok')",
                (i, f"forks/f-{i}", f"https://github.com/forks/f-{i}", 1000 + i),
            )
    d = ReadDb(db_path)
    try:
        parent = rq.repo_detail(d, "acme/golang-api")
        assert parent["tracked_forks_total"] == 52
        assert len(parent["tracked_forks"]) == 50
        assert parent["tracked_forks"][0]["full_name"] == "forks/f-151"
        assert parent["tracked_forks"][-1]["full_name"] == "forks/f-102"
    finally:
        d.close()


def test_repo_detail_handles_unmigrated_db_without_parent_columns(tmp_path):
    import sqlite3

    from ossdex_core.store import SCHEMA

    p = tmp_path / "legacy.db"
    old_schema = SCHEMA.replace("  parent_ghr_id INTEGER, parent_full_name TEXT,\n", "").replace(
        "CREATE INDEX IF NOT EXISTS repos_parent ON repos(parent_ghr_id, stars DESC, ghr_id, enrich_status);\n", ""
    )
    with sqlite3.connect(p) as c:
        c.executescript(old_schema)
        c.execute("PRAGMA user_version = 1")
        c.execute(
            "INSERT INTO repos(ghr_id, full_name, url, stars, forks, is_fork, enrich_status) "
            "VALUES (1, 'a/b', 'https://github.com/a/b', 1000, 10, 1, 'ok')"
        )
    d = ReadDb(p)
    try:
        detail = rq.repo_detail(d, "a/b")
        assert detail["is_fork"] is True
        assert detail["parent"] is None
        assert detail["tracked_forks"] == []
        assert detail["tracked_forks_total"] == 0
    finally:
        d.close()
