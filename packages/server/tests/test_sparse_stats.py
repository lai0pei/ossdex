"""Gains, rising, trending, sparklines and history must be identical on a dense `repo_stats`
(one row per repo per day) and a sparse one (a row only when stars/forks changed, or a 30-day
checkpoint) built from the same star history."""

from __future__ import annotations

import sqlite3
from datetime import date, timedelta
from pathlib import Path

import pytest
from ossdex_core.store import rebuild_facts
from ossdex_server import repo_query as rq
from ossdex_server.db import ReadDb

from testsupport.helpers import LAST_DAY, build_fixture_db

END = date.fromisoformat(LAST_DAY)


def _day(n: int) -> str:
    """The day `n` days before the newest snapshot."""
    return (END - timedelta(days=n)).isoformat()


def _dense(first: int, curve) -> dict[str, tuple[int, int]]:
    """(day -> (stars, forks)) for every day from `first` days ago to the newest day."""
    return {_day(n): curve(first - n) for n in range(first, -1, -1)}


# ghr_id -> dense history. The newest value must equal the repo's current stars/forks.
HISTORIES: dict[int, dict[str, tuple[int, int]]] = {
    # steady daily growth over 90 days
    1: _dense(90, lambda i: (4000 + 11 * i, 400)),
    # long plateau (gap longer than every window), then a late burst
    2: {**_dense(120, lambda i: (7000, 800)),
        **{_day(n): (7000 + (5 - n) * 100, 800 + (5 - n)) for n in range(5, -1, -1)}},
    # a single row (today only)
    4: {LAST_DAY: (3000, 200)},
    # history starts 3 days ago: no baseline for the 7d/30d windows
    3: _dense(3, lambda i: (1100 + 20 * i, 80)),
    # stars flat but forks change; and a 40 day silent gap before the last 2 days
    9: {**_dense(60, lambda i: (2000, 100)), _day(1): (2400, 120), LAST_DAY: (2500, 130)},
}


def _sparsify(hist: dict[str, tuple[int, int]]) -> dict[str, tuple[int, int]]:
    out: dict[str, tuple[int, int]] = {}
    last_day, last_val = None, None
    for day in sorted(hist):
        val = hist[day]
        stale = last_day is not None and (date.fromisoformat(day) - date.fromisoformat(last_day)).days >= 30
        if last_val is None or val != last_val or stale:
            out[day] = val
            last_day, last_val = day, val
    return out


def _make(path: Path, sparse: bool) -> Path:
    build_fixture_db(path)
    conn = sqlite3.connect(path)
    conn.execute("DELETE FROM repo_stats")
    for gid, hist in HISTORIES.items():
        stars, forks = hist[LAST_DAY]
        conn.execute("UPDATE repos SET stars = ?, forks = ? WHERE ghr_id = ?", (stars, forks, gid))
        for day, (s, f) in (_sparsify(hist) if sparse else hist).items():
            conn.execute("INSERT INTO repo_stats VALUES (?,?,?,?)", (gid, day, s, f))
    if sparse:
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('repo_stats_sparse', '1')")
    conn.commit()
    rebuild_facts(conn)
    conn.commit()
    conn.close()
    return path


@pytest.fixture
def pair(tmp_path):
    dense = _make(tmp_path / "dense.db", sparse=False)
    sparse = _make(tmp_path / "sparse.db", sparse=True)
    a, b = ReadDb(dense), ReadDb(sparse)
    yield a, b
    a.close()
    b.close()


def test_sparse_fixture_really_is_sparse(tmp_path):
    n = []
    for sp in (False, True):
        p = _make(tmp_path / f"{sp}.db", sparse=sp)
        n.append(sqlite3.connect(p).execute("SELECT COUNT(*) FROM repo_stats").fetchone()[0])
    assert n[1] < n[0] * 0.5


@pytest.mark.parametrize("sort", ["stars", "gain_1d", "gain_7d", "gain_30d"])
def test_list_repos_gains_and_sort_match(pair, sort):
    dense, sparse = pair
    f = rq.RepoFilters()
    a = rq.list_repos(dense, f, sort, 1, 50)["items"]
    b = rq.list_repos(sparse, f, sort, 1, 50)["items"]
    assert [(r["ghr_id"], r["gain_1d"], r["gain_7d"], r["gain_30d"]) for r in a] == \
           [(r["ghr_id"], r["gain_1d"], r["gain_7d"], r["gain_30d"]) for r in b]
    by = {r["ghr_id"]: r for r in b}
    assert by[4]["gain_1d"] is None and by[4]["gain_30d"] is None   # single row: no baseline
    assert by[3]["gain_7d"] is None                                 # history shorter than window
    assert by[2]["gain_30d"] == 500                                 # baseline is in a long gap
    assert by[9]["gain_7d"] == 500


@pytest.mark.parametrize("days", [1, 7, 30])
def test_rising_min_gain_matches(pair, days):
    dense, sparse = pair
    f = rq.RepoFilters(min_gain=1, gain_days=days)
    a = rq.list_repos(dense, f, f"gain_{days}d", 1, 50)
    b = rq.list_repos(sparse, f, f"gain_{days}d", 1, 50)
    assert a["total"] == b["total"] and a["items"] == b["items"]


def test_sparklines_and_history_match(pair):
    dense, sparse = pair
    for gid in HISTORIES:
        a = next(r for r in rq.list_repos(dense, rq.RepoFilters(names=[]), "stars", 1, 50)["items"]
                 if r["ghr_id"] == gid)
        b = next(r for r in rq.list_repos(sparse, rq.RepoFilters(names=[]), "stars", 1, 50)["items"]
                 if r["ghr_id"] == gid)
        assert a == b
        da = rq.repo_detail(dense, a["full_name"])
        db_ = rq.repo_detail(sparse, a["full_name"])
        assert da["history"] == db_["history"] and da == db_


def test_trending_backfill_and_niches_match(pair):
    dense, sparse = pair
    for since in ("daily", "weekly", "monthly"):
        assert rq.trending(dense, since, 20, backfill=True) == rq.trending(sparse, since, 20, backfill=True)
    f = rq.RepoFilters()
    assert rq.niches(dense, f, 7, min_repos=1) == rq.niches(sparse, f, 7, min_repos=1)


def test_gain_queries_keep_index_use(pair):
    _, sparse = pair
    plan = " ".join(str(tuple(r)) for r in sparse.query(
        "EXPLAIN QUERY PLAN " + rq._gain_snapshot_sql(7, use_facts=True), (LAST_DAY,)))
    assert "sqlite_autoindex_repo_stats" in plan or "PRIMARY KEY" in plan.upper()
    assert "SCAN s" not in plan


def test_fill_daily_unit():
    assert rq.fill_daily([], LAST_DAY) == []
    assert rq.fill_daily([("2026-10-25", 1)], "2026-10-27") == [
        ("2026-10-25", 1), ("2026-10-26", 1), ("2026-10-27", 1)]
    dense = [("2026-10-26", 1), ("2026-10-27", 2)]
    assert rq.fill_daily(dense, "2026-10-27") == dense
