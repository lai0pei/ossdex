from pathlib import Path

import httpx
import pytest
import respx
from ossdex_collector import trending as tr
from ossdex_collector.github import GitHub
from ossdex_collector.trending import (
    TrendingParseError,
    collect_trending,
    parse_developers,
    parse_repos,
)
from ossdex_core.config import Settings
from ossdex_core.store import apply_threshold, connect, get_meta

from testsupport.fake_github import BASE, FakeGitHub, make_repo

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


def _repo_html(full_name: str, gid: int | None, stars_gained: int = 250) -> str:
    hydro = (
        f'{{"payload":{{"record_id":{gid}}}}}'
        if gid is not None
        else '{"payload":{}}'
    )
    return (
        f'<article class="Box-row">'
        f'<h2><a href="/{full_name}" data-hydro-click=\'{hydro}\'>{full_name}</a></h2>'
        f'<p>A trending repo</p>'
        f'<span itemprop="programmingLanguage">Python</span>'
        f'<a href="/{full_name}/stargazers">120</a>'
        f'<a href="/{full_name}/forks">12</a>'
        f'<img alt="@alice" src="https://avatars.example/a.png" />'
        f'<span class="float-sm-right">{stars_gained:,} stars today</span>'
        f'</article>'
    )


def _dev_html(login: str, name: str | None = None, pop: str | None = None) -> str:
    f4 = f'<p class="f4"><a href="/{login}">{login}</a></p>' if name else ""
    pop_html = (
        f'<article><h1 class="h4"><a href="/{pop}">{pop.split("/")[1]}</a></h1>'
        f'<div class="f6 color-fg-muted mt-1">Popular description</div></article>'
        if pop
        else ""
    )
    return (
        f'<article class="Box-row d-flex" id="pa-{login}">'
        f'<a href="#pa-{login}">1</a>'
        f'<img class="avatar-user" src="https://avatars.example/{login}.png" />'
        f'<h1 class="h3"><a href="/{login}">{name or login}</a></h1>'
        f'{f4}{pop_html}'
        f'</article>'
    )


def test_parse_repos_fixture():
    html = (FIXTURES / "trending_repos.html").read_text()
    items = parse_repos(html)
    assert len(items) == 5
    first = items[0]
    assert first.rank == 1
    assert first.full_name == "elementalsouls/Claude-BugHunter"
    assert first.ghr_id == 1229774092
    assert first.language == "Python"
    assert first.stars == 32606
    assert first.forks == 3272
    assert first.stars_gained == 1593
    assert "claude" in first.built_by and "elementalsouls" in first.built_by


def test_parse_developers_fixture():
    html = (FIXTURES / "trending_devs.html").read_text()
    devs = parse_developers(html)
    assert len(devs) == 4
    first = devs[0]
    assert first.rank == 1
    assert first.login == "pbakaus"
    assert first.name == "Paul Bakaus"
    assert first.avatar_url and "avatars.githubusercontent.com" in first.avatar_url
    assert first.popular_repo == "pbakaus/impeccable"
    assert first.popular_repo_desc and "design vocabulary" in first.popular_repo_desc
    # Dev without popular repo
    assert devs[1].login == "tiensonqin" and devs[1].popular_repo is None
    # Dev without p.f4 login line
    assert devs[3].login == "zhayujie" and devs[3].popular_repo == "zhayujie/CowAgent"


def test_parsers_raise_on_empty_or_changed_html():
    with pytest.raises(TrendingParseError):
        parse_repos("<html><body><div>nothing</div></body></html>")
    with pytest.raises(TrendingParseError):
        parse_developers("<html><body><div>nothing</div></body></html>")


