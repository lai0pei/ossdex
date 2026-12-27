"""Equality, CJK trigram, frequent-term, and cache-warmup tests for query speed optimizations."""

from __future__ import annotations

import datetime as dt
import sqlite3
import time
from pathlib import Path

from fastapi.testclient import TestClient
from ossdex_core.chunks import index_chunks
from ossdex_core.config import Settings
from ossdex_core.store import connect, finish, rebuild_facts
from ossdex_server import repo_query as rq
from ossdex_server import search as sr
from ossdex_server.api import WARM_SEARCH_TERMS, create_app
from ossdex_server.cache import ResponseCache
from ossdex_server.db import ReadDb
from ossdex_server.tools import Toolbox

from testsupport.helpers import build_fixture_db


def _build_rich_db(path: Path) -> Path:
    build_fixture_db(path)
    conn = connect(path)
    # Add awesome list, paper, money signals, funding, and trending rows
    conn.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, stars, forks, "
        "enrich_status, pushed_at, created_at) VALUES "
        "(900, 'vinta/awesome-python', 'https://github.com/vinta/awesome-python', 'Python', "
        "'A curated list', '[\"awesome-list\"]', 'CC0-1.0', 200000, 20000, 'filtered', '2026-10-20', '2014-01-01')"
    )
    conn.execute("INSERT INTO repo_lists(ghr_id, list_id, section) VALUES (2, 900, 'AI'), (3, 900, 'AI'), (5, 900, 'Old')")
    conn.execute("INSERT INTO papers(arxiv_id, title) VALUES ('2401.00001', 'RAG Paper')")
    conn.execute("INSERT INTO repo_papers(ghr_id, arxiv_id) VALUES (3, '2401.00001'), (5, '2401.00001')")
    conn.execute(
        "INSERT INTO repo_money(ghr_id, funding, signals) VALUES "
        "(1, '[{\"platform\":\"GITHUB\",\"url\":\"https://github.com/sponsors/acme\"}]', '[\"enterprise\",\"hosted_cloud\"]'), "
        "(2, '[]', '[\"pricing\",\"enterprise\"]'), "
        "(5, '[{\"platform\":\"GITHUB\",\"url\":\"https://github.com/sponsors/old\"}]', '[\"enterprise\"]')"
    )
    conn.commit()
    index_chunks(conn)
    # dated today: finish() prunes trending rows older than the real-clock retention window
    conn.execute(
        "INSERT INTO trending_repos(day, since, rank, full_name, ghr_id, stars) VALUES "
        "(date('now'), 'daily', 1, 'acme/langchain-agent', 2, 9000)"
    )
    conn.commit()
    conn.close()
    return path


def _drop_facts(path: Path) -> None:
    conn = sqlite3.connect(path)
    conn.executescript("""
        DROP TABLE IF EXISTS repo_facts;
        DROP TABLE IF EXISTS repo_topics;
        DROP TABLE IF EXISTS repo_signals;
        DELETE FROM meta WHERE key = 'facts_ready';
    """)
    conn.commit()
    conn.close()


