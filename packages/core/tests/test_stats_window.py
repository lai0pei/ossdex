from datetime import date, timedelta

from ossdex_core.store import (
    connect,
    prune_stats,
    record_snapshot,
    stats_run_days,
    valid_gain_windows,
)

ANCHOR = "2026-12-01"


def _days(*offsets: int) -> list[str]:
    end = date.fromisoformat(ANCHOR)
    return [(end - timedelta(days=n)).isoformat() for n in offsets]


def test_daily_runs_make_every_window_valid():
    assert valid_gain_windows(_days(*range(40)), ANCHOR) == {1, 7, 30}


def test_one_missed_run_is_tolerated_but_a_long_gap_is_not():
    assert valid_gain_windows(_days(*(n for n in range(40) if n != 3)), ANCHOR) == {1, 7, 30}
    month_gap = _days(0, *range(30, 45))  # nothing between 30 days ago and today
    assert valid_gain_windows(month_gap, ANCHOR) == frozenset()
    recent_gap = _days(0, 1, 2, *range(10, 45))  # a hole 3..9 days back
    assert valid_gain_windows(recent_gap, ANCHOR) == {1}


def test_too_little_history_hides_the_long_windows():
    assert valid_gain_windows(_days(*range(9)), ANCHOR) == {1, 7}


def test_prune_keeps_each_repos_baseline_and_gains_do_not_change(tmp_path):
    conn = connect(tmp_path / "o.db")
    end = date.fromisoformat(ANCHOR)
    for gid, step in ((1, 1), (2, 0)):  # repo 2 never changes: only an old checkpoint exists
        for n in range(90, -1, -1):
            day = (end - timedelta(days=n)).isoformat()
            stars = 1000 + (90 - n) * step
            if step or n in (90, 0):
                conn.execute("INSERT INTO repo_stats VALUES (?,?,?,?)", (gid, day, stars, 0))
    conn.commit()

    def gain(gid: int, days: int) -> int:
        base = (end - timedelta(days=days)).isoformat()
        return conn.execute(
            "SELECT (SELECT stars FROM repo_stats WHERE ghr_id = ? AND day = ?) - "
            "(SELECT stars FROM repo_stats WHERE ghr_id = ? AND day <= ? ORDER BY day DESC LIMIT 1)",
            (gid, ANCHOR, gid, base)).fetchone()[0]

    before = {(g, d): gain(g, d) for g in (1, 2) for d in (1, 7, 30)}
    deleted = prune_stats(conn)
    assert deleted > 0 and prune_stats(conn) == 0
    assert {(g, d): gain(g, d) for g in (1, 2) for d in (1, 7, 30)} == before
    oldest = conn.execute("SELECT MIN(day) FROM repo_stats WHERE ghr_id = 1").fetchone()[0]
    assert oldest == (end - timedelta(days=30)).isoformat()
    assert conn.execute("SELECT COUNT(*) FROM repo_stats WHERE ghr_id = 2").fetchone()[0] == 2


def test_quiet_days_still_count_as_run_days(tmp_path):
    conn = connect(tmp_path / "o.db")
    for n in range(5, -1, -1):
        day = (date.fromisoformat(ANCHOR) - timedelta(days=n)).isoformat()
        record_snapshot(conn, 1, day, 100, 5)  # unchanged: written once, then skipped
    assert conn.execute("SELECT COUNT(*) FROM repo_stats").fetchone()[0] == 1
    assert len(stats_run_days(conn, ANCHOR)) == 6
