import sqlite3
from datetime import date, timedelta

from ossdex_collector.cli import app
from ossdex_collector.trending import _measured_gainers
from ossdex_core.store import connect
from typer.testing import CliRunner

from testsupport.helpers import LAST_DAY, build_fixture_db

END = date.fromisoformat(LAST_DAY)


def _drop_runs(path, first: int, last: int) -> None:
    days = [(END - timedelta(days=n)).isoformat() for n in range(first, last + 1)]
    conn = sqlite3.connect(path)
    conn.execute(f"DELETE FROM repo_stats WHERE day IN ({','.join('?' * len(days))})", days)
    conn.commit()
    conn.close()


def test_measured_gainers_skip_windows_with_a_collector_gap(tmp_path):
    path = build_fixture_db(tmp_path / "o.db")
    assert _measured_gainers(connect(path), 7)  # no gap: repo 2 gained 300 in a week
    _drop_runs(path, 1, 20)
    conn = connect(path)
    assert _measured_gainers(conn, 1) == [] and _measured_gainers(conn, 7) == []


def test_status_warns_about_a_gap(tmp_path, monkeypatch):
    path = build_fixture_db(tmp_path / "ossdex.db")
    monkeypatch.setenv("OSSDEX_DB", str(path))
    monkeypatch.setenv("GITHUB_TOKEN", "")
    assert "collector missed days" not in CliRunner().invoke(app, ["status"]).output
    _drop_runs(path, 1, 20)
    out = CliRunner().invoke(app, ["status"]).output
    assert "collector missed days" in out and "1d, 7d" in out