def test_facts_tables_match_legacy_queries_identically(tmp_path):
    p_facts = _build_rich_db(tmp_path / "with_facts.db")
    conn = connect(p_facts)
    finish(conn)
    conn.close()

    p_legacy = _build_rich_db(tmp_path / "without_facts.db")
    _drop_facts(p_legacy)

    db_f = ReadDb(p_facts)
    db_l = ReadDb(p_legacy)
    try:
        assert db_f.has_facts is True
        assert db_l.has_facts is False

        tb_f = Toolbox(db_f, Settings(db_path=p_facts))
        tb_l = Toolbox(db_l, Settings(db_path=p_legacy))
        assert tb_f.stats() == tb_l.stats()

        filter_cases = [
            rq.RepoFilters(),
            rq.RepoFilters(languages=["python"]),
            rq.RepoFilters(topics=["go"]),
            rq.RepoFilters(topics=["ai", "llm"]),
            rq.RepoFilters(licenses=["Apache-2.0"]),
            rq.RepoFilters(license_kinds=["permissive"]),
            rq.RepoFilters(min_stars=2000, max_stars=6000),
            rq.RepoFilters(min_forks=100, max_forks=500),
            rq.RepoFilters(pushed_after=dt.date(2026, 10, 1)),
            rq.RepoFilters(pushed_before=dt.date(2026, 10, 15)),
            rq.RepoFilters(created_after=dt.date(2024, 1, 1)),
            rq.RepoFilters(with_readme=True),
            rq.RepoFilters(licensed_only=True),
            rq.RepoFilters(min_gain=20, gain_days=1),
            rq.RepoFilters(min_gain=100, gain_days=7),
            rq.RepoFilters(names=["acme/golang-api", "acme/rag-kit"]),
            rq.RepoFilters(in_lists=["vinta/awesome-python"]),
            rq.RepoFilters(owner="Acme"),
            rq.RepoFilters(mentions_paper=True),
            rq.RepoFilters(trended=True),
            rq.RepoFilters(money=["enterprise"]),
            rq.RepoFilters(money=["sponsors"]),
            rq.RepoFilters(money=["hosted_cloud", "pricing"]),
            rq.RepoFilters(languages=["python"], license_kinds=["permissive"], in_lists=["vinta/awesome-python"]),
        ]

        for flt in filter_cases:
            assert rq.matching_ids(db_f, flt) == rq.matching_ids(db_l, flt), flt
            assert rq.facets(db_f, flt) == rq.facets(db_l, flt), flt
            for sort in ("stars", "forks", "pushed", "created", "oldest", "gain_1d", "gain_7d", "gain_30d"):
                assert rq.list_repos(db_f, flt, sort=sort) == rq.list_repos(db_l, flt, sort=sort), (flt, sort)

        for kind, q in [("topics", "l"), ("topics", "go"), ("lists", "python")]:
            assert rq.facet_values(db_f, rq.RepoFilters(), kind, q) == rq.facet_values(db_l, rq.RepoFilters(), kind, q)
            flt = rq.RepoFilters(languages=["python"])
            assert rq.facet_values(db_f, flt, kind, q) == rq.facet_values(db_l, flt, kind, q)

        for group in rq.GROUPS:
            assert rq.grouped_counts(db_f, rq.RepoFilters(), group) == rq.grouped_counts(db_l, rq.RepoFilters(), group)

        for q in ["langchain", "agent", "rust", "go"]:
            assert sr.search(db_f, q) == sr.search(db_l, q)
            assert sr.search(db_f, q, rq.RepoFilters(languages=["python"])) == sr.search(
                db_l, q, rq.RepoFilters(languages=["python"])
            )
            assert sr.search_page(db_f, q, readme=True) == sr.search_page(db_l, q, readme=True)
            assert sr.search_page(db_f, q, readme=True, sort="stars") == sr.search_page(
                db_l, q, readme=True, sort="stars"
            )
    finally:
        db_f.close()
        db_l.close()


def test_cjk_trigram_index_matches_full_scan_for_1_to_4_char_queries(tmp_path):
    def _seed(path: Path) -> Path:
        build_fixture_db(path)
        conn = connect(path)
        conn.executemany(
            "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
            "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
            "(?, ?, ?, ?, ?, ?, 'MIT', ?, 10, 'ok', '2026-10-25', '2025-01-01', ?)",
            [
                (801, "cn/llm-book", "https://github.com/cn/llm-book", "Python",
                 "《动手学大模型》开源教程", '["llm"]', 9000, "# 简介\n本书介绍大语言模型与深度学习实践。"),
                (802, "cn/seg-engine", "https://github.com/cn/seg-engine", "Rust",
                 "高速中文分词系统", '["nlp"]', 3000, "# 特性\n支持高速中文分词与词性标注。"),
                (803, "cn/readme-llm", "https://github.com/cn/readme-llm", "Python",
                 "Fast runtime", '["llm"]', 5000, "# 说明\n全面支持本地大模型推理与分布式数据库存储。"),
                (804, "jp/nlp-kit", "https://github.com/jp/nlp-kit", "Python",
                 "日本語処理", '["japanese"]', 4000, "# 概要\n高速な日本語形態素解析を提供します。"),
                (805, "kr/search-kr", "https://github.com/kr/search-kr", "Go",
                 "검색 엔진", '["korean"]', 3500, "# 소개\n한국어와 영어를 함께 지원하는 검색 엔진입니다."),
                (806, "th/thai-nlp", "https://github.com/th/thai-nlp", "Python",
                 "ระบบภาษาไทย", '["thai"]', 2500, "# ภาพรวม\nเครื่องมือตัดคำภาษาไทยที่รวดเร็ว"),
            ],
        )
        conn.commit()
        index_chunks(conn)
        rebuild_facts(conn)
        conn.close()
        return path

    p_idx = _seed(tmp_path / "with_cjk.db")
    p_raw = _seed(tmp_path / "without_cjk.db")
    conn = sqlite3.connect(p_raw)
    conn.executescript("""
        DROP TRIGGER IF EXISTS chunks_cjk_ad;
        DROP TRIGGER IF EXISTS chunks_cjk_au;
        DROP TABLE IF EXISTS chunks_cjk_fts;
        DROP TABLE IF EXISTS chunks_cjk;
        DELETE FROM meta WHERE key IN ('cjk_fts_ready', 'cjk_fts_max_id');
    """)
    conn.commit()
    conn.close()

    db_idx = ReadDb(p_idx)
    db_raw = ReadDb(p_raw)
    try:
        assert db_idx.has_cjk_fts is True
        assert db_raw.has_cjk_fts is False

        queries = [
            "大",           # 1 char Chinese
            "分词",         # 2 char Chinese
            "大模型",       # 3 char Chinese
            "大语言模型",   # 5 char Chinese
            "数据库",       # 3 char Chinese (README only)
            "日本",         # 2 char Japanese
            "形態素",       # 3 char Japanese
            "검색",         # 2 char Korean
            "한국어",       # 3 char Korean
            "ภาษาไทย",      # Thai
        ]
        for q in queries:
            assert sr.search_page(db_idx, q, readme=True) == sr.search_page(db_raw, q, readme=True), q
            assert sr.search_page(db_idx, "", within=[q]) == sr.search_page(db_raw, "", within=[q]), q
            assert sr.search(db_idx, q) == sr.search(db_raw, q), q
    finally:
        db_idx.close()
        db_raw.close()


