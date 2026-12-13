"""Sparse repo_stats: gains computed from sparse rows equal gains from dense rows."""

import random
from datetime import date, timedelta

import respx
from ossdex_collector.collect import fetch_readmes
from ossdex_collector.github import GitHub
from ossdex_collector.trending import _measured_gainers
from ossdex_core.store import STATS_CHECKPOINT_DAYS, connect, touch_repo, upsert_repo

from testsupport.fake_github import BASE, FakeGitHub, make_repo, node

START = date(2026, 1, 1)
DAYS = 120


def _day(n):
    return (START + timedelta(days=n)).isoformat()


def _history(seed):
    """Stars per day: long flat stretches, bursts, occasional un-stars."""
    rnd = random.Random(seed)
    stars, out = 1000 + seed, []
    for _ in range(DAYS):
        if rnd.random() < 0.3:
            stars += rnd.choice([-2, -1, 1, 2, 5, 40])
        out.append(stars)
    return out


def baseline(rows, target):
    """The rule: the latest row with day <= target (rows: {day: (stars, forks)})."""
    days = [d for d in rows if d <= target]
    return rows[max(days)] if days else None


def _node(i, stars):
    return {"databaseId": i, "id": f"R_{i}", "nameWithOwner": f"o/r{i}", "stargazerCount": stars,
            "forkCount": stars // 10, "pushedAt": "2026-01-01T00:00:00Z",
            "licenseInfo": {"spdxId": "MIT", "key": "mit"}}


def test_sparse_rows_give_the_same_gains_as_dense_rows(tmp_path):
    conn = connect(tmp_path / "s.db")
    hist = {i: _history(i) for i in range(1, 7)}
    dense = {i: {} for i in hist}
    for n in range(DAYS):
        for i, h in hist.items():
            stars = h[n]
            dense[i][_day(n)] = (stars, stars // 10)
            fn = upsert_repo if n == 0 else touch_repo
            fn(conn, _node(i, stars), now=f"{_day(n)}T00:00:00Z", day=_day(n))
    conn.commit()
    for i in hist:
        sparse = {r["day"]: (r["stars"], r["forks"]) for r in conn.execute(
            "SELECT day, stars, forks FROM repo_stats WHERE ghr_id = ?", (i,))}
        assert len(sparse) < DAYS * 0.7
        for target in range(DAYS):
            assert baseline(sparse, _day(target)) == dense[i][_day(target)]
        for span in (1, 7, 30):
            for target in range(span, DAYS):
                s_gain = baseline(sparse, _day(target))[0] - baseline(sparse, _day(target - span))[0]
                d_gain = dense[i][_day(target)][0] - dense[i][_day(target - span)][0]
                assert s_gain == d_gain


def test_write_rule_and_checkpoint(tmp_path):
    conn = connect(tmp_path / "s.db")
    rows = lambda: [tuple(r) for r in conn.execute("SELECT day, stars, forks FROM repo_stats")]
    upsert_repo(conn, _node(1, 500), now="x", day="2026-01-01")        # no row yet: written
    touch_repo(conn, _node(1, 500), now="x", day="2026-01-02")         # unchanged: skipped
    assert rows() == [("2026-01-01", 500, 50)]
    touch_repo(conn, _node(1, 501), now="x", day="2026-01-03")         # changed: written
    touch_repo(conn, _node(1, 501), now="x", day="2026-01-03")         # same day again: no dup
    last = date(2026, 1, 3) + timedelta(days=STATS_CHECKPOINT_DAYS - 1)
    touch_repo(conn, _node(1, 501), now="x", day=last.isoformat())     # 29 days old: skipped
    assert len(rows()) == 2
    touch_repo(conn, _node(1, 501), now="x", day=(last + timedelta(days=1)).isoformat())  # 30: checkpoint
    assert len(rows()) == 3
    touch_repo(conn, _node(1, 501), now="x", day="2026-01-03")  # re-write of an existing day: replaced
    assert len(rows()) == 3


def test_trending_gainers_on_sparse_equal_dense(tmp_path):
    hist = {i: _history(i) for i in range(1, 9)}
    dbs = {}
    for kind in ("dense", "sparse"):
        conn = connect(tmp_path / f"{kind}.db")
        for n in range(DAYS):
            for i, h in hist.items():
                if kind == "dense":
                    if n == 0:
                        upsert_repo(conn, _node(i, h[0]), now="x", day=_day(0))
                    conn.execute("INSERT OR REPLACE INTO repo_stats VALUES (?,?,?,?)",
                                 (i, _day(n), h[n], h[n] // 10))
                else:
                    (upsert_repo if n == 0 else touch_repo)(
                        conn, _node(i, h[n]), now="x", day=_day(n))
        conn.execute("UPDATE repos SET enrich_status = 'ok'")
        conn.commit()
        dbs[kind] = conn
    for days in (1, 7, 30):
        assert _measured_gainers(dbs["sparse"], days) == _measured_gainers(dbs["dense"], days)
    assert _measured_gainers(dbs["sparse"], 7)


def test_fetch_readmes_honors_star_floor(tmp_path):
    fake = FakeGitHub([make_repo(1, stars=5000), make_repo(2, stars=400), make_repo(3, stars=1500)])
    mock = respx.mock(base_url=BASE, assert_all_called=False)
    mock.route().mock(side_effect=fake.handler)
    mock.start()
    try:
        conn = connect(tmp_path / "r.db")
        gh = GitHub("t", base_url=BASE, sleep=lambda s: None, min_interval=0)
        for r in fake.by_id.values():
            upsert_repo(conn, node(r), now="2026-01-01T00:00:00Z", day="2026-01-01")
        conn.commit()
        rep = fetch_readmes(gh, conn, min_stars=1000)
        assert (rep.due, rep.stored) == (2, 2)
        got = {r[0]: r[1] for r in conn.execute("SELECT ghr_id, readme FROM repos")}
        assert got[1] and got[3] and got[2] is None
        assert fetch_readmes(gh, conn).due == 1  # floor 0: previous behaviour, everything
    finally:
        mock.stop()
