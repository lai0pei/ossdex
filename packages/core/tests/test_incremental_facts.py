"""Incremental `rebuild_facts` must leave exactly the rows a full rebuild would."""

import json

from ossdex_core.store import (
    connect,
    finish,
    free_readmes_below,
    mark,
    rebuild_facts,
    touch_repo,
    upsert_repo,
)

NOW = "2026-10-01T00:00:00Z"


def _node(i, *, stars=1000, topics=("go", "api"), desc="d", funding=None):
    n = {"databaseId": i, "id": f"R_{i}", "nameWithOwner": f"acme/repo{i}", "stargazerCount": stars,
         "forkCount": stars // 10, "pushedAt": "2026-09-30T00:00:00Z", "description": desc,
         "licenseInfo": {"spdxId": "MIT", "key": "mit"}, "primaryLanguage": {"name": "Go"},
         "repositoryTopics": {"nodes": [{"topic": {"name": t}} for t in topics]},
         "openIssues": {"totalCount": 1}, "createdAt": "2020-01-01T00:00:00Z"}
    if funding is not None:
        n["fundingLinks"] = funding
    return n


def _dump(conn):
    return {t: sorted(tuple(r) for r in conn.execute(f"SELECT * FROM {t}"))
            for t in ("repo_facts", "repo_topics", "repo_signals")}


def test_incremental_equals_full_rebuild(tmp_path):
    conn = connect(tmp_path / "a.db")
    for i in range(1, 9):
        upsert_repo(conn, _node(i, stars=500 + i), now=NOW, day="2026-10-01")
    assert rebuild_facts(conn)["incremental"] == 0  # first build is always full
    assert conn.execute("SELECT COUNT(*) FROM facts_dirty").fetchone()[0] == 0

    # an untouched day: only last_seen/enriched_at move, nothing is dirty
    touch_repo(conn, _node(1, stars=501), now="2026-10-02T00:00:00Z", day="2026-10-02")
    assert rebuild_facts(conn)["dirty"] == 0

    # every kind of change
    upsert_repo(conn, _node(2, stars=9999, topics=("rust",), desc="new text"), now=NOW,
                day="2026-10-02")                                          # fields and topics
    touch_repo(conn, _node(3, stars=777), now=NOW, day="2026-10-02")        # light update
    conn.execute("UPDATE repos SET readme = '# hi', readme_sha = 's' WHERE ghr_id = 4")  # has_readme
    mark(conn, 5, "gone", NOW)                                              # hidden
    mark(conn, 6, "below", NOW)
    upsert_repo(conn, _node(7, funding=[{"platform": "github", "url": "u"}]), now=NOW,
                day="2026-10-02")                                          # sponsors signal
    conn.execute("INSERT INTO repo_money(ghr_id, signals) VALUES (8, ?) "
                 "ON CONFLICT(ghr_id) DO UPDATE SET signals = excluded.signals",
                 (json.dumps(["hosted_cloud"]),))
    upsert_repo(conn, _node(20), now=NOW, day="2026-10-02")                 # brand new
    conn.execute("DELETE FROM repos WHERE ghr_id = 1")                      # removed
    conn.commit()

    inc = rebuild_facts(conn)
    assert inc["incremental"] == 1 and inc["dirty"] >= 8
    after_inc = _dump(conn)
    assert rebuild_facts(conn, full=True)["incremental"] == 0
    assert after_inc == _dump(conn)
    ids = {r[0] for r in after_inc["repo_facts"]}
    assert 5 not in ids and 6 not in ids and 1 not in ids and 20 in ids
    assert ("hosted_cloud", 8) in after_inc["repo_signals"]
    assert ("sponsors", 7) in after_inc["repo_signals"]
    assert ("rust", 2) in after_inc["repo_topics"] and ("go", 2) not in after_inc["repo_topics"]
    assert next(r for r in after_inc["repo_facts"] if r[0] == 4)[11] == 1  # has_readme


def test_unknown_dirty_set_falls_back_to_full(tmp_path):
    conn = connect(tmp_path / "a.db")
    upsert_repo(conn, _node(1), now=NOW, day="2026-10-01")
    rebuild_facts(conn)
    conn.execute("DELETE FROM meta WHERE key = 'facts_track'")  # e.g. a database from before
    conn.commit()
    assert rebuild_facts(conn)["incremental"] == 0
    assert rebuild_facts(conn)["incremental"] == 1
    assert rebuild_facts(conn, full=True)["incremental"] == 0


def test_finish_flag_and_old_database_without_tracking(tmp_path):
    conn = connect(tmp_path / "a.db")
    upsert_repo(conn, _node(1), now=NOW, day="2026-10-01")
    finish(conn)
    upsert_repo(conn, _node(1, stars=5000), now=NOW, day="2026-10-02")
    conn.commit()
    finish(conn)
    assert conn.execute("SELECT stars FROM repo_facts WHERE ghr_id = 1").fetchone()[0] == 5000
    finish(conn, full_rebuild=True)
    assert conn.execute("SELECT stars FROM repo_facts WHERE ghr_id = 1").fetchone()[0] == 5000


def test_free_readmes_below_threshold(tmp_path):
    conn = connect(tmp_path / "a.db")
    from ossdex_core.chunks import index_chunks
    upsert_repo(conn, _node(1, stars=300), now=NOW, day="2026-10-01")
    upsert_repo(conn, _node(2, stars=5000), now=NOW, day="2026-10-01")
    conn.execute("UPDATE repos SET readme = '# x\nbody', readme_sha = 's', readme_at = ?", (NOW,))
    conn.commit()
    index_chunks(conn)
    assert conn.execute("SELECT COUNT(*) FROM chunks WHERE kind = 'readme'").fetchone()[0] == 2
    assert free_readmes_below(conn, 0) == {"readmes": 0, "chunks": 0}
    assert free_readmes_below(conn, 1000) == {"readmes": 1, "chunks": 1}
    assert conn.execute("SELECT ghr_id FROM chunks WHERE kind = 'readme'").fetchall()[0][0] == 2
    row = conn.execute("SELECT readme, readme_sha, readme_at FROM repos WHERE ghr_id = 1").fetchone()
    assert tuple(row) == (None, None, None)
    # chunks for repos below the README threshold are not rebuilt either
    conn.execute("UPDATE repos SET readme = '# x\nbody' WHERE ghr_id = 1")
    conn.commit()
    index_chunks(conn, readme_min_stars=1000)
    assert [r[0] for r in conn.execute("SELECT ghr_id FROM chunks WHERE kind = 'readme'")] == [2]
    assert conn.execute("SELECT COUNT(*) FROM chunks WHERE kind = 'card'").fetchone()[0] == 2
