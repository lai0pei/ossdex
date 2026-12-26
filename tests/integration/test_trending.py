import sqlite3
from datetime import date, timedelta

import respx
from ossdex_collector import trending as tr
from ossdex_collector.github import GitHub
from ossdex_collector.trending import collect_trending
from ossdex_core.config import Settings
from ossdex_core.store import apply_threshold, connect, get_meta

from testsupport.fake_github import BASE, FakeGitHub, make_repo

TODAY = "2099-01-10"


def _setup(tmp_path, monkeypatch, repos, *, min_stars=1000):
    monkeypatch.setattr(tr, "today_iso", lambda: TODAY)
    monkeypatch.setattr("ossdex_core.store.today_iso", lambda: TODAY, raising=False)
    fake = FakeGitHub(repos)
    mock = respx.mock(base_url=BASE, assert_all_called=False)
    mock.route().mock(side_effect=fake.handler)
    mock.start()
    conn = connect(tmp_path / "ossdex.db")
    gh = GitHub("t", base_url=BASE, sleep=lambda s: None, min_interval=0)
    settings = Settings(db_path=tmp_path / "ossdex.db", min_stars=min_stars)
    return fake, mock, conn, gh, settings


def _track(conn, gid, name, stars_by_day, status="ok"):
    last = max(stars_by_day)
    conn.execute(
        "INSERT INTO repos (ghr_id, full_name, url, stars, forks, language, description, "
        "enrich_status) VALUES (?,?,?,?,?,?,?,?)",
        (gid, name, f"https://github.com/{name}", stars_by_day[last], 5, "Python", f"d{gid}", status))
    conn.executemany("INSERT INTO repo_stats(ghr_id, day, stars, forks) VALUES (?,?,?,5)",
                     [(gid, d, s) for d, s in stars_by_day.items()])
    conn.commit()


def _ago(n: int) -> str:
    return (date.fromisoformat(TODAY) - timedelta(days=n)).isoformat()


def test_ranks_tracked_repos_by_measured_gain(tmp_path, monkeypatch):
    _fake, mock, conn, gh, settings = _setup(tmp_path, monkeypatch, [])
    try:
        _track(conn, 1, "a/slow", {_ago(1): 1000, TODAY: 1010})
        _track(conn, 2, "b/fast", {_ago(1): 1000, TODAY: 1300})
        _track(conn, 3, "c/hidden", {_ago(1): 1000, TODAY: 5000}, status="below")
        _track(conn, 4, "d/flat", {_ago(1): 1000, TODAY: 1000})
        rep = collect_trending(gh, conn, settings)
        rows = conn.execute("SELECT rank, full_name, stars_gained, built_by FROM trending_repos "
                            "WHERE since = 'daily' ORDER BY rank").fetchall()
        assert [(r["rank"], r["full_name"], r["stars_gained"]) for r in rows] == [
            (1, "b/fast", 300), (2, "a/slow", 10)]
        assert all(r["built_by"] is None for r in rows)
        # a 7-day baseline does not exist yet, so no weekly/monthly list from snapshots
        assert conn.execute("SELECT COUNT(*) FROM trending_repos WHERE since != 'daily'").fetchone()[0] == 0
        assert rep.windows == 1 and rep.searches == 3 and rep.search_errors == 0
        assert get_meta(conn, "trending_day") == TODAY
    finally:
        mock.stop()
        conn.close()


def test_search_results_stored_unindexed_below_threshold(tmp_path, monkeypatch):
    viral = make_repo(10, stars=300, created=_ago(0))
    viral["name"] = "new/viral"
    big = make_repo(11, stars=1500, created=_ago(0))
    big["name"] = "new/big"
    archived = make_repo(12, stars=400, created=_ago(0), archived=True)
    archived["name"] = "new/archived"
    fork = make_repo(14, stars=1200, created=_ago(0), fork=True, parent={"id": 11, "name": "new/big"})
    fork["name"] = "new/forked"
    old = make_repo(13, stars=9000, created="2020-01-01")  # not new: never found by search
    _fake, mock, conn, gh, settings = _setup(tmp_path, monkeypatch, [viral, big, archived, fork, old])
    try:
        rep = collect_trending(gh, conn, settings)
        rows = conn.execute("SELECT full_name, ghr_id, stars, stars_gained FROM trending_repos "
                            "WHERE since = 'daily' ORDER BY rank").fetchall()
        assert [(r["full_name"], r["ghr_id"], r["stars_gained"]) for r in rows] == [
            ("new/big", 11, 1500), ("new/forked", 14, 1200), ("new/viral", 10, 300)]
        # qualifying repos at or above min_stars (including forks) are indexed; viral is a plain row
        assert conn.execute("SELECT 1 FROM repos WHERE ghr_id = 11 AND enrich_status = 'ok'").fetchone()
        assert conn.execute(
            "SELECT is_fork, parent_ghr_id, parent_full_name FROM repos WHERE ghr_id = 14"
        ).fetchone()[:] == (1, 11, "new/big")
        assert conn.execute("SELECT 1 FROM repos WHERE ghr_id = 10").fetchone() is None
        assert conn.execute("SELECT 1 FROM repos WHERE ghr_id = 12").fetchone() is None
        assert rep.repos_upserted >= 2 and rep.repos_unindexed >= 1
        assert rep.repos_skipped.get("archived", 0) >= 1
        # weekly (>=200 stars) and monthly (>=500) floors apply
        weekly = {r[0] for r in conn.execute("SELECT full_name FROM trending_repos WHERE since='weekly'")}
        monthly = {r[0] for r in conn.execute("SELECT full_name FROM trending_repos WHERE since='monthly'")}
        assert weekly == {"new/big", "new/forked", "new/viral"} and monthly == {"new/big", "new/forked"}
        # a rerun replaces rows instead of duplicating them
        before = conn.execute("SELECT COUNT(*) FROM trending_repos").fetchone()[0]
        collect_trending(gh, conn, settings)
        assert conn.execute("SELECT COUNT(*) FROM trending_repos").fetchone()[0] == before
    finally:
        mock.stop()
        conn.close()


