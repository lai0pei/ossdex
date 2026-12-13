"""Growth must not be reported across a gap in the collector's runs: after a month without a
run, `gain_1d` would otherwise show a month of growth."""

from __future__ import annotations

import sqlite3
from datetime import date, timedelta

from ossdex_server import repo_query as rq
from ossdex_server.db import ReadDb

from testsupport.helpers import LAST_DAY, build_fixture_db

END = date.fromisoformat(LAST_DAY)


def _drop_runs(path, first: int, last: int) -> None:
    """Pretend the collector did not run from `first` to `last` days before the newest day."""
    days = [(END - timedelta(days=n)).isoformat() for n in range(first, last + 1)]
    conn = sqlite3.connect(path)
    marks = ",".join("?" * len(days))
    conn.execute(f"DELETE FROM repo_stats WHERE day IN ({marks})", days)
    conn.commit()
    conn.close()


def _gains(path) -> dict[int, dict]:
    db = ReadDb(path)
    try:
        return {i["ghr_id"]: i for i in rq.list_repos(db, rq.RepoFilters())["items"]}
    finally:
        db.close()


def test_no_gap_gives_the_normal_growth_numbers(tmp_path):
    by = _gains(build_fixture_db(tmp_path / "o.db"))
    assert by[1]["gain_1d"] is not None
    assert by[2]["gain_7d"] == 9000 - 8700


def test_a_gap_before_the_anchor_hides_the_short_windows(tmp_path):
    path = build_fixture_db(tmp_path / "o.db")
    _drop_runs(path, 1, 20)  # collector missed 20 days, then ran again
    by = _gains(path)
    assert all(i["gain_1d"] is None and i["gain_7d"] is None for i in by.values())
    db = ReadDb(path)
    try:
        assert rq.list_repos(db, rq.RepoFilters(min_gain=1, gain_days=7))["items"] == []
        assert rq.list_repos(db, rq.RepoFilters(), sort="gain_1d")["items"]  # still lists, by stars
    finally:
        db.close()


def test_one_missed_day_is_tolerated(tmp_path):
    path = build_fixture_db(tmp_path / "o.db")
    _drop_runs(path, 3, 3)
    by = _gains(path)
    assert by[2]["gain_7d"] == 9000 - 8700
