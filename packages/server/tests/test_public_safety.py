"""What an anonymous caller must not be able to do or see (the server is public, with no login)."""


import pytest
from fastapi.testclient import TestClient
from ossdex_server import repo_query as rq
from ossdex_server.api import create_app
from ossdex_server.tools import Toolbox


@pytest.fixture
def tb(db, settings):
    return Toolbox(db, settings)


@pytest.fixture
def client(settings, tb):
    return TestClient(create_app(settings, toolbox=tb))


def test_tools_never_touch_the_network(tb, monkeypatch):
    import httpx

    def boom(*a, **k):
        raise AssertionError("the public server must not make network calls")

    monkeypatch.setenv("GITHUB_TOKEN", "ghp_should_never_be_used")
    monkeypatch.setattr(httpx.Client, "send", boom)
    monkeypatch.setattr(httpx.AsyncClient, "send", boom)
    assert "error" not in tb.call("get_repo", {"full_name": "acme/rag-kit"})


def test_local_machine_inspection_is_gone(tb, client):
    assert "inspect_local_environment" not in tb.tools
    assert client.get("/api/local-profile").status_code == 404


def test_readme_excerpt_cuts_at_a_paragraph_and_links_to_github():
    text = "\n\n".join(["word " * 100] * 10)
    excerpt, truncated = rq.readme_excerpt(text)
    assert truncated and len(excerpt) <= rq.README_EXCERPT_CHARS and text.startswith(excerpt)
    assert excerpt.endswith("word")  # cut between paragraphs, trailing space stripped
    assert rq.readme_excerpt("short") == ("short", False)
    assert rq.readme_excerpt(None) == (None, False)
    assert rq.readme_excerpt("x" * 5000)[0] == "x" * rq.README_EXCERPT_CHARS


def test_api_serves_an_excerpt_not_the_full_readme(client, db, db_path):
    import sqlite3

    body_canary = "CANARY_BODY_SECRET_998877"
    heading_canary = "CANARY_HEADING_SECRET_445566"
    c = sqlite3.connect(db_path)
    c.execute(
        "UPDATE repos SET readme = ? WHERE full_name = 'acme/langchain-agent'",
        (
            "# LangChain Agent\nQuick summary.\n\n"
            + ("filler paragraph text " * 120)
            + f"\n\n## {heading_canary} API Reference\n{body_canary}\npip install langchain-agent\n",
        ),
    )
    c.commit()
    c.close()

    d = client.get("/api/repos/acme/langchain-agent").json()
    assert "readme" not in d and d["readme_excerpt"] and "readme_truncated" in d
    assert "repo_type" in d and d["repo_type"]["id"] == "library"
    serialized = str(d)
    assert body_canary not in serialized
    assert heading_canary not in serialized
    assert all(body_canary not in ev and heading_canary not in ev for ev in d["repo_type"]["evidence"])
    assert rq.repo_detail(db, "acme/langchain-agent")["readme"]  # internal analysis keeps the full text


@pytest.mark.parametrize("path", [
    "/api/repos?q=" + "a" * 201,
])
def test_overlong_text_is_rejected_by_the_api(client, path):
    assert client.get(path).status_code == 422


def test_overlong_tool_arguments_are_rejected(tb):
    assert tb.call("search_repos", {"query": "a" * 201})["error"] == "invalid arguments"
    assert tb.call("get_repo", {"full_name": "a/" + "b" * 100})["error"] == "invalid arguments"
    assert tb.call("saas_base", {"idea": "x" * 501})["error"] == "invalid arguments"
    assert tb.call("search_repos", {"query": "a" * 200})["count"] >= 0
    assert tb.call("search_repos", {"languages": ["go"] * 51, "query": "x"})["error"] == "invalid arguments"


def test_server_never_imports_the_collector():
    """The server must not depend on the GitHub-fetching side (and its token handling)."""
    import subprocess
    import sys

    code = ("import sys; from ossdex_server.api import create_app; import ossdex_server.mcp, "
            "ossdex_server.cli; bad = [m for m in sys.modules if m.startswith('ossdex_collector')]; "
            "print(bad); sys.exit(1 if bad else 0)")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert out.returncode == 0, out.stdout + out.stderr