def test_frequent_term_handling_in_readme_match(db, monkeypatch):
    # In the fixture DB there are 11 chunks; 'langchain' matches 3 chunks (>25%) while 'goroutines' matches 1.
    monkeypatch.setattr(sr, "FREQUENT_MIN_CHUNKS", 1)
    monkeypatch.setattr(sr, "FREQUENT_RATIO", 0.25)

    allowed = rq.matching_ids(db, rq.RepoFilters())

    # Multi-word query: overly frequent 'langchain' is dropped in favor of selective 'goroutines'
    ids, best = sr._readme_match(db, ["langchain", "goroutines"], allowed, rank=True)
    assert ids == [1]
    assert 1 in best

    # Single overly frequent word: still matches repos, ordered by stars descending without BM25
    ids_freq, best_freq = sr._readme_match(db, ["langchain"], allowed, rank=True)
    assert set(ids_freq) == {2, 3}
    assert ids_freq == [2, 3]  # repo 2 (9000 stars) before repo 3 (1200 stars)
    assert best_freq == {}


def test_cache_warmup_populates_first_visit_endpoints_and_retriggers_on_commit(tmp_path):
    path = _build_rich_db(tmp_path / "warm.db")
    conn = connect(path)
    finish(conn)
    conn.close()

    settings = Settings(db_path=path)
    app = create_app(settings)
    # Deterministic synchronous warmup check
    app.state.warm_cache()
    assert app.state.toolbox.db.get_gain_cache(app.state.toolbox.db.data_version(), 1) is not None
    assert app.state.toolbox.db.get_gain_cache(app.state.toolbox.db.data_version(), 7) is not None
    assert app.state.toolbox.db.get_gain_cache(app.state.toolbox.db.data_version(), 30) is not None

    with TestClient(app) as client:
        for url in ("/api/status", "/api/facets", "/api/repos?page=1&page_size=100", "/api/repos"):
            r = client.get(url)
            assert r.status_code == 200
            assert r.headers.get("x-cache") == "hit", url
        for term in WARM_SEARCH_TERMS:
            for qs in (f"q={term}&page=1&page_size=100", f"q={term}&readme=true&page=1&page_size=100"):
                url = f"/api/repos?{qs}"
                hit = client.get(url)
                assert hit.status_code == 200
                assert hit.headers.get("x-cache") == "hit", url
        # Warmed payload matches an uncached handler response
        app.state.cache._data.clear()
        app.state.cache._bytes = 0
        miss = client.get("/api/repos?q=agent&readme=true&page=1&page_size=100")
        assert miss.status_code == 200 and miss.headers.get("x-cache") == "miss"
        hit_again = client.get("/api/repos?q=agent&readme=true&page=1&page_size=100")
        assert hit_again.status_code == 200 and hit_again.headers.get("x-cache") == "hit"
        assert miss.json() == hit_again.json()
        # Re-warm and confirm payload equals the uncached response
        app.state.warm_cache()
        rewarmed = client.get("/api/repos?q=agent&readme=true&page=1&page_size=100")
        assert rewarmed.headers.get("x-cache") == "hit"
        assert rewarmed.json() == miss.json()

    # Verify ResponseCache.on_change fires when DB version changes
    clock = [0.0]
    changes: list[int] = []
    db = ReadDb(path)
    try:
        cache = ResponseCache(db, recheck=1.0, clock=lambda: clock[0], on_change=changes.append)
        cache.snapshot()
        assert changes == []  # initial load is not a change

        w = connect(path)
        w.execute("UPDATE meta SET value = '2026-10-28T00:00:00Z' WHERE key = 'last_sync'")
        w.commit()
        w.close()

        clock[0] = 2.0
        cache.snapshot()
        assert len(changes) == 1
    finally:
        db.close()


