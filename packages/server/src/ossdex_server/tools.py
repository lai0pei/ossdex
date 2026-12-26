"""Tool registry for the MCP server (and shared by the API).

Tool docstrings (the `description` fields) are what the LLM reads, so they say when to use each
tool. Results are compact JSON with `as_of` and are capped to roughly 4k tokens.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from ossdex_core.config import Settings
from ossdex_core.licenses import KIND_NOTES, LicenseKind
from pydantic import BaseModel, BeforeValidator, Field, ValidationError

from . import repo_query as rq
from .db import VISIBLE, DbError, ReadDb
from .search import readme_sections, search, similar

log = logging.getLogger("ossdex.tools")

MAX_CHARS = 14_000  # about 4k tokens
README_INTRO_CHARS = 1500
DESC_CHARS = 160

SortName = Literal["stars", "forks", "pushed", "created"]
Period = Literal["day", "week", "month", "daily", "weekly", "monthly"]  # the old tool said daily/weekly
_DAYS = {"day": 1, "daily": 1, "week": 7, "weekly": 7, "month": 30, "monthly": 30}


def not_found_suggest(name: str) -> dict:
    """Suggested search_repos call when a named repo is not in the database."""
    query = name.split("/")[-1].strip() or name.strip()
    return {"tool": "search_repos", "args": {"query": query[:200]}}


EXAMPLES = {
    "search_repos": "search_repos(query='vector database', language='rust')",
    "list_repos": "list_repos(sort='stars', language='go')",
    "get_repo": "get_repo(full_name='pallets/flask')",
    "get_readme_section": "get_readme_section(full_name='pallets/flask', query='install')",
    "find_similar": "find_similar(full_name='pallets/flask')",
    "compare_repos": "compare_repos(full_names=['pallets/flask', 'django/django'])",
    "count_repos": "count_repos(group_by='language', license_kind='permissive')",
    "facets": "facets(kind='topics', q='rag')",
    "trending": "trending(period='week', language='python')",
}
_FACET_NEXT = {"next": "Use a value as language= or topic= in search_repos or list_repos."}
NO_RESULTS = "No results. Try fewer or simpler words, or remove language, topic or min_stars."


def _next(repos: list[dict]) -> dict:
    """Name the obvious follow-up call, with a real repo filled in, for the model to copy."""
    if not repos:
        return {"hint": NO_RESULTS}
    r = repos[0]["repo"]
    return {"next": f"For details call get_repo(full_name='{r}'); for alternatives call "
                    f"find_similar(full_name='{r}')."}


def _clean_name(v):
    """A pasted GitHub link works as owner/repo."""
    if isinstance(v, str):
        v = v.strip().removeprefix("https://github.com/").removeprefix("http://github.com/")
        return v.removesuffix("/").removesuffix(".git")
    return v


RepoName = Annotated[str, BeforeValidator(_clean_name), Field(
    max_length=100, description="Exactly 'owner/repo', e.g. 'pallets/flask'. A GitHub link also works.")]


class _Filters(BaseModel):
    """The four filters a small model can reliably fill; the REST API keeps the full set."""
    language: str | None = Field(None, description="One language, e.g. 'go'.")
    topic: str | None = Field(None, description="One GitHub topic, e.g. 'langchain'. facets() lists valid ones.")
    license_kind: LicenseKind | None = Field(
        None, description="Use 'permissive' if the user wants to sell or build a product on it.")
    min_stars: int | None = Field(None, ge=0, description="Minimum stars.")

    def to_filters(self) -> rq.RepoFilters:
        return rq.RepoFilters(
            languages=[self.language] if self.language else [],
            topics=[self.topic] if self.topic else [],
            license_kinds=[self.license_kind] if self.license_kind else [],
            min_stars=self.min_stars,
        )


class SearchReposArgs(_Filters):
    query: str = Field(max_length=200, description="Keywords or a short phrase, e.g. 'vector database'.")
    limit: int = Field(10, ge=1, le=25)


class ListReposArgs(_Filters):
    sort: SortName = "stars"
    limit: int = Field(10, ge=1, le=25)


class SimilarArgs(BaseModel):
    full_name: RepoName
    limit: int = Field(10, ge=1, le=25)


class CompareArgs(BaseModel):
    full_names: list[RepoName] = Field(min_length=2, max_length=6, description="2 to 6 names, each exactly 'owner/repo'.")


class CountArgs(_Filters):
    group_by: Literal["language", "license_kind", "topic", "created_year"] = Field(
        description="What to group the matching repos by.")
    limit: int = Field(15, ge=1, le=30)


class GetRepoArgs(BaseModel):
    full_name: RepoName


class ReadmeArgs(BaseModel):
    full_name: RepoName
    query: str = Field(max_length=200, description="What to look for in the README, e.g. 'install'.")


class TrendingArgs(BaseModel):
    period: Period = Field("week", description="Star growth over the last day, week or month.")
    language: str | None = Field(None, description="One language, e.g. 'python'.")
    topic: str | None = Field(None, description="One GitHub topic.")
    limit: int = Field(10, ge=1, le=25)


class FacetsArgs(BaseModel):
    kind: Literal["languages", "topics", "licenses"] = Field("topics", description="Which values to list.")
    q: str | None = Field(None, max_length=100, description="Only values containing this text, e.g. 'rag'.")
    limit: int = Field(20, ge=1, le=50)


@dataclass
class Tool:
    name: str
    title: str
    description: str
    args: type[BaseModel]
    handler: Callable[[Any], dict]

    def schema(self) -> dict:
        return {"name": self.name, "title": self.title, "description": self.description,
                "input_schema": self.args.model_json_schema()}


def llm_repo(dto: dict) -> dict:
    """Compact form of a repo for a small LLM."""
    topics = (dto.get("topics") or [])[:3]
    out = {
        "repo": dto["full_name"], "stars": dto["stars"], "language": dto["language"],
        "license_kind": dto.get("license_kind"),
        "description": (dto["description"] or "")[:DESC_CHARS],
        "topics": topics, "similarity": dto.get("similarity"),
    }
    return {k: v for k, v in out.items() if v not in (None, [], "")}



class Toolbox:
    def __init__(self, db: ReadDb, settings: Settings):
        self.db = db
        self.settings = settings
        self.cache = None  # a ResponseCache, set by the web server (a lone stdio user needs none)
        self.tools: dict[str, Tool] = {t.name: t for t in self._build()}

    # ---- plumbing ----
    def meta(self) -> dict:
        return {"as_of": self.db.as_of}

    def stats(self) -> dict:
        if self.db.has_facts:
            row = self.db.one(
                "SELECT COUNT(*) AS repos, COALESCE(SUM(has_readme), 0) AS enriched FROM repo_facts"
            )
        else:
            row = self.db.one(
                f"SELECT COUNT(*) AS repos, COALESCE(SUM(readme IS NOT NULL), 0) AS enriched "
                f"FROM repos WHERE {VISIBLE}")
        return {"repos": row["repos"], "enriched": row["enriched"],
                "history_days": self.db.history_days(),
                "require_license": self.db.meta("require_license") != "0"}

    def schemas(self) -> list[dict]:
        return [t.schema() for t in self.tools.values()]

    def call(self, name: str, arguments: dict | None) -> dict:
        if self.cache is None:
            return self._call(name, arguments)
        version = self.cache.snapshot()
        hit = self.cache.get_tool(name, arguments)
        if hit is not None:
            return hit
        result = self._call(name, arguments)
        self.cache.put_tool(name, arguments, result, version)
        return result

    def _call(self, name: str, arguments: dict | None) -> dict:
        tool = self.tools.get(name)
        if tool is None:
            return {"error": f"unknown tool {name!r}", "tools": sorted(self.tools),
                    "hint": "Use one of these tool names exactly."}
        try:
            args = tool.args.model_validate(arguments or {})
        except ValidationError as e:
            bad = [{"field": ".".join(map(str, x["loc"])) or "arguments", "problem": x["msg"]}
                   for x in e.errors()[:3]]
            fix = "; ".join(f"{b['field']}: {b['problem']}" for b in bad)
            return {"error": "invalid arguments", "details": bad,
                    "hint": f"Fix: {fix}. Example: {EXAMPLES[name]}"}
        try:
            # one time limit for everything this call queries, in the MCP lane so slow analyses
            # never use up the web UI's query slot
            with self.db.budget(lane="mcp"):
                meta = self.meta()
                res = tool.handler(args)
            if "as_of" not in res:
                res["as_of"] = meta.get("as_of") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            return cap(res | meta)
        except DbError as e:
            return {
                "error": str(e),
                "as_of": self.db.as_of or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }

    # ---- tools ----
    def _build(self) -> list[Tool]:
        def tool(name: str, title: str, text: str, args, handler) -> Tool:
            return Tool(name, title, f"{text} Example: {EXAMPLES[name]}", args, handler)

        return [
            tool("search_repos", "Search repositories",
                 "Find projects by keywords. Use this first for any 'find or recommend a project' question.",
                 SearchReposArgs, self._search_repos),
            tool("list_repos", "List repositories",
                 "Top projects by stars, forks, last push or newest, when there are no keywords.",
                 ListReposArgs, self._list_repos),
            tool("get_repo", "Get repository details",
                 "Details of one repo: description, license, stars, README intro. Use after you know owner/repo.",
                 GetRepoArgs, self._get_repo),
            tool("get_readme_section", "Get README sections",
                 "The parts of one repo's README that answer a question, such as how to install it.",
                 ReadmeArgs, self._readme),
            tool("find_similar", "Find similar repositories",
                 "Alternatives to one repo. Use when asked for 'like X' or 'instead of X'.",
                 SimilarArgs, self._similar),
            tool("compare_repos", "Compare repositories",
                 "Compare 2 to 6 repos side by side. Use to choose between known repos.",
                 CompareArgs, self._compare),
            tool("count_repos", "Count repositories",
                 "How many repos there are, grouped by language, license kind, topic or year.",
                 CountArgs, self._count),
            tool("facets", "List filter values",
                 "List valid languages, topics or licenses, so you can use them as filters. q searches them.",
                 FacetsArgs, self._facets),
            tool("trending", "Trending repositories",
                 "Repos gaining the most stars in the last day, week or month. Use for 'what is hot'.",
                 TrendingArgs, self._trending),
        ]

    def _search_repos(self, a: SearchReposArgs) -> dict:
        hits = search(self.db, a.query, a.to_filters(), a.limit)
        repos = [llm_repo(h) for h in hits]
        return {"count": len(hits), "repos": repos} | _next(repos)

    def _list_repos(self, a: ListReposArgs) -> dict:
        res = rq.list_repos(self.db, a.to_filters(), a.sort, 1, a.limit)
        repos = [llm_repo(d) for d in res["items"]]
        return {"total_matching": res["total"], "repos": repos} | _next(repos)


    def _get_repo(self, a: GetRepoArgs) -> dict:
        d = rq.repo_detail(self.db, a.full_name, include_forks=False)
        if d is None:
            return {"error": f"{a.full_name} is not in the database. Check the spelling as "
                             "owner/repo, or call search_repos with the name.",
                    "suggest": not_found_suggest(a.full_name)}
        out = llm_repo(d) | {
            "license": d["license"] or "none (all rights reserved)", "forks": d["forks"],
            "pushed_at": d["pushed_at"], "homepage": d["homepage"], "github_url": d["github_url"],
            "open_issues": d["open_issues"], "topics": d["topics"] or None,
            "stars_gained_7d": d.get("gain_7d"),
            "readme_intro": (d["readme"] or "")[:README_INTRO_CHARS] or None,
        }
        out["license_note"] = KIND_NOTES[d["license_kind"]]
        if not d["has_readme"]:
            out["note"] = "no README stored for this repo yet"
        out["next"] = (f"For install or usage call get_readme_section(full_name='{d['full_name']}', "
                       "query='install').")
        return out

    def _similar(self, a: SimilarArgs) -> dict:
        res = similar(self.db, a.full_name, rq.RepoFilters(), a.limit)
        if res is None:
            return {"error": f"{a.full_name} is not in the database. Check the spelling as "
                             "owner/repo, or call search_repos with the name.",
                    "suggest": not_found_suggest(a.full_name)}
        repos = [llm_repo(d) for d in res["repos"]]
        out = {"to": a.full_name, "count": len(repos), "repos": repos}
        if not repos:
            out["hint"] = NO_RESULTS
        if res.get("note"):
            out["note"] = res["note"]
        return out

    def _compare(self, a: CompareArgs) -> dict:
        rows, missing = [], []
        now = datetime.now(UTC)
        for name in dict.fromkeys(a.full_names):
            d = rq.repo_detail(self.db, name, include_forks=False)
            if d is None:
                missing.append(name)
                continue
            pushed = d["pushed_at"]
            days = None
            if pushed:
                try:
                    when = datetime.fromisoformat(pushed)
                    days = (now - (when if when.tzinfo else when.replace(tzinfo=UTC))).days
                except ValueError:
                    days = None
            row = llm_repo(d) | {
                "forks": d["forks"], "forks_per_100_stars": round(100 * (d["forks"] or 0) / d["stars"], 1) if d["stars"] else None,
                "days_since_push": days, "open_issues": d["open_issues"],
                "license_note": KIND_NOTES[d["license_kind"]],
                "readme_intro": (d["readme"] or "")[:600] or None}
            rows.append(row)
        out: dict = {"repos": rows}
        if missing:
            out["missing"] = missing
        return out

    def _count(self, a: CountArgs) -> dict:
        res = rq.grouped_counts(self.db, a.to_filters(), a.group_by, a.limit)
        out = {"group_by": a.group_by} | res
        if a.group_by == "license_kind":
            out["notes"] = {g["value"]: KIND_NOTES[g["value"]] for g in res["groups"]}
        return out

    def _readme(self, a: ReadmeArgs) -> dict:
        row = self.db.one("SELECT ghr_id FROM repos WHERE lower(full_name) = lower(?) AND " + VISIBLE, (a.full_name,))
        if row is None:
            return {"error": f"{a.full_name} is not in the database. Check the spelling as "
                             "owner/repo, or call search_repos with the name.",
                    "suggest": not_found_suggest(a.full_name)}
        info = self.db.one("SELECT full_name, license FROM repos WHERE ghr_id = ?", (row["ghr_id"],))
        name = info["full_name"] if info else a.full_name
        secs = readme_sections(self.db, row["ghr_id"], a.query)
        return {"repo": name, "url": f"https://github.com/{name}#readme",
                "license": (info["license"] if info else None) or "none (all rights reserved)",
                "sections": secs or [], "note": None if secs else "no README",
                "notice": "Excerpts of third-party README text, capped; read the full README at the url."}

    def _trending(self, a: TrendingArgs) -> dict:
        days = _DAYS[a.period]
        f = _Filters(language=a.language, topic=a.topic).to_filters().model_copy(
            update={"min_gain": 1, "gain_days": days})
        res = rq.list_repos(self.db, f, f"gain_{days}d", 1, a.limit)
        out: dict = {"period": a.period,
                     "repos": [llm_repo(d) | {"stars_gained": d[f"gain_{days}d"]} for d in res["items"]]}
        if not res["items"]:
            out["note"] = (f"no star gains yet: the collector has {self.db.history_days()} "
                           "days of history")
            out["hint"] = NO_RESULTS + " Or try period='month'."
        else:
            out |= _next(out["repos"])
        return out


    def _facets(self, a: FacetsArgs) -> dict:
        q = (a.q or "").strip()
        if q and a.kind == "topics":
            return {"topics": rq.facet_values(self.db, rq.RepoFilters(), "topics", q, limit=a.limit)} | _FACET_NEXT
        vals = rq.facets(self.db, rq.RepoFilters(), topic_limit=a.limit)[a.kind]
        if q:
            vals = [x for x in vals if q.lower() in x["value"].lower()]
        return {a.kind: vals[:a.limit]} | _FACET_NEXT



def cap(result: dict, max_chars: int = MAX_CHARS) -> dict:
    """Drop trailing list items until the JSON fits (keeps ranking order)."""
    for key in ("repos", "sections"):
        items = result.get(key)
        if not isinstance(items, list):
            continue
        total = len(items)
        while len(json.dumps(result, default=str)) > max_chars and len(items) > 1:
            items.pop()
        if len(items) < total:
            result["truncated"] = f"showing {len(items)} of {total} results (size cap)"
    return result