def test_search_failure_is_not_fatal_and_keeps_snapshot_ranking(tmp_path, monkeypatch):
    fake, mock, conn, gh, settings = _setup(tmp_path, monkeypatch, [])
    try:
        _track(conn, 2, "b/fast", {_ago(1): 1000, TODAY: 1300})
        fake.statuses = [400] * 30  # every request fails
        rep = collect_trending(gh, conn, settings)
        assert rep.search_errors == 3 and rep.searches == 0
        assert conn.execute("SELECT COUNT(*) FROM trending_repos WHERE since='daily'").fetchone()[0] == 1
    finally:
        mock.stop()
        conn.close()


def test_no_developer_rows_and_old_developer_data_is_cleaned(tmp_path, monkeypatch):
    _fake, mock, conn, gh, settings = _setup(tmp_path, monkeypatch, [])
    try:
        recent = date.today().isoformat()
        conn.execute("CREATE TABLE trending_devs (day TEXT, since TEXT, rank INTEGER, login TEXT, "
                     "name TEXT, avatar_url TEXT, popular_repo TEXT, popular_repo_desc TEXT)")
        conn.execute("INSERT INTO trending_devs VALUES (?, 'daily', 1, 'alice', 'Alice', NULL, NULL, NULL)",
                     (recent,))
        conn.execute("INSERT INTO trending_repos VALUES (?, 'daily', 1, 'x/y', 1, 'd', 'Go', 5, 1, 2, "
                     "'[\"alice\"]')", (recent,))
        conn.execute("INSERT INTO trending_repos VALUES ('2020-01-01', 'daily', 1, 'old/row', 2, "
                     "'d', 'Go', 5, 1, 2, NULL)")
        conn.commit()
        collect_trending(gh, conn, settings)
        assert conn.execute("SELECT COUNT(*) FROM trending_devs").fetchone()[0] == 0
        assert conn.execute("SELECT built_by FROM trending_repos WHERE full_name = 'x/y'"
                            ).fetchone()[0] is None
        # retention: rows older than TRENDING_KEEP_DAYS are pruned on every run
        assert conn.execute("SELECT 1 FROM trending_repos WHERE full_name = 'old/row'").fetchone() is None
    finally:
        mock.stop()
        conn.close()


def test_new_database_has_no_developer_table_and_reopen_cleans_old_one(tmp_path):
    path = tmp_path / "ossdex.db"
    conn = connect(path)
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "trending_devs" not in names
    conn.execute("CREATE TABLE trending_devs (day TEXT, login TEXT)")
    conn.execute("INSERT INTO trending_devs VALUES ('2099-01-01', 'bob')")
    conn.commit()
    conn.close()
    conn = connect(path)
    assert conn.execute("SELECT COUNT(*) FROM trending_devs").fetchone()[0] == 0
    conn.close()


def test_trending_row_protects_under_threshold_repo_until_it_expires(tmp_path):
    conn = connect(tmp_path / "ossdex.db")
    try:
        _track(conn, 501, "small/rising", {date.today().isoformat(): 120})
        conn.execute("INSERT INTO trending_repos (day, since, rank, full_name, ghr_id) "
                     "VALUES (date('now'), 'daily', 1, 'small/rising', 501)")
        apply_threshold(conn, 1000)
        assert conn.execute("SELECT enrich_status FROM repos WHERE ghr_id = 501").fetchone()[0] == "ok"
        conn.execute("UPDATE trending_repos SET day = '2020-01-01'")
        apply_threshold(conn, 1000)
        assert conn.execute("SELECT enrich_status FROM repos WHERE ghr_id = 501").fetchone()[0] == "below"
    finally:
        conn.close()


def test_cli_status_prints_trending_counts(tmp_path, monkeypatch):
    from ossdex_collector.cli import app
    from typer.testing import CliRunner

    from testsupport.helpers import build_fixture_db

    path = build_fixture_db(tmp_path / "ossdex.db")
    conn = sqlite3.connect(path)
    day = date.today().isoformat()
    conn.execute("INSERT INTO trending_repos VALUES (?,'daily',1,'acme/golang-api',1,'d','Go',5000,400,50,NULL)",
                 (day,))
    conn.commit()
    conn.close()
    monkeypatch.setenv("OSSDEX_DB", str(path))
    res = CliRunner().invoke(app, ["status"])
    assert res.exit_code == 0
    assert f"trending: 1 repo rows (latest {day})" in res.output
    assert "developer" not in res.output