def test_data_version_waits_for_the_database_to_settle(tmp_path):
    path = _build_rich_db(tmp_path / "settle.db")
    for settle, moves in ((3600, False), (0, True)):
        db = ReadDb(path, settle_seconds=settle)
        v0 = db.data_version()
        conn = connect(path)
        conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('t', ?)", (str(settle),))
        conn.commit()
        conn.close()
        assert (db.data_version() != v0) is moves
        db.close()


def test_failed_warmup_is_retried(tmp_path, monkeypatch):
    from ossdex_server import api

    path = _build_rich_db(tmp_path / "retry.db")
    conn = connect(path)
    finish(conn)
    conn.close()
    monkeypatch.setattr(api, "WARM_RETRY", 0)
    real, calls = rq.explore_topics, []

    def flaky(*a, **k):
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("boom")
        return real(*a, **k)

    monkeypatch.setattr(rq, "explore_topics", flaky)
    app = create_app(Settings(db_path=path))
    app.state.warm_cache()  # fails once and schedules a retry
    for _ in range(100):
        if len(calls) > 1:
            break
        time.sleep(0.05)
    assert len(calls) > 1


def test_perf_query_plans_and_explore_skips_repos_scan(tmp_path, monkeypatch):
    path = _build_rich_db(tmp_path / "plans.db")
    conn = connect(path)
    finish(conn)
    conn.close()

    db = ReadDb(path)
    try:
        assert db.has_facts_lang_raw is True

        # _build_explore should derive language spellings from repo_facts.language_raw without
        # scanning the wide `repos` table for languages.
        sqls: list[str] = []
        real_query = db.query
        monkeypatch.setattr(
            db, "query", lambda sql, params=(): (sqls.append(sql), real_query(sql, params))[1]
        )
        res = rq.explore_languages(db)
        assert res["total_languages"] == 3
        assert not any("SELECT language, COUNT(*) FROM repos" in s for s in sqls)
        monkeypatch.undo()

        # Secondary sort indexes on repo_facts must be covering and need no temp B-tree.
        for sort in ("stars", "forks", "pushed", "created"):
            order, _ = rq._order_by(sort, None)
            plan = " | ".join(
                r[3]
                for r in db.query(
                    "EXPLAIN QUERY PLAN SELECT r.ghr_id FROM repo_facts r "
                    f"ORDER BY {order} LIMIT 10"
                )
            )
            assert "COVERING INDEX" in plan, (sort, plan)
            assert "TEMP B-TREE" not in plan, (sort, plan)

        # Sparkline query ordered by (ghr_id, day) matches repo_stats PK order with no temp B-tree.
        spark_plan = " | ".join(
            r[3]
            for r in db.query(
                "EXPLAIN QUERY PLAN SELECT ghr_id, day, stars FROM repo_stats "
                "WHERE ghr_id IN (1, 2) AND stars IS NOT NULL ORDER BY ghr_id, day ASC"
            )
        )
        assert "TEMP B-TREE" not in spark_plan, spark_plan

        # Exact-name pin query uses the covering repo_facts_name index.
        pin_plan = " | ".join(
            r[3]
            for r in db.query(
                "EXPLAIN QUERY PLAN SELECT r.ghr_id FROM repo_facts r "
                "WHERE r.full_name_lower = ? OR r.full_name_lower LIKE ? ESCAPE '\\'",
                ("react", "%/react"),
            )
        )
        assert "COVERING INDEX repo_facts_name" in pin_plan, pin_plan
    finally:
        db.close()


def test_readme_match_bounded_bm25_preserves_total(db, monkeypatch):
    allowed = rq.matching_ids(db, rq.RepoFilters())
    full_ids, _ = sr._readme_match(db, ["langchain"], allowed, rank=True)
    assert len(full_ids) >= 2

    # Force the BM25 cap below the number of matching chunks; total matching repos must stay exact.
    monkeypatch.setattr(sr, "README_BM25_LIMIT", 1)
    capped_ids, _ = sr._readme_match(db, ["langchain"], allowed, rank=True)
    assert set(capped_ids) == set(full_ids) and len(capped_ids) == len(full_ids)


def test_dtos_for_ids_reuses_cached_gain_snapshots(tmp_path, monkeypatch):
    path = _build_rich_db(tmp_path / "cached_gains.db")
    conn = connect(path)
    finish(conn)
    conn.close()

    db = ReadDb(path)
    try:
        cold = rq.dtos_for_ids(db, [1, 2, 3, 4])
        for days in (1, 7, 30):
            rq.gain_snapshot(db, days)

        sqls: list[str] = []
        real_query = db.query
        monkeypatch.setattr(
            db, "query", lambda sql, params=(): (sqls.append(sql), real_query(sql, params))[1]
        )
        warm = rq.dtos_for_ids(db, [1, 2, 3, 4])
        assert warm == cold
        assert all("repo_stats" not in s for s in sqls)
    finally:
        db.close()
