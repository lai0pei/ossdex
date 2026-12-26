import pytest
from ossdex_core.chunks import index_chunks
from ossdex_core.store import SCHEMA, connect, finish, warm_page_cache


def test_warm_page_cache_reads_hot_tables_and_handles_minimal_schemas(tmp_path):
    full_db = tmp_path / "full.db"
    conn = connect(full_db)
    conn.execute(
        "INSERT INTO repos(ghr_id, full_name, url, language, description, topics, license, "
        "stars, forks, enrich_status, pushed_at, created_at, readme) VALUES "
        "(1, 'acme/agent-kit', 'https://github.com/acme/agent-kit', 'Python', 'Agent kit', "
        "'[\"agent\", \"llm\"]', 'MIT', 5000, 200, 'ok', '2026-10-25', '2025-01-01', "
        "'# Agent Kit\n支持大模型与向量检索。')"
    )
    conn.commit()
    index_chunks(conn)
    finish(conn)
    conn.close()

    res = warm_page_cache(full_db)
    assert res["tables"] == 8  # chunks_fts (3), chunks_cjk_fts (3), repo_facts, repo_topics
    assert res["scans"] == 17

    # Older/minimal schema without ENRICH_SCHEMA (no repo_facts, repo_topics, or chunks_cjk_fts)
    minimal_db = tmp_path / "minimal.db"
    import sqlite3

    mconn = sqlite3.connect(minimal_db)
    mconn.executescript(SCHEMA)
    mconn.commit()
    mconn.close()

    min_res = warm_page_cache(minimal_db)
    assert min_res["tables"] == 3  # chunks_fts_{data,idx,docsize}
    assert min_res["scans"] == 3

    with pytest.raises(FileNotFoundError):
        warm_page_cache(tmp_path / "missing.db")


def test_parent_columns_migration_and_upsert(tmp_path):
    import sqlite3

    from ossdex_core.store import touch_repo, upsert_repo

    db_file = tmp_path / "legacy.db"
    old_schema = SCHEMA.replace("  parent_ghr_id INTEGER, parent_full_name TEXT,\n", "").replace(
        "CREATE INDEX IF NOT EXISTS repos_parent ON repos(parent_ghr_id, stars DESC, ghr_id, enrich_status);\n", ""
    )
    mconn = sqlite3.connect(db_file)
    mconn.executescript(old_schema)
    mconn.execute("PRAGMA user_version = 1")
    mconn.commit()
    mconn.close()

    conn = connect(db_file)
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(repos)")}
        assert {"parent_ghr_id", "parent_full_name"} <= cols
        indexes = {r[1] for r in conn.execute("PRAGMA index_list(repos)")}
        assert "repos_parent" in indexes

        node = {
            "databaseId": 10,
            "id": "R_10",
            "nameWithOwner": "fork/child",
            "url": "https://github.com/fork/child",
            "licenseInfo": {"spdxId": "MIT", "key": "mit"},
            "stargazerCount": 1200,
            "forkCount": 50,
            "isFork": True,
            "parent": {"databaseId": 1, "nameWithOwner": "orig/parent"},
        }
        upsert_repo(conn, node, now="2026-10-27T00:00:00Z", day="2026-10-27")
        row = conn.execute(
            "SELECT is_fork, parent_ghr_id, parent_full_name FROM repos WHERE ghr_id = 10"
        ).fetchone()
        assert (row["is_fork"], row["parent_ghr_id"], row["parent_full_name"]) == (
            1, 1, "orig/parent"
        )

        # Light refresh updates parent metadata and clears it if detached
        touch_repo(
            conn,
            {**node, "parent": {"databaseId": 1, "nameWithOwner": "orig/renamed"}},
            now="2026-10-28T00:00:00Z",
            day="2026-10-28",
        )
        assert conn.execute(
            "SELECT parent_full_name FROM repos WHERE ghr_id = 10"
        ).fetchone()[0] == "orig/renamed"

        touch_repo(
            conn,
            {**node, "isFork": False, "parent": None},
            now="2026-10-29T00:00:00Z",
            day="2026-10-29",
        )
        row = conn.execute(
            "SELECT is_fork, parent_ghr_id, parent_full_name FROM repos WHERE ghr_id = 10"
        ).fetchone()
        assert (row["is_fork"], row["parent_ghr_id"], row["parent_full_name"]) == (0, None, None)
    finally:
        conn.close()