def test_collect_trending_upserts_under_threshold_skips_forks_and_is_idempotent(tmp_path, monkeypatch):
    monkeypatch.setattr(tr, "today_iso", lambda: "2099-01-01")
    low = make_repo(501, stars=120)
    low["name"] = "small/rising-star"
    fork = make_repo(502, stars=5000, fork=True)
    fork["name"] = "someone/forked-trending"
    fake = FakeGitHub([low, fork])

    mock = respx.mock(base_url=BASE, assert_all_called=False)
    mock.route().mock(side_effect=fake.handler)
    mock.start()
    conn = connect(tmp_path / "ossdex.db")
    try:
        gh = GitHub("t", base_url=BASE, sleep=lambda s: None, min_interval=0)
        settings = Settings(db_path=tmp_path / "ossdex.db", min_stars=1000)

        repos_page = (
            _repo_html("small/rising-star", 501, 1593)
            + _repo_html("someone/forked-trending", 502, 420)
            + _repo_html("ghost/unparsable", None, 10)
        )
        devs_page = _dev_html("alice", "Alice", "small/rising-star")

        def http_handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/trending/developers":
                return httpx.Response(200, text=devs_page)
            return httpx.Response(200, text=repos_page)

        http = httpx.Client(transport=httpx.MockTransport(http_handler))
        rep = collect_trending(gh, conn, settings, http=http, delay=0)
        assert rep.repo_pages == 3 and rep.dev_pages == 3
        assert rep.repos_stored == 9 and rep.devs_stored == 3
        assert rep.repos_upserted == 1 and rep.repos_skipped == {"fork": 1}
        assert get_meta(conn, "trending_day") == "2099-01-01"

        # Under-threshold trending repo is visible and protected from apply_threshold()
        # even when another trending_repos row has ghr_id IS NULL!
        apply_threshold(conn, 1000)
        row = conn.execute("SELECT enrich_status FROM repos WHERE ghr_id = 501").fetchone()
        assert row["enrich_status"] == "ok"

        # Fork stays in trending_repos but did not enter repos
        assert conn.execute("SELECT 1 FROM repos WHERE ghr_id = 502").fetchone() is None
        assert conn.execute("SELECT COUNT(*) FROM trending_repos WHERE ghr_id = 502").fetchone()[0] == 3

        # Re-running on the same day replaces rows rather than duplicating
        collect_trending(gh, conn, settings, http=http, delay=0)
        assert conn.execute("SELECT COUNT(*) FROM trending_repos").fetchone()[0] == 9
        assert conn.execute("SELECT COUNT(*) FROM trending_devs").fetchone()[0] == 3

        # Once the 30-day window expires, apply_threshold hides it again
        conn.execute("UPDATE trending_repos SET day = '2020-01-01'")
        apply_threshold(conn, 1000)
        row = conn.execute("SELECT enrich_status FROM repos WHERE ghr_id = 501").fetchone()
        assert row["enrich_status"] == "below"
    finally:
        mock.stop()
        conn.close()


def test_one_failing_trending_page_does_not_stop_others(tmp_path):
    fake = FakeGitHub([make_repo(1, stars=2000)])
    mock = respx.mock(base_url=BASE, assert_all_called=False)
    mock.route().mock(side_effect=fake.handler)
    mock.start()
    conn = connect(tmp_path / "ossdex.db")
    try:
        gh = GitHub("t", base_url=BASE, sleep=lambda s: None, min_interval=0)
        settings = Settings(db_path=tmp_path / "ossdex.db", min_stars=1000)
        repos_page = _repo_html("org1/repo1", 1, 100)
        devs_page = _dev_html("alice", "Alice", "org1/repo1")

        def http_handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/trending" and request.url.params.get("since") == "weekly":
                return httpx.Response(503)
            if request.url.path == "/trending/developers":
                return httpx.Response(200, text=devs_page)
            return httpx.Response(200, text=repos_page)

        http = httpx.Client(transport=httpx.MockTransport(http_handler))
        rep = collect_trending(gh, conn, settings, http=http, delay=0)
        assert rep.page_errors == 1
        assert rep.repo_pages == 2 and rep.dev_pages == 3
    finally:
        mock.stop()
        conn.close()


def test_cli_status_prints_trending_counts(tmp_path, monkeypatch):
    from ossdex_collector.cli import app
    from typer.testing import CliRunner

    from testsupport.helpers import build_fixture_db

    path = build_fixture_db(tmp_path / "ossdex.db")
    conn = connect(path)
    conn.execute(
        "INSERT INTO trending_repos VALUES ('2026-10-27','daily',1,'acme/golang-api',1,'d','Go',5000,400,50,'[]')"
    )
    conn.execute(
        "INSERT INTO trending_devs VALUES ('2026-10-27','daily',1,'alice','Alice',NULL,'acme/golang-api',NULL)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("OSSDEX_DB", str(path))
    res = CliRunner().invoke(app, ["status"])
    assert res.exit_code == 0
    assert "trending: 1 repo rows, 1 developer rows (latest 2026-10-27)" in res.output
