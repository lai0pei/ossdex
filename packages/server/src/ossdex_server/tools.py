"""Tool registry for the MCP server (and shared by the API).

Tool docstrings (the `description` fields) are what the LLM reads, so they say when to use each
tool. Results are compact JSON with `as_of` and are capped to roughly 4k tokens.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from ossdex_core.config import Settings
from ossdex_core.licenses import KIND_NOTES
from pydantic import BaseModel, Field, ValidationError

from . import repo_query as rq
from .brief_tools import (
    AnalyzeForksArgs,
    ClassifyArtifactArgs,
    ClassifyGrowthArgs,
    CommercialLandscapeArgs,
    CompanyEventsArgs,
    EvaluateBriefArgs,
    LicenseAuditArgs,
    MaintainerHealthArgs,
    NameCollisionArgs,
    PackageAdoptionArgs,
    PlatformCompatArgs,
    RuntimeDepsArgs,
    SaasBaseToolArgs,
    analyze_forks,
    check_name_collision,
    classify_artifact,
    classify_growth,
    evaluate_brief,
    get_commercial_landscape,
    get_company_events,
    get_maintainer_health,
    get_package_adoption,
    get_runtime_dependencies,
    license_audit,
    not_found_suggest,
    platform_compat,
    saas_base_eval,
)
from .db import VISIBLE, DbError, ReadDb
from .search import readme_sections, search, similar

log = logging.getLogger("ossdex.tools")

MAX_CHARS = 14_000  # about 4k tokens
README_INTRO_CHARS = 1500

SortName = Literal["stars", "forks", "gain_1d", "gain_7d", "gain_30d", "pushed", "created", "oldest"]
_Filters = rq.RepoFilters


class SearchReposArgs(_Filters):
    query: str = Field(max_length=200, description="Natural-language or keyword query, e.g. 'AI agents built on langchain'.")
    limit: int = Field(10, ge=1, le=30)
    offset: int = Field(0, ge=0, le=200, description="Skip this many results (paging).")


class ListReposArgs(_Filters):
    sort: SortName = "stars"
    limit: int = Field(20, ge=1, le=50)
    offset: int = Field(0, ge=0, description="Skip this many results (paging).")


class SimilarArgs(_Filters):
    full_name: str = Field(max_length=100, description="owner/repo to find alternatives to, e.g. 'n8n-io/n8n'.")
    limit: int = Field(10, ge=1, le=30)


class CompareArgs(BaseModel):
    full_names: list[str] = Field(min_length=2, max_length=6, description="2-6 repos as owner/repo.")


class CountArgs(_Filters):
    group_by: Literal["language", "license_kind", "topic", "created_year", "pushed_year"] = Field(
        description="What to group the matching repos by.")
    limit: int = Field(30, ge=1, le=50)


class GetRepoArgs(BaseModel):
    full_name: str = Field(max_length=100, description="owner/repo, e.g. 'langchain-ai/langchain'.")


class ReadmeArgs(BaseModel):
    full_name: str = Field(max_length=100)
    query: str = Field(max_length=200, description="What to look for inside this repo's README.")


class RisingArgs(_Filters):
    days: Literal[1, 7, 30] = Field(
        1, description="Window the star gain is measured over (1 for daily, 7 for weekly, 30 for monthly)."
    )
    language: str | None = Field(None, description="Deprecated alias for languages=['...'].")
    limit: int = Field(20, ge=1, le=50)


class TrendingArgs(BaseModel):
    since: Literal["daily", "weekly", "monthly"] = Field("daily", description="Trending window on GitHub: daily, weekly or monthly.")
    kind: Literal["repos", "developers"] = Field("repos", description="Whether to return trending repositories or trending developers.")
    limit: int = Field(25, ge=1, le=50)


class NichesArgs(_Filters):
    days: Literal[1, 7, 30] = Field(7, description="Window the star gain is measured over.")
    min_repos: int = Field(5, ge=1, le=100, description="Ignore topics with fewer repos than this.")
    sort: Literal["growth", "momentum", "size"] = Field(
        "growth", description="growth: most stars gained in total; momentum: most gained per repo "
        "(small, fast topics); size: most total stars.")
    limit: int = Field(15, ge=1, le=40)


class OpportunityArgs(BaseModel):
    language: str | None = Field(None, description="Only this programming language, e.g. 'python'.")
    topic: str | None = Field(None, description="Only repos with this GitHub topic.")
    days: Literal[1, 7, 30] = Field(7, description="Window the star gain is measured over.")
    min_repos: int = Field(5, ge=1, le=100, description="Ignore topics with fewer repos than this.")
    limit: int = Field(5, ge=1, le=10, description="How many niches to report.")


class FacetsArgs(_Filters):
    kind: Literal["all", "languages", "topics", "licenses", "lists", "money"] = Field(
        "all", description="Which facet to return, or 'all'."
    )
    q: str | None = Field(
        None, max_length=100,
        description="Search substring across all topics, Awesome lists, or other facet values.",
    )
    limit: int = Field(40, ge=1, le=100, description="Maximum values per facet.")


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


_IDEA_HINT_RE = re.compile(
    r"\b(saas|startup|business|monetiz\w*|commercializ\w*)\b", re.IGNORECASE
)


def llm_repo(dto: dict) -> dict:
    """Compact, sourced form of a repo for an LLM."""
    out = {
        "repo": dto["full_name"], "language": dto["language"], "stars": dto["stars"],
        "forks": dto["forks"], "description": dto["description"], "topics": dto["topics"] or None,
        "license": dto["license"] or "none (all rights reserved)",
        "license_kind": dto.get("license_kind"), "homepage": dto.get("homepage"),
        "created_at": dto.get("created_at"), "pushed_at": dto["pushed_at"],
        "stars_gained_1d": dto.get("gain_1d"), "stars_gained_7d": dto.get("gain_7d"),
        "stars_gained_30d": dto.get("gain_30d"),
        "similarity": dto.get("similarity"),
        "snippet": dto.get("snippet"), "matched_by": dto.get("why"),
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
            return {"error": f"unknown tool {name!r}", "tools": sorted(self.tools)}
        try:
            args = tool.args.model_validate(arguments or {})
        except ValidationError as e:
            return {"error": "invalid arguments", "details": json.loads(e.json())[:5]}
        try:
            # one time limit for everything this call queries, in the MCP lane so slow analyses
            # never use up the web UI's query slot
            with self.db.budget(lane="mcp"):
                meta = self.meta()
                res = tool.handler(args)
            if "as_of" not in res:
                res["as_of"] = meta.get("as_of") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            if "data_coverage" not in res:
                res["data_coverage"] = "missing" if "error" in res else "complete"
            if "sources" not in res:
                res["sources"] = ["ossdex.db"]
            return cap(res | meta)
        except DbError as e:
            return {
                "error": str(e),
                "data_coverage": "missing",
                "as_of": self.db.as_of or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "sources": ["ossdex.db"],
            }

    # ---- tools ----
    def _build(self) -> list[Tool]:
        return [
            Tool("search_repos",
                 "Search repositories",
                 "Ranked open-source repositories matching keywords in README text, names, topics, "
                 "and descriptions, with stars, forks, recent star gains, and a README snippet. "
                 "Filters narrow the README search too, so combining a query with languages or "
                 "topics is precise. Use when the user asks to find or recommend projects for a "
                 "topic, problem, or idea. Not for exact structured browsing without a query (use "
                 "list_repos); to judge a repo as a business base, use evaluate_brief.",
                 SearchReposArgs, self._search_repos),
            Tool("list_repos",
                 "List repositories",
                 "Repositories matching structured filters, sorted by stars, forks, star gains, "
                 "push date, or age. Use when browsing by exact criteria without a text query "
                 "(e.g. 'top Go repos by stars', 'most forked Rust repos', 'repos pushed this month'). "
                 "Not for topic or concept search (use search_repos) or fast-growing repos (use get_rising).",
                 ListReposArgs, self._list_repos),
            Tool("get_repo",
                 "Get repository details",
                 "Full record of one repository: description, topics, license and commercial note, "
                 "stars, forks, open issues, star history, business hints, and a README intro. "
                 "Use when inspecting one named owner/repo. Not for comparing multiple repos "
                 "(use compare_repos); to judge a repo as a business base, use evaluate_brief.",
                 GetRepoArgs, self._get_repo),
            Tool("find_similar",
                 "Find similar repositories",
                 "Repositories closest to a named owner/repo by description and topics, accepting "
                 "the same filters as search_repos (e.g. languages, topics, license_kinds, pushed_after). "
                 "Use when the user asks for alternatives to a project or 'more like X'. "
                 "Not for side-by-side comparison of known repos (use compare_repos).",
                 SimilarArgs, self._similar),
            Tool("compare_repos",
                 "Compare repositories",
                 "Side-by-side comparison of 2 to 6 named repositories: stars, forks, recent gains, "
                 "license and commercial terms, age, push recency, open issues, homepage, and README intro. "
                 "Use when choosing between specific candidate repos. Not for discovering alternatives "
                 "(use find_similar).",
                 CompareArgs, self._compare),
            Tool("count_repos",
                 "Count repositories",
                 "Counts of matching repositories grouped by language, license kind, topic, or year, "
                 "with total and median stars. Use when sizing a niche or asking what is common under "
                 "a filter (e.g. 'which topics are big among permissive Go projects?'). "
                 "Not for listing individual repos (use list_repos).",
                 CountArgs, self._count),
            Tool("get_readme_section",
                 "Get README sections",
                 "Best-matching README sections of one repository for a specific question. "
                 "Use when drilling into how a project works, installs, configures, or what it depends on. "
                 "Not for repo overview metrics (use get_repo).",
                 ReadmeArgs, self._readme),
            Tool("get_rising",
                 "Get rising repositories",
                 "Repositories gaining the most stars over the last 1, 7, or 30 days from daily "
                 "snapshots, with full filter support. Use when asked what is growing fastest by "
                 "measured star gain across the index. Not for GitHub's own Trending page (use get_trending).",
                 RisingArgs, self._rising),
            Tool("get_trending",
                 "Get GitHub Trending",
                 "GitHub Trending repositories or developers (daily, weekly, or monthly) scraped from "
                 "github.com/trending. Use when asked what is on GitHub Trending today, this week, or "
                 "this month. Not for measured star growth across the whole index (use get_rising).",
                 TrendingArgs, self._trending),
            Tool("find_niches",
                 "Find growing niches",
                 "Topics ranked by how fast their repositories are gaining stars, with repo count, "
                 "total stars, gain per repo, maintained share, and top risers. Use when picking a "
                 "growing ecosystem or niche to specialise in or build for. Not for individual rising "
                 "repos (use get_rising).",
                 NichesArgs, self._niches),
            Tool("opportunity_report",
                 "Opportunity report",
                 "Fastest-growing niches paired with their top rising repos and business-model hints "
                 "(hosted cloud, enterprise, pricing, paid support, sponsors). Use when asked where to "
                 "earn money from open source, freelance, or find product gaps. Not for evaluating a "
                 "specific named repo (use evaluate_brief).",
                 OpportunityArgs, self._opportunity),
            Tool("facets",
                 "Get filter facets",
                 "Valid filter values (languages, topics, licenses, Awesome lists, business signals, "
                 "and trended count) with repo counts under the given filters. Use when checking valid "
                 "filter values before filtering, or pass q to search all topics or Awesome lists "
                 "beyond the top 40. Not for listing repos (use list_repos).",
                 FacetsArgs, self._facets),
            # ---- Brief Diagnostic & Evaluation Tools (P1-P5) ----
            # F1, F10
            Tool("classify_artifact",
                 "Classify repository artifact",
                 "Identifies what a repository actually is (app, library, sdk, framework, template, "
                 "cli, plugin, dataset, model, course, awesome_list) and which SaaS shapes fit. "
                 "Use when asked whether a repo is a deployable app or just a library/template. "
                 "Already included in evaluate_brief; call it alone only when the user asks about just this risk.",
                 ClassifyArtifactArgs, self._classify_artifact),
            # F2
            Tool("get_runtime_dependencies",
                 "Get runtime dependencies",
                 "External services, API credentials, and backends required or optional at runtime, "
                 "with a vendor lock-in risk rating. Use when asked about vendor lock-in or required "
                 "third-party services for a repo. Already included in evaluate_brief; call it alone "
                 "only when the user asks about just this risk.",
                 RuntimeDepsArgs, self._get_runtime_dependencies),
            # F3
            Tool("classify_growth",
                 "Classify star growth",
                 "Classifies a repository's star curve (launch_spike, sustained_growth, flat, "
                 "declining, revived) with peak/median daily gain, half-life, and 30-day projection. "
                 "Use when checking whether star growth is sustained or a decaying launch spike. "
                 "Already included in evaluate_brief; call it alone only when the user asks about just this risk.",
                 ClassifyGrowthArgs, self._classify_growth),
            # F3, F4
            Tool("get_package_adoption",
                 "Get package adoption",
                 "Package coordinates extracted from a repo's README across npm, PyPI, crates.io, "
                 "Go, Packagist, and Docker Hub. Use when checking real package distribution or "
                 "following up after evaluate_brief. Not for overall repo viability (use evaluate_brief).",
                 PackageAdoptionArgs, self._get_package_adoption),
            # F4
            Tool("analyze_forks",
                 "Analyze repository forks",
                 "Interprets fork counts to distinguish production customization from template copies, "
                 "contribution forks, or abandoned repos. Use when checking whether forks indicate "
                 "real deployments. Already included in evaluate_brief; call it alone only when the "
                 "user asks about just this risk.",
                 AnalyzeForksArgs, self._analyze_forks),
            # SLA / services supply chain risk
            Tool("get_maintainer_health",
                 "Get maintainer health",
                 "Maintainer risk rating, push recency, and org/commercial backing signals for a repo. "
                 "Use when checking supply-chain risk, whether a project is actively maintained, or "
                 "evaluating a services/SLA angle. Not for full product-brief vetting (use evaluate_brief).",
                 MaintainerHealthArgs, self._get_maintainer_health),
            # F5
            Tool("get_commercial_landscape",
                 "Get commercial landscape",
                 "Known paid offerings, managed services, and related vendors in a repo's category "
                 "with pricing model hints. Use when asked who already sells or hosts a project, or "
                 "after evaluate_brief. Not for finding open-source alternatives (use find_similar).",
                 CommercialLandscapeArgs, self._get_commercial_landscape),
            # F5
            Tool("get_company_events",
                 "Get company events",
                 "Funding links, archival/shutdown notices, and org events tied to a repository's "
                 "maintainers. Use when checking commercial backing or org history after evaluate_brief. "
                 "Not for overall license or technical vetting (use evaluate_brief).",
                 CompanyEventsArgs, self._get_company_events),
            # F6
            Tool("check_name_collision",
                 "Check name collision",
                 "Checks existing popular repositories for exact or close matches to a proposed "
                 "product name, with collision risk. Use when validating a product or brand name, "
                 "or after evaluate_brief. Not for searching repos by topic (use search_repos).",
                 NameCollisionArgs, self._check_name_collision),
            # F7
            Tool("license_audit",
                 "Audit repository license",
                 "Commercial license posture across the repo's own license, copyleft system binaries "
                 "(e.g. ffmpeg), and upstream vendor terms, with hosted SaaS and closed-distribution "
                 "verdicts. Use when asked whether a repo can legally be sold or hosted. Already "
                 "included in evaluate_brief; call it alone only when the user asks about just this risk.",
                 LicenseAuditArgs, self._license_audit),
            # F8
            Tool("platform_compat",
                 "Check platform compatibility",
                 "Hosting compatibility across serverless, PaaS, and container hosts (Vercel, "
                 "Cloudflare Workers, AWS Lambda, Fly.io, Render, Railway, Cloud Run, Docker/VPS), "
                 "flagging GPU, daemon, disk, and binary needs. Use when asked whether a repo will "
                 "run on a specific host. Already included in evaluate_brief; call it alone only when "
                 "the user asks about just this risk.",
                 PlatformCompatArgs, self._platform_compat),
            # Composite SaaS base
            Tool("saas_base",
                 "Evaluate SaaS base",
                 "Commercial packaging assessment (recommended shape, blockers, moat, COGS driver, "
                 "price anchor, and kill tests) anchored on a matching repo. Use when the user has a "
                 "free-text product idea without a chosen repo, or asks for the best open-source base "
                 "to start from. Not for judging one named repo or brief (use evaluate_brief).",
                 SaasBaseToolArgs, self._saas_base),
            # Composite end-to-end brief evaluation
            Tool("evaluate_brief",
                 "Evaluate product brief",
                 "Verdict (pursue / narrow / reject) on building a product or business on an "
                 "open-source repo, with fact-checked brief claims, scored commercial angles, kill "
                 "tests, and suggested follow-up calls. Use when the user shares a product idea or "
                 "brief, or asks whether to build, sell, host, or commercialise owner/repo. Runs "
                 "classify_artifact, get_runtime_dependencies, classify_growth, analyze_forks, "
                 "license_audit, and platform_compat itself, so call this first and the individual "
                 "checks only to drill into one risk.",
                 EvaluateBriefArgs, self._evaluate_brief),
        ]

    def _search_repos(self, a: SearchReposArgs) -> dict:
        hits = search(self.db, a.query, a.to_filters(), a.limit + a.offset)[a.offset:]
        out: dict = {"query": a.query, "count": len(hits), "repos": [llm_repo(h) for h in hits]}
        if _IDEA_HINT_RE.search(a.query):
            out["hint"] = (
                "Evaluating a product idea or business base? Use evaluate_brief for a named "
                "owner/repo or saas_base for a free-text idea."
            )
        return out

    def _list_repos(self, a: ListReposArgs) -> dict:
        f = a.to_filters()
        res = rq.list_repos(self.db, f, a.sort, 1, a.limit, offset=a.offset)
        out = {"total_matching": res["total"], "repos": [llm_repo(d) for d in res["items"]]}
        if a.sort.startswith("gain_") or f.min_gain is not None:
            out["history_days"] = self.db.history_days()
        return out

    def _get_repo(self, a: GetRepoArgs) -> dict:
        d = rq.repo_detail(self.db, a.full_name)
        if d is None:
            return {"error": f"{a.full_name} is not in the database",
                    "suggest": not_found_suggest(a.full_name)}
        out = llm_repo(d) | {
            "homepage": d["homepage"], "github_url": d["github_url"],
            "open_issues": d["open_issues"],
            "readme_intro": (d["readme"] or "")[:README_INTRO_CHARS] or None,
            "star_history": d["history"][-30:] or None,
        }
        if d.get("lists"):
            out["lists"] = d["lists"]
        if d.get("papers"):
            out["papers"] = d["papers"]
        if d.get("money"):
            out["business_hints"] = d["money"]["signals"]
            out["funding_links"] = [x["url"] for x in d["money"]["funding"] if x.get("url")]
        out["license_note"] = KIND_NOTES[d["license_kind"]]
        if not d["has_readme"]:
            out["note"] = "no README stored for this repo yet"
        return out

    def _similar(self, a: SimilarArgs) -> dict:
        res = similar(self.db, a.full_name, a.to_filters(), a.limit)
        if res is None:
            return {"error": f"{a.full_name} is not in the database",
                    "suggest": not_found_suggest(a.full_name)}
        out = {"to": a.full_name, "count": len(res["repos"]),
               "repos": [llm_repo(d) for d in res["repos"]]}
        if res.get("note"):
            out["note"] = res["note"]
        return out

    def _compare(self, a: CompareArgs) -> dict:
        rows, missing = [], []
        now = datetime.now(UTC)
        for name in dict.fromkeys(a.full_names):
            d = rq.repo_detail(self.db, name)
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
                "forks_per_100_stars": round(100 * (d["forks"] or 0) / d["stars"], 1) if d["stars"] else None,
                "days_since_push": days, "open_issues": d["open_issues"],
                "license_note": KIND_NOTES[d["license_kind"]],
                "readme_intro": (d["readme"] or "")[:600] or None}
            if d.get("lists"):
                row["lists"] = d["lists"]
            if d.get("papers"):
                row["papers"] = d["papers"]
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
        row = self.db.one("SELECT ghr_id FROM repos WHERE lower(full_name) = lower(?)", (a.full_name,))
        if row is None:
            return {"error": f"{a.full_name} is not in the database",
                    "suggest": not_found_suggest(a.full_name)}
        secs = readme_sections(self.db, row["ghr_id"], a.query)
        return {"repo": a.full_name, "sections": secs or [], "note": None if secs else "no README"}

    def _rising(self, a: RisingArgs) -> dict:
        langs = list(a.languages)
        if a.language and a.language.lower() not in {x.lower() for x in langs}:
            langs.append(a.language)
        f = a.to_filters().model_copy(
            update={"languages": langs, "min_gain": max(a.min_gain or 1, 1), "gain_days": a.days}
        )
        res = rq.list_repos(self.db, f, f"gain_{a.days}d", 1, a.limit)
        out = {"window_days": a.days, "history_days": self.db.history_days(),
               "repos": [llm_repo(d) for d in res["items"]]}
        if not res["items"]:
            out["note"] = (f"no {a.days}-day star gains yet: the collector has "
                           f"{out['history_days']} days of history")
        return out

    def _trending(self, a: TrendingArgs) -> dict:
        res = rq.trending(self.db, a.since, a.kind, a.limit)
        if a.kind == "repos":
            repos = []
            for item in res["items"]:
                row = llm_repo(item) | {
                    "rank": item["rank"],
                    "stars_gained": item["stars_gained"],
                    "indexed": item["indexed"],
                }
                if item.get("built_by"):
                    row["built_by"] = item["built_by"]
                repos.append(row)
            out: dict = {"day": res["day"], "since": res["since"], "kind": res["kind"], "repos": repos}
        else:
            devs = [
                {
                    k: v
                    for k, v in {
                        "rank": d["rank"],
                        "login": d["login"],
                        "name": d["name"],
                        "url": d["url"],
                        "popular_repo": d["popular_repo"],
                        "popular_repo_desc": d["popular_repo_desc"],
                        "popular_repo_indexed": d["popular_repo_indexed"],
                    }.items()
                    if v not in (None, "")
                }
                for d in res["items"]
            ]
            out = {"day": res["day"], "since": res["since"], "kind": res["kind"], "developers": devs}
        if not res["items"]:
            out["note"] = "no GitHub Trending data collected yet"
        return out

    def _niches(self, a: NichesArgs) -> dict:
        return rq.niches(self.db, a.to_filters(), a.days, a.min_repos, a.sort, a.limit)

    def _opportunity(self, a: OpportunityArgs) -> dict:
        base = rq.RepoFilters(languages=[a.language] if a.language else [],
                              topics=[a.topic] if a.topic else [], licensed_only=True)
        found = rq.niches(self.db, base, a.days, a.min_repos, "growth", a.limit)
        out_niches = []
        for n in found["niches"]:
            f = base.model_copy(update={"topics": [*base.topics, n["topic"]]})
            top = rq.list_repos(self.db, f, f"gain_{a.days}d", 1, 3)["items"]
            ids = [r["ghr_id"] for r in top]
            money = rq.money_for(self.db, ids)
            rising = []
            for r in top:
                item = {"repo": r["full_name"], "stars": r["stars"],
                        "gain": r[f"gain_{a.days}d"], "description": r["description"]}
                if r["ghr_id"] in money:
                    item["business_hints"] = money[r["ghr_id"]]["signals"]
                rising.append(item)
            out_niches.append({k: n[k] for k in ("topic", "repos", "total_stars", "gain",
                                                  "gain_per_repo", "median_gain", "top_share",
                                                  "active_pct")} | {"rising": rising})
        out = {"window_days": found["window_days"], "history_days": found["history_days"],
               "niches": out_niches,
               "how_to_read": "Fast growth with few repos is room to specialise. Business hints "
                              "(hosted_cloud, enterprise, pricing, support_consulting, sponsors) mean "
                              "companies already pay for services around the project: those are your "
                              "freelance clients."}
        if found.get("note"):
            out["note"] = found["note"]
        return out

    def _facets(self, a: FacetsArgs) -> dict:
        filters = a.to_filters()
        q = a.q.strip() if a.q else ""
        if q and a.kind in ("topics", "lists"):
            return {a.kind: rq.facet_values(self.db, filters, a.kind, q, limit=a.limit)}
        f = rq.facets(self.db, filters, topic_limit=a.limit)
        if q:
            q_low = q.lower()
            if a.kind == "all":
                return {
                    "languages": [x for x in f["languages"] if q_low in x["value"].lower()][:a.limit],
                    "topics": rq.facet_values(self.db, filters, "topics", q, limit=a.limit),
                    "licenses": [x for x in f["licenses"] if q_low in x["value"].lower()][:a.limit],
                    "lists": rq.facet_values(self.db, filters, "lists", q, limit=a.limit),
                    "money": [x for x in f.get("money", []) if q_low in x["value"].lower()][:a.limit],
                    "trended": f.get("trended", 0),
                }
            return {a.kind: [x for x in f.get(a.kind, []) if q_low in x["value"].lower()][:a.limit]}
        if a.kind != "all":
            return {a.kind: f.get(a.kind, [])[:a.limit]}
        return {
            "languages": f["languages"][:a.limit],
            "topics": f["topics"][:a.limit],
            "licenses": f["licenses"][:min(a.limit, 40)],
            "lists": f.get("lists", [])[:a.limit],
            "money": f.get("money", []),
            "trended": f.get("trended", 0),
        }

    def _classify_artifact(self, a: ClassifyArtifactArgs) -> dict:
        return classify_artifact(self.db, a.full_name)

    def _get_runtime_dependencies(self, a: RuntimeDepsArgs) -> dict:
        return get_runtime_dependencies(self.db, a.full_name)

    def _classify_growth(self, a: ClassifyGrowthArgs) -> dict:
        return classify_growth(self.db, a.full_name, a.days)

    def _get_package_adoption(self, a: PackageAdoptionArgs) -> dict:
        return get_package_adoption(self.db, a.full_name)

    def _analyze_forks(self, a: AnalyzeForksArgs) -> dict:
        return analyze_forks(self.db, a.full_name, a.sample_size)

    def _get_maintainer_health(self, a: MaintainerHealthArgs) -> dict:
        return get_maintainer_health(self.db, a.full_name, a.months)

    def _get_commercial_landscape(self, a: CommercialLandscapeArgs) -> dict:
        return get_commercial_landscape(self.db, a.full_name, a.category, a.limit)

    def _get_company_events(self, a: CompanyEventsArgs) -> dict:
        return get_company_events(self.db, a.full_name)

    def _check_name_collision(self, a: NameCollisionArgs) -> dict:
        return check_name_collision(self.db, a.name, a.category)

    def _license_audit(self, a: LicenseAuditArgs) -> dict:
        return license_audit(self.db, a.full_name)

    def _platform_compat(self, a: PlatformCompatArgs) -> dict:
        return platform_compat(self.db, a.full_name, a.platforms)

    def _saas_base(self, a: SaasBaseToolArgs) -> dict:
        return saas_base_eval(self.db, a.idea, a.language)

    def _evaluate_brief(self, a: EvaluateBriefArgs) -> dict:
        return evaluate_brief(self.db, a.full_name, a.angles, a.brief_claims)


def cap(result: dict, max_chars: int = MAX_CHARS) -> dict:
    """Drop trailing list items until the JSON fits (keeps ranking order)."""
    for key in ("repos", "developers", "sections"):
        items = result.get(key)
        if not isinstance(items, list):
            continue
        total = len(items)
        while len(json.dumps(result, default=str)) > max_chars and len(items) > 1:
            items.pop()
        if len(items) < total:
            result["truncated"] = f"showing {len(items)} of {total} results (size cap)"
    return result
