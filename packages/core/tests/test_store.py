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
