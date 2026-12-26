"""Build the daily/weekly/monthly trending lists from our own data and the official GitHub API.

Nothing is scraped. A list is made of:

* the tracked repos with the biggest measured star gain over the window (`repo_stats` snapshots),
* brand-new repos found by a GitHub search for that window (`created:>=<start> stars:>=<floor>`),
  which catches viral repos that are still below the indexing threshold or not tracked yet.

Search hits that qualify and reach `min_stars` are indexed; the others are kept only as rows in
`trending_repos` (the site shows them as unindexed links to GitHub). Every row's source is
"ossdex" (the server sets it; the table has no source column)."""

from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, timedelta

from ossdex_core.config import Settings
from ossdex_core.store import (
    cleanup_trending,
    now_iso,
    reject_reason,
    set_meta,
    stats_run_days,
    today_iso,
    touch_sync,
    upsert_repo,
    valid_gain_windows,
)

from .github import GitHub, GithubError

# since -> (window in days, minimum stars for the new-repo search)
WINDOWS: dict[str, tuple[int, int]] = {"daily": (1, 50), "weekly": (7, 200), "monthly": (30, 500)}
SINCES = tuple(WINDOWS)
LIST_SIZE = 50  # rows per list
SEARCH_TAKE = 25  # new-repo search hits considered per list

Log = Callable[[str], None]


@dataclass
class TrendingReport:
    day: str = ""
    windows: int = 0  # lists written
    searches: int = 0  # GitHub searches that succeeded
    search_errors: int = 0
    repos_stored: int = 0  # trending_repos rows written
    repos_upserted: int = 0  # search hits added to / refreshed in `repos`
    repos_unindexed: int = 0  # rows left out of `repos` (below the threshold or not qualifying)
    repos_skipped: dict[str, int] = field(default_factory=dict)  # dropped hits, by reason


def _measured_gainers(conn: sqlite3.Connection, days: int) -> list[dict]:
    """Visible repos ranked by stars gained over `days`. Snapshots are sparse (a row only when a
    repo's stars/forks changed, plus 30-day checkpoints), so each repo's current value is its
    latest row with day <= the latest snapshot day and its baseline is its latest row with
    day <= (latest - days). Repos with no baseline row yet are skipped. Works on dense data too."""
    latest = conn.execute("SELECT MAX(day) FROM repo_stats").fetchone()[0]
    if not latest:
        return []
    if days not in valid_gain_windows(stats_run_days(conn, latest), latest):
        return []  # the collector missed days in this window: growth would be overstated
    cutoff = (date.fromisoformat(latest) - timedelta(days=days)).isoformat()
    rows = conn.execute(
        "SELECT r.ghr_id, r.full_name, r.description, r.language, cur.stars AS stars, "
        "cur.forks AS forks, cur.stars - old.stars AS gain "
        "FROM repos r "
        "JOIN repo_stats cur ON cur.ghr_id = r.ghr_id AND cur.day = "
        "  (SELECT MAX(day) FROM repo_stats WHERE ghr_id = r.ghr_id AND day <= :latest) "
        "JOIN repo_stats old ON old.ghr_id = r.ghr_id AND old.day = "
        "  (SELECT MAX(day) FROM repo_stats WHERE ghr_id = r.ghr_id AND day <= :cutoff) "
        "WHERE r.enrich_status = 'ok' AND cur.stars > old.stars "
        "ORDER BY gain DESC, r.ghr_id LIMIT :n",
        {"latest": latest, "cutoff": cutoff, "n": LIST_SIZE},
    )
    return [
        {"ghr_id": r["ghr_id"], "full_name": r["full_name"], "description": r["description"],
         "language": r["language"], "stars": r["stars"], "forks": r["forks"], "gain": r["gain"]}
        for r in rows
    ]


def _search_new(gh: GitHub, conn: sqlite3.Connection, settings: Settings, report: TrendingReport,
                since: str, today: date, log: Log) -> list[dict]:
    """Brand-new repos for one window via the official search API; qualifying ones that reach
    the star threshold are indexed, the rest come back as plain rows."""
    days, floor = WINDOWS[since]
    q = f"created:>={(today - timedelta(days=days)).isoformat()} stars:>={floor} fork:true"
    try:
        nodes, _, _ = gh.search_page(q)
    except GithubError as e:
        report.search_errors += 1
        log(f"trending search ({since}) failed: {e}")
        return []
    report.searches += 1
    exclude = tuple(settings.exclude_topics)
    now, day = now_iso(), today_iso()
    out: list[dict] = []
    for node in nodes[:SEARCH_TAKE]:
        why = reject_reason(node, exclude, require_license=False)
        if why:
            report.repos_skipped[why] = report.repos_skipped.get(why, 0) + 1
            continue
        stars = node.get("stargazerCount") or 0
        indexable = stars >= settings.min_stars and not reject_reason(
            node, exclude, require_license=settings.require_license)
        if indexable:
            upsert_repo(conn, node, now=now, day=day)
            report.repos_upserted += 1
        else:
            report.repos_unindexed += 1
        out.append({
            "ghr_id": node.get("databaseId"), "full_name": node["nameWithOwner"],
            "description": node.get("description"),
            "language": (node.get("primaryLanguage") or {}).get("name"),
            "stars": stars, "forks": node.get("forkCount"), "gain": stars,  # new: all stars are gains
        })
    conn.commit()
    log(f"trending search ({since}): {len(out)} new repos")
    return out


def collect_trending(
    gh: GitHub,
    conn: sqlite3.Connection,
    settings: Settings,
    *,
    log: Log = lambda m: None,
) -> TrendingReport:
    """Write today's `trending_repos` rows for daily/weekly/monthly. A failed search only loses
    that window's new-repo part; a window with nothing to show keeps whatever rows it had."""
    day = today_iso()
    report = TrendingReport(day=day)
    cleanup_trending(conn)  # retired developer data out, rows past the retention window out
    today = date.fromisoformat(day)

    for since, (days, _) in WINDOWS.items():
        found = _search_new(gh, conn, settings, report, since, today, log)
        merged: dict[object, dict] = {}
        for item in [*_measured_gainers(conn, days), *found]:  # searched items win: gain = stars
            merged[item["ghr_id"] if item["ghr_id"] is not None else item["full_name"].lower()] = item
        ranked = sorted(merged.values(), key=lambda i: (-i["gain"], i["full_name"].lower()))
        ranked = ranked[:LIST_SIZE]
        if not ranked:
            continue
        conn.execute("DELETE FROM trending_repos WHERE day = ? AND since = ?", (day, since))
        conn.executemany(
            "INSERT INTO trending_repos (day, since, rank, full_name, ghr_id, description, language, "
            "stars, forks, stars_gained, built_by) VALUES (?,?,?,?,?,?,?,?,?,?,NULL)",
            [(day, since, n, i["full_name"], i["ghr_id"], i["description"], i["language"],
              i["stars"], i["forks"], i["gain"]) for n, i in enumerate(ranked, 1)],
        )
        conn.commit()
        report.windows += 1
        report.repos_stored += len(ranked)
        log(f"trending ({since}): {len(ranked)} repos")

    if report.windows:
        set_meta(conn, "trending_day", day)
        touch_sync(conn)
        conn.commit()
    return report
