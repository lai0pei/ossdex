"""Structured queries over ossdex.db: the filtered list, facets and the repo detail page.

Every query hides repos that are not visible (`gone`, `filtered`, `below` the star threshold).
Language is always compared lowercased (the DB holds mixed casings). Star growth over 7 or 30 days
is today's stars minus the closest snapshot at least that many days older than the newest snapshot;
it is NULL until the collector has run for that long.
"""

from __future__ import annotations

import heapq
import json
import random
import statistics
import threading
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Literal

from ossdex_core.licenses import LicenseKind, ids_for, known_ids, license_kind
from ossdex_core.store import TRENDING_KEEP_DAYS
from pydantic import BaseModel, Field

from .db import ENRICHED, VISIBLE, QueryTimeout, ReadDb, window_ok
from .repo_types import classify_repo_type

Sort = Literal["relevance", "stars", "forks", "gain_1d", "gain_7d", "gain_30d", "pushed", "created", "oldest"]
SORTS = ("relevance", "stars", "forks", "gain_1d", "gain_7d", "gain_30d", "pushed", "created", "oldest")
GainDays = Literal[1, 7, 30]
TrendingSince = Literal["daily", "weekly", "monthly"]


class RepoFilters(BaseModel):
    languages: list[str] = Field(default_factory=list, max_length=50, description="Programming languages, e.g. ['go']. Case-insensitive.")
    topics: list[str] = Field(default_factory=list, max_length=50, description="GitHub topics the repo must have, e.g. ['langchain']. Use facets() to see valid ones.")
    licenses: list[str] = Field(default_factory=list, max_length=50, description="Exact licenses (SPDX ids), e.g. ['mit', 'apache-2.0']. See facets() for the ones present.")
    license_kinds: list[LicenseKind] = Field(default_factory=list, description="Any of these license kinds. For a commercial/closed product or a SaaS use ['permissive'] (add 'weak_copyleft' with a caveat); 'network_copyleft' is AGPL; 'other' is unclassified or source-available.")
    min_stars: int | None = Field(None, description="Minimum GitHub stars.")
    max_stars: int | None = Field(None, description="Maximum GitHub stars (find less famous projects).")
    min_forks: int | None = Field(None, description="Minimum forks. Many forks means many people run and customize the project.")
    max_forks: int | None = Field(None, description="Maximum forks (find projects with fewer forks).")
    created_after: date | None = Field(None, description="Only repos created on/after this date (YYYY-MM-DD).")
    pushed_after: date | None = Field(None, description="Only repos pushed to on/after this date (YYYY-MM-DD), i.e. still maintained.")
    pushed_before: date | None = Field(None, description="Only repos last pushed to before this date (YYYY-MM-DD), i.e. stale or abandoned.")
    with_readme: bool = Field(False, description="Only repos whose README is stored. Nearly all have one once collected, so leave this off unless you need README content.")
    licensed_only: bool = Field(False, description="Only repos with a license. Set it for open-source or commercial-use questions: a repo without one is all rights reserved.")
    min_gain: int | None = Field(None, description="Stars gained over `gain_days` must be at least this (rising repos). Needs a few days of collected history.")
    gain_days: GainDays = Field(7, description="Window for min_gain (1 for daily, 7 for weekly, 30 for monthly).")
    names: list[str] = Field(default_factory=list, max_length=50, description="Restrict to these owner/repo names.")
    owner: str = Field("", max_length=100, description="Only repos of this GitHub user or organization, e.g. 'laravel'. Case-insensitive.")
    in_lists: list[str] = Field(default_factory=list, max_length=50, description="Only repos listed in any of these Awesome lists (owner/repo of the list, e.g. ['vinta/awesome-python']). Use facets() 'lists' to see the ones present.")
    money: list[str] = Field(default_factory=list, max_length=50, description="Only repos with any of these business-model hints: hosted_cloud, enterprise, pricing, support_consulting (from the README) or sponsors (lists funding links). They show companies already pay for services around the project. See facets() 'money'.")
    mentions_paper: bool = Field(False, description="Only repos whose README links to an arXiv paper. This means the README mentions a paper, not that the repo implements it.")
    trended: bool = Field(False, description="Only repos that appeared in the trending list (any of daily, weekly or monthly) in the last 30 days.")

    def to_filters(self) -> RepoFilters:
        return RepoFilters(**{k: getattr(self, k) for k in RepoFilters.model_fields})


def fill_daily(points: list[tuple[str, object]], last_day: str | None) -> list[tuple[str, object]]:
    """Expand sparse `repo_stats` rows (a row only when stars/forks changed, or as a 30-day
    checkpoint) to one point per day by carrying each value forward until the next row, and from
    the last row to `last_day`. A dense series (one row per day, ending on `last_day`) comes back
    unchanged, so old databases behave exactly as before."""
    if not points:
        return points
    out: list[tuple[str, object]] = []
    one = timedelta(days=1)
    for i, (day, val) in enumerate(points):
        out.append((day, val))
        nxt = points[i + 1][0] if i + 1 < len(points) else (last_day or day)
        try:
            cur = date.fromisoformat(day) + one
            end = date.fromisoformat(nxt)
        except ValueError:
            continue
        while cur < end or (i + 1 == len(points) and cur <= end):
            out.append((cur.isoformat(), val))
            cur += one
    return out


def gain_expr(days: int) -> str:
    """SQL for the stars a repo gained over `days` days; one `?` (the newest snapshot day)."""
    return (f"(r.stars - (SELECT s.stars FROM repo_stats s WHERE s.ghr_id = r.ghr_id "
            f"AND s.day <= date(?, '-{int(days)} days') ORDER BY s.day DESC LIMIT 1))")


@dataclass(frozen=True)
class GainSnapshot:
    """All visible repos pre-sorted by `gain_{days}d DESC NULLS LAST, stars DESC, ghr_id`,
    plus a map of non-null gains for O(1) lookup and `min_gain` filtering."""

    ranked: tuple[int, ...]
    gains: dict[int, int]


def _gain_snapshot_sql(days: int, *, use_facts: bool = False) -> str:
    """Covering-index SQL that computes all visible repos' gains without reading the wide `repos`
    table (avoiding `readme` overflow pages when checking `enrich_status`)."""
    if use_facts:
        return (
            "SELECT r.ghr_id, "
            "(r.stars - (SELECT s.stars FROM repo_stats s "
            f"WHERE s.ghr_id = r.ghr_id AND s.day <= date(?, '-{int(days)} days') "
            "ORDER BY s.day DESC LIMIT 1)) AS g "
            "FROM repo_facts r "
            "ORDER BY g DESC NULLS LAST, r.stars DESC, r.ghr_id"
        )
    return (
        f"WITH vis AS (SELECT ghr_id FROM repos WHERE {VISIBLE}), "
        "st AS MATERIALIZED (SELECT ghr_id, stars FROM repos) "
        "SELECT st.ghr_id, "
        "(st.stars - (SELECT s.stars FROM repo_stats s "
        f"WHERE s.ghr_id = st.ghr_id AND s.day <= date(?, '-{int(days)} days') "
        "ORDER BY s.day DESC LIMIT 1)) AS g "
        "FROM st "
        "WHERE st.ghr_id IN (SELECT ghr_id FROM vis) "
        "ORDER BY g DESC NULLS LAST, st.stars DESC, st.ghr_id"
    )


def gain_snapshot(db: ReadDb, days: int, *, cached_only: bool = False) -> GainSnapshot | None:
    """Return the cached `GainSnapshot` for `days`, building it via covering indexes if needed.
    Returns `None` when `repo_stats` has no snapshots yet (or when `cached_only=True` on a miss)."""
    version = db.data_version()
    cached = db.get_gain_cache(version, days)
    if cached is not None:
        return cached
    if cached_only:
        return None
    anchor = db.latest_day()
    if anchor is None:
        return None
    with _one_build(db._gain_build_lock, db):  # concurrent cold callers share one build
        cached = db.get_gain_cache(version, days)
        if cached is not None:
            return cached
        # A window with a collector gap in it has no trustworthy baseline: a date before all history
        # makes every gain NULL, so the repos rank by stars only.
        rows = db.query(_gain_snapshot_sql(days, use_facts=db.has_facts),
                        (anchor if window_ok(anchor, days) else "0001-01-01",))
        snap = GainSnapshot(
            ranked=tuple(r[0] for r in rows),
            gains={r[0]: r[1] for r in rows if r[1] is not None},
        )
        if db.data_version() == version:
            db.set_gain_cache(version, days, snap)
        return snap


@contextmanager
def _one_build(lock: threading.Lock, db: ReadDb):
    """Hold `lock` while building a cache entry. A waiter gives up when its request budget runs
    out (the query timeout if it has none) rather than sit behind a long warmup build."""
    wait = db.time_left()
    if wait is None:
        wait = db.query_timeout if db.query_timeout else -1
    if not lock.acquire(timeout=wait):
        raise QueryTimeout("server busy: a cache is still being built")
    try:
        yield
    finally:
        lock.release()


def _gain_days(sort: str) -> int | None:
    if sort == "gain_1d":
        return 1
    if sort == "gain_7d":
        return 7
    if sort == "gain_30d":
        return 30
    return None


_TRENDED_EXISTS = (
    "EXISTS (SELECT 1 FROM trending_repos tr WHERE tr.ghr_id = r.ghr_id "
    f"AND tr.day >= date((SELECT MAX(day) FROM trending_repos), '-{int(TRENDING_KEEP_DAYS)} days'))"
)


def where_clause(
    f: RepoFilters,
    anchor: str | None = None,
    *,
    include_visible: bool = True,
    use_facts: bool = False,
) -> tuple[str, list]:
    """WHERE fragment over `repos r` (or `repo_facts r` when `use_facts=True`).
    Hides non-visible repos when `include_visible` is True (already implied by `repo_facts`).
    `anchor` is the newest snapshot day, needed only for the growth filter."""
    parts, params = ([f"{VISIBLE}"] if (include_visible and not use_facts) else []), []
    if f.languages:
        col = "r.language" if use_facts else "lower(r.language)"
        parts.append(f"{col} IN ({','.join('?' * len(f.languages))})")
        params += [x.lower() for x in f.languages]
    for t in f.topics:
        if use_facts:
            parts.append("r.ghr_id IN (SELECT ghr_id FROM repo_topics WHERE topic = ?)")
        else:
            parts.append("EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.topics) "
                         "THEN r.topics ELSE '[]' END) WHERE lower(value) = ?)")
        params.append(t.lower())
    lic_col = "r.license_lower" if use_facts else "lower(r.license)"
    if f.licenses:
        parts.append(f"{lic_col} IN ({','.join('?' * len(f.licenses))})")
        params += [x.lower() for x in f.licenses]
    if f.license_kinds:
        ors, kparams = [], []
        for kind in dict.fromkeys(f.license_kinds):
            if kind == "none":
                ors.append("r.license_lower IS NULL" if use_facts else "r.license IS NULL")
            elif kind == "other":
                known = known_ids()
                not_null = "r.license_lower IS NOT NULL" if use_facts else "r.license IS NOT NULL"
                ors.append(f"({not_null} AND {lic_col} NOT IN ({','.join('?' * len(known))}))")
                kparams += known
            else:
                ids = ids_for(kind)
                ors.append(f"{lic_col} IN ({','.join('?' * len(ids))})")
                kparams += ids
        parts.append("(" + " OR ".join(ors) + ")")
        params += kparams
    if f.min_stars is not None:
        parts.append("r.stars >= ?")
        params.append(f.min_stars)
    if f.max_stars is not None:
        parts.append("r.stars <= ?")
        params.append(f.max_stars)
    if f.min_forks is not None:
        parts.append("r.forks >= ?")
        params.append(f.min_forks)
    if f.max_forks is not None:
        parts.append("r.forks <= ?")
        params.append(f.max_forks)
    if f.created_after:
        parts.append("r.created_at >= ?")
        params.append(f.created_after.isoformat())
    if f.pushed_after:
        parts.append("r.pushed_at >= ?")
        params.append(f.pushed_after.isoformat())
    if f.pushed_before:
        parts.append("r.pushed_at < ?")
        params.append(f.pushed_before.isoformat())
    if f.with_readme:
        parts.append("r.has_readme = 1" if use_facts else f"{ENRICHED}")
    if f.licensed_only:
        parts.append("r.license_lower IS NOT NULL" if use_facts else "r.license IS NOT NULL")
    if f.min_gain is not None:
        if anchor is None or not window_ok(anchor, f.gain_days):
            parts.append("0 = 1")  # no snapshots (or a gap in this window): no measurable gain
        else:
            parts.append(f"{gain_expr(f.gain_days)} >= ?")
            params += [anchor, f.min_gain]
    if f.names:
        col = "r.full_name_lower" if use_facts else "lower(r.full_name)"
        parts.append(f"{col} IN ({','.join('?' * len(f.names))})")
        params += [x.lower() for x in f.names]
    if f.owner:
        col = "r.full_name_lower" if use_facts else "lower(r.full_name)"
        # Every "owner/..." name sorts between "owner/" and "owner0" ("0" follows "/"), so the name index applies.
        parts.append(f"({col} >= ? AND {col} < ?)")
        params += [f"{f.owner.lower()}/", f"{f.owner.lower()}0"]
    if f.in_lists:
        parts.append("EXISTS (SELECT 1 FROM repo_lists rl JOIN repos l ON l.ghr_id = rl.list_id "
                     f"WHERE rl.ghr_id = r.ghr_id AND lower(l.full_name) IN ({','.join('?' * len(f.in_lists))}))")
        params += [x.lower() for x in f.in_lists]
    if f.mentions_paper:
        parts.append("EXISTS (SELECT 1 FROM repo_papers rp WHERE rp.ghr_id = r.ghr_id)")
    if f.trended:
        parts.append(_TRENDED_EXISTS)
    if f.money:
        uniq = list(dict.fromkeys(f.money))
        if use_facts:
            parts.append("EXISTS (SELECT 1 FROM repo_signals rs WHERE rs.ghr_id = r.ghr_id "
                         f"AND rs.signal IN ({','.join('?' * len(uniq))}))")
            params += uniq
        else:
            ors = []
            for m in uniq:
                if m == "sponsors":
                    ors.append("EXISTS (SELECT 1 FROM repo_money m WHERE m.ghr_id = r.ghr_id "
                               "AND COALESCE(m.funding, '[]') NOT IN ('', '[]'))")
                else:
                    ors.append("EXISTS (SELECT 1 FROM repo_money m, json_each(CASE WHEN "
                               "json_valid(m.signals) THEN m.signals ELSE '[]' END) j "
                               "WHERE m.ghr_id = r.ghr_id AND j.value = ?)")
                    params.append(m)
            parts.append("(" + " OR ".join(ors) + ")")
    return (" AND ".join(parts) if parts else "1 = 1"), params


def matching_ids(db: ReadDb, f: RepoFilters) -> set[int] | frozenset[int]:
    use_facts = db.has_facts
    table = "repo_facts" if use_facts else "repos"
    if f.min_gain is not None:
        snap = gain_snapshot(db, f.gain_days)
        if snap is None:
            return set()
        gain_ok = {gid for gid, g in snap.gains.items() if g >= f.min_gain}
        if not gain_ok:
            return set()
        where, params = where_clause(
            f.model_copy(update={"min_gain": None}), include_visible=False, use_facts=use_facts,
        )
        if where == "1 = 1":
            return gain_ok
        return gain_ok & {r[0] for r in db.query(f"SELECT r.ghr_id FROM {table} r WHERE {where}", params)}
    where, params = where_clause(f, use_facts=use_facts)
    if not params and where == ("1 = 1" if use_facts else VISIBLE):
        return db.visible_ids()
    return {r[0] for r in db.query(f"SELECT r.ghr_id FROM {table} r WHERE {where}", params)}


def _order_by(sort: str, anchor: str | None) -> tuple[str, list]:
    # SQLite DESC already puts NULLs last; omitting `NULLS LAST` lets SQLite satisfy ORDER BY
    # directly from the `repo_facts_*` covering indexes instead of a full-table temp sort.
    if sort in ("forks", "pushed", "created"):
        col = {"forks": "r.forks", "pushed": "r.pushed_at", "created": "r.created_at"}[sort]
        return f"{col} DESC, r.stars DESC, r.ghr_id", []
    if sort == "oldest":
        return "r.created_at ASC NULLS LAST, r.stars DESC, r.ghr_id", []
    days = _gain_days(sort)
    if days is not None:
        if window_ok(anchor, days):
            return f"{gain_expr(days)} DESC NULLS LAST, r.stars DESC, r.ghr_id", [anchor]
        return "r.stars DESC, r.ghr_id", []
    return "r.stars DESC, r.ghr_id", []


def _topics(raw: str | None) -> list[str]:
    try:
        v = json.loads(raw) if raw else []
    except ValueError:
        return []
    return [t for t in v if isinstance(t, str)] if isinstance(v, list) else []


REPO_COLS = ("r.ghr_id, r.full_name, r.url, r.description, r.language, r.topics, r.stars, r.forks, "
             "r.license, r.homepage, r.open_issues, r.pushed_at, r.created_at, "
             "(r.readme IS NOT NULL) AS has_readme")


def _select_cols(
    anchor: str | None, *, skip_gains: frozenset[int] = frozenset()
) -> tuple[str, list]:
    cols, params = [REPO_COLS], []
    for days in (1, 7, 30):
        if days not in skip_gains and window_ok(anchor, days):
            cols.append(f"{gain_expr(days)} AS g{days}")
            params.append(anchor)
        else:
            cols.append(f"NULL AS g{days}")
    return ", ".join(cols), params


def rows_to_dtos(rows) -> list[dict]:
    """Repo rows -> list DTOs."""
    return [{
        "ghr_id": r["ghr_id"], "full_name": r["full_name"], "url": r["url"],
        "description": r["description"], "language": r["language"],
        "topics": _topics(r["topics"]), "stars": r["stars"], "forks": r["forks"],
        "license": r["license"], "license_kind": license_kind(r["license"]),
        "homepage": r["homepage"], "open_issues": r["open_issues"],
        "pushed_at": r["pushed_at"], "created_at": r["created_at"],
        "has_readme": bool(r["has_readme"]), "gain_1d": r["g1"], "gain_7d": r["g7"], "gain_30d": r["g30"],
    } for r in rows]


def enrich_dtos(db: ReadDb, dtos: list[dict]) -> list[dict]:
    """Batch-attach sparkline points, business signals, lists/papers count to repo DTOs."""
    if not dtos:
        return dtos

    gids = [r["ghr_id"] for r in dtos if "ghr_id" in r]
    if not gids:
        return dtos

    marks = ",".join("?" * len(gids))

    # 1. Sparkline points: recent star history per repo (up to 14 latest snapshots)
    sparklines: dict[int, list[int]] = {gid: [] for gid in gids}
    rows = db.query(
        f"SELECT ghr_id, day, stars FROM repo_stats WHERE ghr_id IN ({marks}) "
        "AND stars IS NOT NULL ORDER BY ghr_id, day ASC",
        gids,
    )
    series: dict[int, list[tuple[str, object]]] = {gid: [] for gid in gids}
    for r in rows:
        series[r["ghr_id"]].append((r["day"], r["stars"]))
    sparse, last_day = db.sparse_stats, db.latest_day()
    for gid, pts in series.items():
        # sparse snapshots (rows only on change) are carried forward to one point per day
        sparklines[gid] = [v for _, v in (fill_daily(pts, last_day) if sparse else pts)]
    # Cap to the latest 14 points
    for gid in sparklines:
        if len(sparklines[gid]) > 14:
            sparklines[gid] = sparklines[gid][-14:]

    # 2. Money signals
    money_map = money_for(db, gids) if db.has_money else {}

    # 3. Lists and papers counts
    list_counts: dict[int, int] = {}
    paper_counts: dict[int, int] = {}
    if db.has_enrich:
        for r in db.query(f"SELECT ghr_id, COUNT(*) FROM repo_lists WHERE ghr_id IN ({marks}) GROUP BY ghr_id", gids):
            list_counts[r[0]] = r[1]
        for r in db.query(f"SELECT ghr_id, COUNT(*) FROM repo_papers WHERE ghr_id IN ({marks}) GROUP BY ghr_id", gids):
            paper_counts[r[0]] = r[1]

    for d in dtos:
        gid = d.get("ghr_id")
        if gid is None:
            continue
        d["sparkline"] = sparklines.get(gid, [])
        m = money_map.get(gid)
        d["money_signals"] = m["signals"] if m else []
        d["lists_count"] = list_counts.get(gid, 0)
        d["papers_count"] = paper_counts.get(gid, 0)

    return dtos


def list_repos(db: ReadDb, f: RepoFilters, sort: str = "stars", page: int = 1,
               page_size: int = 50, offset: int | None = None) -> dict:
    page = max(page, 1)
    start = max(offset, 0) if offset is not None else (page - 1) * page_size
    use_facts = db.has_facts
    table = "repo_facts" if use_facts else "repos"
    sort_days = _gain_days(sort)
    if sort_days is not None:
        snap = gain_snapshot(db, sort_days)
        if snap is not None:
            f_other = f.model_copy(update={"min_gain": None}) if f.min_gain is not None else f
            where, params = where_clause(f_other, include_visible=False, use_facts=use_facts)
            allowed: set[int] | None = None
            if where != "1 = 1":
                allowed = {r[0] for r in db.query(f"SELECT r.ghr_id FROM {table} r WHERE {where}", params)}
            if f.min_gain is not None:
                filter_snap = snap if f.gain_days == sort_days else gain_snapshot(db, f.gain_days)
                if filter_snap is None:
                    return {"items": [], "total": 0, "mode": "list"}
                gain_ok = {gid for gid, g in filter_snap.gains.items() if g >= f.min_gain}
                allowed = gain_ok if allowed is None else (allowed & gain_ok)
            if allowed is None:
                total = len(snap.ranked)
                page_ids = list(snap.ranked[start:start + page_size])
            elif not allowed:
                return {"items": [], "total": 0, "mode": "list"}
            elif len(allowed) <= 500:
                allowed_list = list(allowed)
                marks = ",".join("?" * len(allowed_list))
                stars = {
                    r[0]: r[1] or 0
                    for r in db.query(
                        f"SELECT ghr_id, stars FROM {table} WHERE ghr_id IN ({marks})",
                        allowed_list,
                    )
                }
                gains = snap.gains
                matched = sorted(
                    allowed_list,
                    key=lambda gid: (gid not in gains, -gains.get(gid, 0), -stars.get(gid, 0), gid),
                )
                total = len(matched)
                page_ids = matched[start:start + page_size]
            else:
                matched = [gid for gid in snap.ranked if gid in allowed]
                total = len(matched)
                page_ids = matched[start:start + page_size]
            dtos = enrich_dtos(db, dtos_for_ids(db, page_ids))
            return {"items": dtos, "total": total, "mode": "list"}

    if f.min_gain is not None:
        snap = gain_snapshot(db, f.gain_days)
        if snap is None:
            return {"items": [], "total": 0, "mode": "list"}
        gain_ok = {gid for gid, g in snap.gains.items() if g >= f.min_gain}
        if not gain_ok:
            return {"items": [], "total": 0, "mode": "list"}
        f_other = f.model_copy(update={"min_gain": None})
        where, params = where_clause(f_other, include_visible=not use_facts, use_facts=use_facts)
        order, oparams = _order_by(sort, None)
        if len(gain_ok) <= 1000:
            ok_list = sorted(gain_ok)
            marks = ",".join("?" * len(ok_list))
            cond = f"({where}) AND r.ghr_id IN ({marks})" if where != "1 = 1" else f"r.ghr_id IN ({marks})"
            qparams = (params if where != "1 = 1" else []) + ok_list
            total = db.scalar(f"SELECT COUNT(*) FROM {table} r WHERE {cond}", qparams) or 0
            page_ids = [
                r[0]
                for r in db.query(
                    f"SELECT r.ghr_id FROM {table} r WHERE {cond} ORDER BY {order} LIMIT ? OFFSET ?",
                    qparams + oparams + [page_size, start],
                )
            ]
        else:
            ordered = [
                r[0]
                for r in db.query(f"SELECT r.ghr_id FROM {table} r WHERE {where} ORDER BY {order}", params + oparams)
                if r[0] in gain_ok
            ]
            total = len(ordered)
            page_ids = ordered[start:start + page_size]
        dtos = enrich_dtos(db, dtos_for_ids(db, page_ids))
        return {"items": dtos, "total": total, "mode": "list"}

    anchor = db.latest_day()
    if use_facts:
        where, params = where_clause(f, anchor, use_facts=True)
        total = db.scalar(f"SELECT COUNT(*) FROM repo_facts r WHERE {where}", params) or 0
        if total == 0:
            return {"items": [], "total": 0, "mode": "list"}
        if sort == "oldest":
            # Keep NULL created_at last while letting SQLite use the `repo_facts_created` index.
            nn_where = (
                f"({where}) AND r.created_at IS NOT NULL"
                if where != "1 = 1"
                else "r.created_at IS NOT NULL"
            )
            page_ids = [
                r[0]
                for r in db.query(
                    f"SELECT r.ghr_id FROM repo_facts r WHERE {nn_where} "
                    "ORDER BY r.created_at ASC, r.stars DESC, r.ghr_id LIMIT ? OFFSET ?",
                    params + [page_size, start],
                )
            ]
            if len(page_ids) < page_size:
                nn_total = (
                    db.scalar(f"SELECT COUNT(*) FROM repo_facts r WHERE {nn_where}", params) or 0
                )
                null_where = (
                    f"({where}) AND r.created_at IS NULL"
                    if where != "1 = 1"
                    else "r.created_at IS NULL"
                )
                null_offset = max(0, start - nn_total)
                null_limit = page_size - len(page_ids)
                page_ids.extend(
                    r[0]
                    for r in db.query(
                        f"SELECT r.ghr_id FROM repo_facts r WHERE {null_where} "
                        "ORDER BY r.stars DESC, r.ghr_id LIMIT ? OFFSET ?",
                        params + [null_limit, null_offset],
                    )
                )
        else:
            order, oparams = _order_by(sort, anchor)
            page_ids = [
                r[0]
                for r in db.query(
                    f"SELECT r.ghr_id FROM repo_facts r WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                    params + oparams + [page_size, start],
                )
            ]
        dtos = enrich_dtos(db, dtos_for_ids(db, page_ids))
        return {"items": dtos, "total": total, "mode": "list"}

    cols, cparams = _select_cols(anchor)
    where, params = where_clause(f, anchor)
    total = db.scalar(f"SELECT COUNT(*) FROM repos r WHERE {where}", params) or 0
    order, oparams = _order_by(sort, anchor)
    rows = db.query(
        f"SELECT {cols} FROM repos r WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
        cparams + params + oparams + [page_size, start],
    )
    dtos = enrich_dtos(db, rows_to_dtos(rows))
    return {"items": dtos, "total": total, "mode": "list"}


def dtos_for_ids(db: ReadDb, ids: list[int], f: RepoFilters | None = None) -> list[dict]:
    """DTOs for the given repos, in the order given."""
    if not ids:
        return []
    anchor = db.latest_day()
    cached_snaps: dict[int, GainSnapshot] = {}
    for days in (1, 7, 30):
        if window_ok(anchor, days):
            snap = gain_snapshot(db, days, cached_only=True)
            if snap is not None:
                cached_snaps[days] = snap
    cols, cparams = _select_cols(anchor, skip_gains=frozenset(cached_snaps))
    by_id = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        rows = db.query(f"SELECT {cols} FROM repos r WHERE r.ghr_id IN ({','.join('?' * len(part))})",
                        cparams + part)
        for r in rows:
            by_id[r["ghr_id"]] = r
    dtos = rows_to_dtos([by_id[i] for i in ids if i in by_id])
    if cached_snaps:
        for dto in dtos:
            gid = dto["ghr_id"]
            for days, snap in cached_snaps.items():
                dto[f"gain_{days}d"] = snap.gains.get(gid)
    return dtos


def _facet_counts(
    db: ReadDb,
    f: RepoFilters,
    anchor: str | None,
    sql_expr: str,
    join: str,
    own: dict,
    *,
    limit: int | None = None,
    extra_where: str = "",
    extra_params: list | None = None,
) -> list[dict]:
    where, params = where_clause(f.model_copy(update=own), anchor)
    all_params = list(params) + (list(extra_params) if extra_params else [])
    extra = f" AND {extra_where}" if extra_where else ""
    lim_sql = " LIMIT ?" if limit is not None else ""
    if limit is not None:
        all_params.append(limit)
    rows = db.query(
        f"SELECT {sql_expr} AS v, COUNT(DISTINCT r.ghr_id) AS n FROM repos r {join} "
        f"WHERE {where} AND {sql_expr} IS NOT NULL AND {sql_expr} <> ''{extra} "
        f"GROUP BY v ORDER BY n DESC, v{lim_sql}",
        all_params,
    )
    return [{"value": r["v"], "count": r["n"]} for r in rows]


def _escape_like(q: str) -> str:
    return q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _unfiltered(db: ReadDb, where: str, key: tuple, build):
    """A facet whose own filter is the only one set changes only with the data: compute it once
    per data version instead of on every filter click."""
    return build() if where != "1 = 1" else db.memo(("facet", *key), build)


def _facets_from_facts(db: ReadDb, f: RepoFilters, topic_limit: int) -> dict:
    """Fast `facets()` over the narrow `repo_facts` / `repo_topics` / `repo_signals` tables."""
    anchor = db.latest_day()
    # `min_gain` reads the cached gain snapshot once; the per-row subquery in `where_clause` would
    # re-derive every repo's gain for each facet below (about 1.3 s on 180k repos).
    gain_ids = None
    if f.min_gain is not None and window_ok(anchor, f.gain_days):
        snap = gain_snapshot(db, f.gain_days)
        if snap is not None:
            gain_ids = json.dumps([g for g, v in snap.gains.items() if v >= f.min_gain])

    def wc(ff: RepoFilters) -> tuple[str, list]:
        if gain_ids is None:
            return where_clause(ff, anchor, use_facts=True)
        where, params = where_clause(ff.model_copy(update={"min_gain": None}), anchor, use_facts=True)
        return f"({where}) AND r.ghr_id IN (SELECT value FROM json_each(?))", [*params, gain_ids]

    def rows(sql: str, params) -> list[dict]:
        return [{"value": r["v"], "count": r["n"]} for r in db.query(sql, params)]

    # Languages
    where, params = wc(f.model_copy(update={"languages": []}))
    langs = _unfiltered(db, where, ("languages",), lambda: rows(
        f"SELECT r.language AS v, COUNT(*) AS n FROM repo_facts r "
        f"WHERE {where} AND r.language IS NOT NULL AND r.language <> '' "
        "GROUP BY r.language ORDER BY n DESC, v", params))

    # Topics
    where, params = wc(f.model_copy(update={"topics": []}))
    if where == "1 = 1":
        topics = _unfiltered(db, where, ("topics", topic_limit), lambda: rows(
            "SELECT topic AS v, COUNT(*) AS n FROM repo_topics "
            "GROUP BY topic ORDER BY n DESC, v LIMIT ?", (topic_limit,)))
    else:
        topics = rows(
            "SELECT t.topic AS v, COUNT(*) AS n FROM repo_facts r "
            f"JOIN repo_topics t ON t.ghr_id = r.ghr_id WHERE {where} "
            "GROUP BY t.topic ORDER BY n DESC, v LIMIT ?",
            [*params, topic_limit])

    # Licenses (preserves original casing, e.g. 'MIT', 'Apache-2.0')
    where, params = wc(f.model_copy(update={"licenses": []}))
    licenses = _unfiltered(db, where, ("licenses", topic_limit), lambda: rows(
        f"SELECT r.license AS v, COUNT(*) AS n FROM repo_facts r "
        f"WHERE {where} AND r.license IS NOT NULL AND r.license <> '' "
        "GROUP BY r.license ORDER BY n DESC, v LIMIT ?",
        [*params, topic_limit * 4]))

    # Curated lists
    lists: list[dict] = []
    if db.has_enrich:
        where, params = wc(f.model_copy(update={"in_lists": []}))
        lists = _unfiltered(db, where, ("lists",), lambda: rows(
            "SELECT (SELECT l.full_name FROM repos l WHERE l.ghr_id = rl.list_id) AS v, "
            "COUNT(*) AS n FROM repo_facts r JOIN repo_lists rl ON rl.ghr_id = r.ghr_id "
            f"WHERE {where} GROUP BY rl.list_id HAVING v IS NOT NULL ORDER BY n DESC, v",
            params))

    # Business signals (money)
    money: list[dict] = []
    if db.has_money:
        where, params = wc(f.model_copy(update={"money": []}))
        if where == "1 = 1":
            money = _unfiltered(db, where, ("money",), lambda: rows(
                "SELECT signal AS v, COUNT(*) AS n FROM repo_signals "
                "GROUP BY signal ORDER BY n DESC, v", ()))
        else:
            money = rows(
                "SELECT rs.signal AS v, COUNT(*) AS n FROM repo_facts r "
                f"JOIN repo_signals rs ON rs.ghr_id = r.ghr_id WHERE {where} "
                "GROUP BY rs.signal ORDER BY n DESC, v", params)

    # Trended
    trended = 0
    if db.has_trending:
        where, params = wc(f.model_copy(update={"trended": False}))
        trended = _unfiltered(db, where, ("trended",), lambda: db.scalar(
            f"SELECT COUNT(*) FROM repo_facts r WHERE {where} AND {_TRENDED_EXISTS}",
            params) or 0)

    return {"languages": langs, "topics": topics, "licenses": licenses, "lists": lists,
            "money": money, "trended": trended}


def facets(db: ReadDb, f: RepoFilters, topic_limit: int = 50) -> dict:
    """Value counts for the filter dropdowns. Each facet ignores its own filter."""
    if db.has_facts:
        return _facets_from_facts(db, f, topic_limit)
    anchor = db.latest_day()

    langs = _facet_counts(db, f, anchor, "lower(r.language)", "", {"languages": []}, limit=None)
    topics = _facet_counts(
        db,
        f,
        anchor,
        "lower(t.value)",
        ", json_each(CASE WHEN json_valid(r.topics) THEN r.topics ELSE '[]' END) t",
        {"topics": []},
        limit=topic_limit,
    )
    licenses = _facet_counts(db, f, anchor, "r.license", "", {"licenses": []}, limit=topic_limit * 4)
    lists: list[dict] = []
    if db.has_enrich:
        where, params = where_clause(f.model_copy(update={"in_lists": []}), anchor)
        lists = [{"value": r["v"], "count": r["n"]} for r in db.query(
            "SELECT (SELECT l.full_name FROM repos l WHERE l.ghr_id = rl.list_id) AS v, "
            "COUNT(DISTINCT r.ghr_id) AS n FROM repos r JOIN repo_lists rl ON rl.ghr_id = r.ghr_id "
            f"WHERE {where} GROUP BY rl.list_id HAVING v IS NOT NULL ORDER BY n DESC, v",
            params,
        )]
    money: list[dict] = []
    if db.has_money:
        where, params = where_clause(f.model_copy(update={"money": []}), anchor)
        counts_ = {r["v"]: r["n"] for r in db.query(
            f"SELECT j.value AS v, COUNT(DISTINCT r.ghr_id) AS n FROM repos r JOIN repo_money m "
            f"ON m.ghr_id = r.ghr_id, json_each(CASE WHEN json_valid(m.signals) THEN m.signals "
            f"ELSE '[]' END) j WHERE {where} GROUP BY j.value", params)}
        counts_["sponsors"] = db.scalar(
            f"SELECT COUNT(DISTINCT r.ghr_id) FROM repos r JOIN repo_money m ON m.ghr_id = r.ghr_id "
            f"WHERE {where} AND COALESCE(m.funding, '[]') NOT IN ('', '[]')", params) or 0
        money = [{"value": k, "count": n} for k, n in sorted(counts_.items(), key=lambda kv: (-kv[1], kv[0]))
                 if n]
    trended = 0
    if db.has_trending:
        where, params = where_clause(f.model_copy(update={"trended": False}), anchor)
        trended = db.scalar(
            f"SELECT COUNT(*) FROM repos r WHERE {where} AND {_TRENDED_EXISTS}",
            params,
        ) or 0
    return {"languages": langs, "topics": topics, "licenses": licenses, "lists": lists,
            "money": money, "trended": trended}


def facet_values(
    db: ReadDb,
    f: RepoFilters,
    kind: Literal["topics", "lists"],
    q: str,
    limit: int = 100,
) -> list[dict]:
    """Search across all topic or curated-list facet values matching `q` under current filters."""
    q_norm = q.strip().lower()
    if not q_norm:
        return []
    anchor = db.latest_day()
    like = f"%{_escape_like(q_norm)}%"
    use_facts = db.has_facts
    if kind == "topics":
        if use_facts:
            where, params = where_clause(f.model_copy(update={"topics": []}), anchor, use_facts=True)
            if where == "1 = 1":
                items = [{"value": r["v"], "count": r["n"]} for r in db.query(
                    "SELECT topic AS v, COUNT(*) AS n FROM repo_topics "
                    "WHERE topic LIKE ? ESCAPE '\\' GROUP BY topic ORDER BY n DESC, v",
                    (like,),
                )]
            else:
                items = [{"value": r["v"], "count": r["n"]} for r in db.query(
                    "SELECT t.topic AS v, COUNT(*) AS n FROM repo_facts r "
                    f"JOIN repo_topics t ON t.ghr_id = r.ghr_id "
                    f"WHERE {where} AND t.topic LIKE ? ESCAPE '\\' "
                    "GROUP BY t.topic ORDER BY n DESC, v",
                    [*params, like],
                )]
        else:
            items = _facet_counts(
                db,
                f,
                anchor,
                "lower(t.value)",
                ", json_each(CASE WHEN json_valid(r.topics) THEN r.topics ELSE '[]' END) t",
                {"topics": []},
                extra_where="lower(t.value) LIKE ? ESCAPE '\\'",
                extra_params=[like],
            )
    else:
        if not db.has_enrich:
            return []
        where, params = where_clause(f.model_copy(update={"in_lists": []}), anchor, use_facts=use_facts)
        table = "repo_facts" if use_facts else "repos"
        count_expr = "COUNT(*)" if use_facts else "COUNT(DISTINCT r.ghr_id)"
        items = [{"value": r["v"], "count": r["n"]} for r in db.query(
            "SELECT (SELECT l.full_name FROM repos l WHERE l.ghr_id = rl.list_id) AS v, "
            f"{count_expr} AS n FROM {table} r JOIN repo_lists rl ON rl.ghr_id = r.ghr_id "
            f"WHERE {where} AND rl.list_id IN ("
            "SELECT l.ghr_id FROM repos l WHERE lower(l.full_name) LIKE ? ESCAPE '\\') "
            "GROUP BY rl.list_id HAVING v IS NOT NULL",
            params + [like],
        )]

    def rank_key(item: dict) -> tuple:
        v = item["value"].lower()
        slug = v.split("/", 1)[-1] if "/" in v else v
        if v == q_norm or (kind == "lists" and slug == q_norm):
            tier = 0
        elif v.startswith(q_norm) or (kind == "lists" and slug.startswith(q_norm)):
            tier = 1
        else:
            tier = 2
        return (tier, -item["count"], v)

    items.sort(key=rank_key)
    return items[:limit]


TRACKED_FORKS_LIMIT = 50


def _fork_relations(db: ReadDb, ghr_id: int, parent_id: int | None, parent_name: str | None) -> tuple[dict | None, list[dict], int]:
    """Direct parent (DB record if visible, else GitHub fallback) and visible direct child forks."""
    parent: dict | None = None
    if parent_id != ghr_id:
        if parent_id is not None:
            prow = db.one(
                f"SELECT full_name, url, stars FROM repos r WHERE ghr_id = ? AND {VISIBLE}",
                (parent_id,),
            )
            if prow is not None:
                parent = {
                    "full_name": prow["full_name"],
                    "url": prow["url"] or f"https://github.com/{prow['full_name']}",
                    "stars": prow["stars"],
                    "indexed": True,
                }
        if parent is None and parent_name:
            parent = {
                "full_name": parent_name,
                "url": f"https://github.com/{parent_name}",
                "stars": None,
                "indexed": False,
            }

    children = db.query(
        "SELECT r.ghr_id, r.full_name, r.description, r.language, r.stars "
        f"FROM repos r WHERE r.parent_ghr_id = ? AND r.ghr_id != ? AND {VISIBLE} "
        "ORDER BY r.stars DESC, r.ghr_id LIMIT ?",
        (ghr_id, ghr_id, TRACKED_FORKS_LIMIT + 1),
    )
    if len(children) > TRACKED_FORKS_LIMIT:
        total = db.scalar(
            f"SELECT COUNT(*) FROM repos r WHERE r.parent_ghr_id = ? AND r.ghr_id != ? AND {VISIBLE}",
            (ghr_id, ghr_id),
        ) or len(children)
        children = children[:TRACKED_FORKS_LIMIT]
    else:
        total = len(children)
    tracked = [{
        "ghr_id": c["ghr_id"],
        "full_name": c["full_name"],
        "description": c["description"],
        "language": c["language"],
        "stars": c["stars"],
    } for c in children]
    return parent, tracked, total


def repo_detail(db: ReadDb, full_name: str, *, include_forks: bool = True) -> dict | None:
    cols, cparams = _select_cols(db.latest_day())
    with_parent = include_forks and db.has_parent
    parent_cols = ", r.parent_ghr_id, r.parent_full_name" if with_parent else ""
    row = db.one(
        f"SELECT {cols}, r.is_fork{parent_cols}, r.readme FROM repos r "
        f"WHERE lower(r.full_name) = lower(?) AND {VISIBLE}", cparams + [full_name],
    )
    if row is None:
        return None
    dto = rows_to_dtos([row])[0]
    hist_rows = db.query(
        "SELECT day, stars, forks FROM repo_stats WHERE ghr_id = ? ORDER BY day", (row["ghr_id"],))
    pts = [(h["day"], (h["stars"], h["forks"])) for h in hist_rows]
    filled = fill_daily(pts, db.latest_day()) if db.sparse_stats else pts
    history = [{"day": d, "stars": v[0], "forks": v[1]} for d, v in filled]
    card = db.one("SELECT text FROM chunks WHERE ghr_id = ? AND kind = 'card'", (row["ghr_id"],))
    lists, papers = [], []
    if db.has_enrich:
        lists = [{"list": r["full_name"], "section": r["section"], "url": r["url"]} for r in db.query(
            "SELECT l.full_name, l.url, rl.section FROM repo_lists rl JOIN repos l "
            "ON l.ghr_id = rl.list_id WHERE rl.ghr_id = ? ORDER BY l.stars DESC", (row["ghr_id"],))]
        papers = [{"arxiv_id": r["arxiv_id"], "title": r["title"],
                   "url": f"https://arxiv.org/abs/{r['arxiv_id']}"} for r in db.query(
            "SELECT rp.arxiv_id, p.title FROM repo_papers rp LEFT JOIN papers p "
            "ON p.arxiv_id = rp.arxiv_id WHERE rp.ghr_id = ? ORDER BY rp.arxiv_id", (row["ghr_id"],))]
    parent, tracked_forks, tracked_forks_total = (
        _fork_relations(db, row["ghr_id"], row["parent_ghr_id"], row["parent_full_name"])
        if with_parent else (None, [], 0)
    )
    return {
        **dto,
        "is_fork": bool(row["is_fork"]),
        "parent": parent,
        "tracked_forks": tracked_forks,
        "tracked_forks_total": tracked_forks_total,
        "lists": lists, "papers": papers,
        "money": money_for(db, [row["ghr_id"]]).get(row["ghr_id"]),
        "homepage": row["homepage"], "open_issues": row["open_issues"], "readme": row["readme"],
        "card": card["text"] if card else None, "history": history,
        "github_url": row["url"] or f"https://github.com/{row['full_name']}",
    }


README_EXCERPT_CHARS = 1500


def readme_excerpt(text: str | None, limit: int = README_EXCERPT_CHARS) -> tuple[str | None, bool]:
    """The start of a README, cut at a paragraph break when one falls in the second half.
    Returns (excerpt, truncated)."""
    if not text:
        return None, False
    if len(text) <= limit:
        return text, False
    cut = text.rfind("\n\n", limit // 2, limit)
    return text[:cut if cut > 0 else limit].rstrip(), True


def public_detail(d: dict) -> dict:
    """`repo_detail` for anonymous callers: the full README (the authors' text) is replaced by an
    excerpt and a link to GitHub. Internal analysis keeps using the full `repo_detail`."""
    out = {k: v for k, v in d.items() if k != "readme"}
    out["readme_excerpt"], out["readme_truncated"] = readme_excerpt(d.get("readme"))
    out["readme_url"] = f"{d['github_url']}#readme"
    out["repo_type"] = classify_repo_type(d)
    return out


def money_for(db: ReadDb, ids: list[int]) -> dict[int, dict]:
    """{ghr_id: {"signals": [...], "funding": [{platform, url}]}} for the repos that have any."""
    out: dict[int, dict] = {}
    if not ids or not db.has_money:
        return out
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        for r in db.query(f"SELECT ghr_id, funding, signals FROM repo_money "
                          f"WHERE ghr_id IN ({','.join('?' * len(part))})", part):
            signals = _json_list(r["signals"])
            funding = _json_list(r["funding"])
            if funding:
                signals = [*signals, "sponsors"]
            if signals or funding:
                out[r["ghr_id"]] = {"signals": signals, "funding": funding}
    return out


def _json_list(raw: str | None) -> list:
    try:
        v = json.loads(raw) if raw else []
    except ValueError:
        return []
    return v if isinstance(v, list) else []


GROUPS = ("language", "license_kind", "topic", "created_year", "pushed_year")


def grouped_counts(db: ReadDb, f: RepoFilters, group_by: str, limit: int = 30) -> dict:
    """Repos matching `f` grouped by language, license kind, topic or year:
    [{value, repos, total_stars, median_stars}], biggest groups first."""
    if group_by not in GROUPS:
        raise ValueError(f"group_by must be one of {GROUPS}")
    use_facts = db.has_facts
    table = "repo_facts" if use_facts else "repos"
    where, params = where_clause(f, db.latest_day(), use_facts=use_facts)
    rows = db.query("SELECT r.language, r.license, r.topics, r.created_at, r.pushed_at, r.stars "
                    f"FROM {table} r WHERE {where}", params)
    groups: dict[str, list[int]] = {}
    for r in rows:
        if group_by == "language":
            keys = [(r["language"] or "").lower()]
        elif group_by == "license_kind":
            keys = [license_kind(r["license"])]
        elif group_by == "topic":
            keys = [t.lower() for t in _topics(r["topics"])]
        else:
            col = r["created_at"] if group_by == "created_year" else r["pushed_at"]
            keys = [(col or "")[:4]]
        for k in keys:
            if k:
                groups.setdefault(k, []).append(r["stars"] or 0)
    ranked = sorted(groups.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:limit]
    return {"total_matching": len(rows), "groups": [
        {"value": k, "repos": len(v), "total_stars": sum(v), "median_stars": int(statistics.median(v))}
        for k, v in ranked]}


_SINCE_DAYS = {"daily": 1, "weekly": 7, "monthly": 30}


def _gain_backfill(
    db: ReadDb, since: str, items: list[dict], limit: int
) -> tuple[list[dict], bool]:
    """Top measured star gainers for the window, skipping repos already in `items`, to fill up to
    `limit`. Ranks continue from the last item. Returns `(rows, pending)`: `pending` is True when
    the gain cache was cold so nothing was added (the caller's client should retry shortly).

    Walks the cached, pre-sorted `gain_snapshot` so it never runs short because of a guessed page
    size. With GitHub rows already in hand it never builds the snapshot inside the request."""
    need = limit - len(items)
    if need <= 0:
        return [], False
    days = _SINCE_DAYS[since]
    if items:
        snap = gain_snapshot(db, days, cached_only=True)
        if snap is None:
            return [], db.latest_day() is not None
    else:
        try:
            snap = gain_snapshot(db, days)
        except QueryTimeout:
            # Nothing may query after this: the request budget is already spent.
            return [], False
    if snap is None:
        return [], False
    seen = {i["ghr_id"] for i in items if i.get("ghr_id") is not None}
    ids: list[int] = []
    batch: list[int] = []

    def flush() -> None:
        # Keep only visible repos, in snapshot order (repo_facts can lag behind enrich_status).
        marks = ",".join("?" * len(batch))
        ok = {r[0] for r in db.query(
            f"SELECT ghr_id FROM repos WHERE ghr_id IN ({marks}) AND {VISIBLE}", batch)}
        ids.extend(g for g in batch if g in ok)
        batch.clear()

    for gid in snap.ranked:
        gain = snap.gains.get(gid)
        if gain is None or gain <= 0:  # ranked is gain-descending, so nothing useful follows
            break
        if gid in seen:
            continue
        batch.append(gid)
        if len(batch) >= 200:
            flush()
            if len(ids) >= need:
                break
    if batch and len(ids) < need:
        flush()
    ids = ids[:need]
    rank = items[-1]["rank"] if items else 0
    out: list[dict] = []
    for d in enrich_dtos(db, dtos_for_ids(db, ids)):
        rank += 1
        out.append(d | {"rank": rank, "stars_gained": snap.gains[d["ghr_id"]],
                        "indexed": True, "source": "ossdex"})
    return out, False


def trending(
    db: ReadDb,
    since: TrendingSince = "daily",
    limit: int = 50,
    backfill: bool = False,
) -> dict:
    """Latest trending snapshot for `since` (`daily`|`weekly`|`monthly`).

    The collector ranks repos by measured ossdex star gain and adds newly created repos found
    through GitHub search (no scraping of github.com/trending). With `backfill=True` (web UI only)
    the list is topped up to `limit` with the measured top star gainers for the same window.
    Every item has `source` "ossdex"."""
    day = None
    if db.has_trending:
        day = db.scalar("SELECT MAX(day) FROM trending_repos WHERE since = ?", (since,))
    if day is None:
        items, pending = _gain_backfill(db, since, [], limit) if backfill else ([], False)
        res = {"day": None, "since": since, "items": items}
        if backfill:
            res |= {"gain_day": db.latest_day(), "backfill_pending": pending}
        return res

    rows = db.query(
        "SELECT rank, full_name, ghr_id, description, language, stars, forks, "
        "stars_gained FROM trending_repos "
        "WHERE day = ? AND since = ? ORDER BY rank ASC LIMIT ?",
        (day, since, limit),
    )
    gids = [r["ghr_id"] for r in rows if r["ghr_id"] is not None]
    visible_ids: set[int] = set()
    if gids:
        marks = ",".join("?" * len(gids))
        visible_ids = {
            r[0] for r in db.query(
                f"SELECT ghr_id FROM repos WHERE ghr_id IN ({marks}) AND {VISIBLE}", gids
            )
        }
    name_to_gid: dict[str, int] = {}
    missing_names = [r["full_name"].lower() for r in rows if r["ghr_id"] is None]
    if missing_names:
        marks = ",".join("?" * len(missing_names))
        for r in db.query(
            f"SELECT ghr_id, lower(full_name) FROM repos WHERE lower(full_name) IN ({marks}) AND {VISIBLE}",
            missing_names,
        ):
            name_to_gid[r[1]] = r[0]
            visible_ids.add(r[0])

    hydrated = {
        d["ghr_id"]: d
        for d in enrich_dtos(db, dtos_for_ids(db, sorted(visible_ids)))
    }
    items = []
    for r in rows:
        gid = r["ghr_id"] if r["ghr_id"] is not None else name_to_gid.get(r["full_name"].lower())
        extra = {
            "rank": r["rank"],
            "stars_gained": r["stars_gained"],
        }
        if gid is not None and gid in hydrated:
            items.append(hydrated[gid] | extra | {"indexed": True, "source": "ossdex"})
        else:
            items.append({
                "ghr_id": r["ghr_id"],
                "full_name": r["full_name"],
                "url": f"https://github.com/{r['full_name']}",
                "description": r["description"],
                "language": r["language"],
                "topics": [],
                "stars": r["stars"],
                "forks": r["forks"],
                "license": None,
                "license_kind": None,
                "homepage": None,
                "open_issues": None,
                "pushed_at": None,
                "created_at": None,
                "has_readme": False,
                "gain_1d": None,
                "gain_7d": None,
                "gain_30d": None,
                "indexed": False,
                "source": "ossdex",
                **extra,
            })
    res = {"day": day, "since": since, "items": items}
    if backfill:
        extra_rows, pending = _gain_backfill(db, since, items, limit)
        items.extend(extra_rows)
        res |= {"gain_day": db.latest_day(), "backfill_pending": pending}
    return res


@dataclass(frozen=True)
class Theme:
    """A curated shelf definition for the Discover view."""

    key: str
    title: str
    blurb: str
    any_topics: tuple[str, ...] = ()  # strong: one is enough
    weak_topics: tuple[str, ...] = ()  # loose tags: need two, or one strong topic
    name_prefix: str | None = None
    rule: str | None = None


RISING_MIN_GAIN = 25  # 7-day star gain needed for the "rising" shelf
RISING_LIMIT = 400  # the shelf draws from this many top gainers
NICHE_MIN_REPOS = 5  # a topic needs this many gaining repos to count as a niche

DISCOVER_THEMES: tuple[Theme, ...] = (
    Theme(
        key="open",
        title="Open-* projects",
        blurb="Open-source takes whose repository name starts with open.",
        name_prefix="open",
    ),
    Theme(
        key="alternatives",
        title="Open-source alternatives & self-hosted",
        blurb="Self-hosted apps and open replacements for hosted software.",
        any_topics=("open-source-alternative", "self-hosted", "selfhosted"),
        weak_topics=("alternative",),
    ),
    Theme(
        key="llm",
        title="LLMs & chatbots",
        blurb="Language models, local runners, RAG stacks, and chat interfaces.",
        any_topics=("llm", "large-language-models", "chatgpt", "rag", "ollama"),
        weak_topics=("openai", "claude", "gpt"),
    ),
    Theme(
        key="agents",
        title="AI agents & MCP",
        blurb="Autonomous coding agents, tool-use frameworks, and MCP servers.",
        any_topics=("ai-agents", "mcp", "claude-code", "agent-skills"),
        weak_topics=("agent", "agents", "codex"),
    ),
    Theme(
        key="money",
        title="Open source that makes money",
        blurb="Projects with a hosted cloud, pricing page, enterprise plan or paid support: see how open source earns a living.",
        rule="money",
    ),
    Theme(
        key="finance",
        title="Finance, trading & crypto",
        blurb="Trading bots, quant research, fintech, payments, accounting and crypto.",
        any_topics=(
            "finance",
            "fintech",
            "trading",
            "stock",
            "stocks",
            "stock-market",
            "quant",
            "quantitative-finance",
            "algorithmic-trading",
            "backtesting",
            "investment",
            "investing",
            "personal-finance",
            "accounting",
            "invoicing",
            "crypto",
            "cryptocurrency",
            "bitcoin",
            "defi",
        ),
        weak_topics=("money", "budget", "billing", "payment", "payments", "stripe", "invoice", "blockchain"),
    ),
    Theme(
        key="ml",
        title="Machine learning",
        blurb="Deep learning, PyTorch, vision, NLP, and core ML tooling.",
        any_topics=("machine-learning", "deep-learning", "pytorch", "computer-vision", "nlp"),
        weak_topics=("ai",),
    ),
    Theme(
        key="devtools",
        title="Dev tools & terminal",
        blurb="CLIs, terminal apps, automation, and everyday developer utilities.",
        any_topics=("cli", "terminal", "developer-tools"),
        weak_topics=("devops", "automation"),
    ),
    Theme(
        key="security",
        title="Security & privacy",
        blurb="Auditing, encryption, network defense, and privacy-first tools.",
        any_topics=("security",),
        weak_topics=("privacy",),
    ),
    Theme(
        key="gems",
        title="Hidden gems",
        blurb="Actively maintained projects between 1,000 and 3,000 stars.",
        rule="gems",
    ),
    Theme(
        key="new",
        title="New this year",
        blurb="Repositories created within the last year.",
        rule="new",
    ),
    Theme(
        key="rising",
        title="Rising this week",
        blurb="The biggest 7-day star gainers right now.",
        rule="rising",
    ),
    Theme(
        key="starters",
        title="SaaS, templates & starter kits",
        blurb="Boilerplates, starter kits and full-stack templates to build a product on.",
        any_topics=("boilerplate", "starter-kit", "saas", "nextjs-template"),
        weak_topics=("starter", "template", "fullstack"),
    ),
    Theme(
        key="papers",
        title="Research & arXiv code",
        blurb="Repositories whose README links to an arXiv paper.",
        rule="papers",
    ),
    Theme(
        key="infra",
        title="Cloud, infra & databases",
        blurb="Kubernetes, containers, databases, observability and serverless.",
        weak_topics=("docker",),
        any_topics=("kubernetes", "database", "postgresql", "postgres", "redis", "cloud-native", "observability", "serverless"),
    ),
    Theme(
        key="frontend",
        title="Frontend, UI & design",
        blurb="UI frameworks, component libraries and design systems.",
        any_topics=("react", "nextjs", "vue", "svelte", "tailwindcss", "design-system"),
        weak_topics=("ui", "components", "css"),
    ),
    Theme(
        key="curated",
        title="Awesome-list favorites",
        blurb="Projects featured in curated Awesome lists.",
        rule="curated",
    ),
    Theme(
        key="learning",
        title="Courses, books & roadmaps",
        blurb="Tutorials, roadmaps, books and interview prep.",
        any_topics=("course", "tutorial", "roadmap", "system-design", "interview"),
        weak_topics=("learning", "book", "education"),
    ),
    Theme(
        key="ship",
        title="Ship & deploy",
        blurb="Deployment platforms, self-hosting and CI/CD to get a project live.",
        any_topics=("deploy", "paas", "self-hosting", "ci-cd", "continuous-delivery", "heroku-alternative"),
        weak_topics=("deployment", "hosting"),
    ),
    Theme(
        key="automate",
        title="Automate repetitive work",
        blurb="Workflow automation, scraping, bots and no-code tools.",
        any_topics=("workflow-automation", "no-code", "low-code", "web-scraping", "rpa"),
        weak_topics=("automation", "workflow", "scraping", "bot"),
    ),
    Theme(
        key="productivity",
        title="Personal productivity",
        blurb="Dotfiles, notes, launchers and cheat sheets for a faster day.",
        any_topics=("dotfiles", "note-taking", "pkm", "knowledge-management", "time-tracking"),
        weak_topics=("productivity", "notes", "launcher", "cheatsheet", "cheatsheets"),
    ),
    Theme(
        key="coding_agents",
        title="Coding agents: Claude Code, Codex, Gemini CLI",
        blurb="Plugins, skills, MCP servers and configs for AI coding agents.",
        weak_topics=("codex",),
        any_topics=("claude-code", "claude-code-plugin", "codex-cli", "gemini-cli", "mcp-server", "model-context-protocol", "agent-skills", "claude-skills", "cursor-rules"),
    ),
    Theme(
        key="random",
        title="Anything goes",
        blurb="A random grab bag across the entire visible catalog.",
        rule="random",
    ),
)

THEME_BY_KEY: dict[str, Theme] = {t.key: t for t in DISCOVER_THEMES}


def _resolve_theme(theme: Theme | str) -> Theme:
    if isinstance(theme, Theme):
        return theme
    resolved = THEME_BY_KEY.get(theme)
    if resolved is None:
        raise ValueError(f"unknown theme: {theme!r}")
    return resolved


def theme_ids(db: ReadDb, theme: Theme | str) -> tuple[int, ...]:
    """Sorted visible `ghr_id`s belonging to `theme`, cached per `db.data_version()`."""
    t = _resolve_theme(theme)
    version = db.data_version()
    cached = db.get_theme_cache(version, t.key)
    if cached is not None:
        return cached

    if t.name_prefix is not None:
        like = f"%/{_escape_like(t.name_prefix.lower())}%"
        if db.has_facts:
            rows = db.query("SELECT ghr_id FROM repo_facts WHERE full_name_lower LIKE ? ESCAPE '\\'", (like,))
        else:
            rows = db.query(
                f"SELECT ghr_id FROM repos WHERE lower(full_name) LIKE ? ESCAPE '\\' AND {VISIBLE}",
                (like,),
            )
        ids = tuple(sorted(r[0] for r in rows))
    elif t.any_topics or t.weak_topics:
        strong = {topic.lower() for topic in t.any_topics}
        weak = {topic.lower() for topic in t.weak_topics} - strong
        topics = sorted(strong | weak)
        marks = ",".join("?" * len(topics))
        if db.has_facts:
            visible = db.visible_ids()
            rows = db.query(f"SELECT ghr_id, topic FROM repo_topics WHERE topic IN ({marks})", topics)
            rows = [r for r in rows if r[0] in visible]
        else:
            rows = db.query(
                "SELECT r.ghr_id, lower(j.value) FROM repos r, "
                "json_each(CASE WHEN json_valid(r.topics) THEN r.topics ELSE '[]' END) j "
                f"WHERE {VISIBLE} AND lower(j.value) IN ({marks})",
                topics,
            )
        # one strong topic, or two distinct weak ones
        hits: dict[int, set[str]] = {}
        for gid, topic in rows:
            hits.setdefault(gid, set()).add(topic)
        ids = tuple(sorted(g for g, h in hits.items() if h & strong or len(h) >= 2))
    elif t.rule in ("gems", "new"):
        anchor = date.fromisoformat(day) if (day := db.latest_day()) else date.today()
        if t.rule == "gems":
            f = RepoFilters(min_stars=1000, max_stars=3000, pushed_after=anchor - timedelta(days=90))
        else:
            f = RepoFilters(created_after=anchor - timedelta(days=365))
        ids = tuple(sorted(matching_ids(db, f)))
    elif t.rule == "money":
        ids = tuple(sorted(matching_ids(db, RepoFilters(money=["hosted_cloud", "pricing", "enterprise", "support_consulting"]))))
    elif t.rule == "random":
        ids = tuple(sorted(db.visible_ids()))
    elif t.rule == "rising":
        snap = gain_snapshot(db, 7)
        if snap is None:
            ids = ()
        else:
            top = [gid for gid in snap.ranked if snap.gains.get(gid, 0) >= RISING_MIN_GAIN]
            ids = tuple(sorted(top[:RISING_LIMIT]))
    elif t.rule == "papers":
        ids = tuple(sorted(matching_ids(db, RepoFilters(mentions_paper=True)))) if db.has_enrich else ()
    elif t.rule == "curated":
        if db.has_enrich:
            visible = db.visible_ids()
            rows = db.query("SELECT DISTINCT ghr_id FROM repo_lists")
            ids = tuple(sorted(r[0] for r in rows if r[0] in visible))
        else:
            ids = ()
    else:
        raise ValueError(f"unhandled theme rule: {t.key}")

    if t.any_topics or t.rule == "random":  # quality floor: maintained and described
        eligible = _discover_quality(db)[0]
        ids = tuple(gid for gid in ids if gid in eligible)

    if db.data_version() == version:
        db.set_theme_cache(version, t.key, ids)
    return ids


def _pick_weight(stars: int, gain_7d: int) -> float:
    """Relative chance that a repo is drawn for a shelf; must be > 0.

    Trade-off: log-scaled stars keep mid-size repos in play (raw stars would show the same giants
    on every shelf); a growth term on `gain_7d` favors fresh momentum."""
    # TODO(human): replace this flat weight, e.g. 1 + log10(1 + stars) + log10(1 + max(gain_7d, 0))
    return 1.0


def _discover_quality(db: ReadDb) -> tuple[frozenset[int], dict[int, float]]:
    """`(eligible ids, draw weights)` for topic and random shelves, cached per database version.
    Eligible = pushed within a year of the newest snapshot and has a description."""
    version = db.data_version()
    cached = db.memo_get(version, "discover_quality")
    if cached is not None:
        return cached
    if db.has_facts:
        sql = "SELECT ghr_id, stars, pushed_at, description FROM repo_facts"
    else:
        sql = f"SELECT ghr_id, stars, pushed_at, description FROM repos WHERE {VISIBLE}"
    anchor = date.fromisoformat(day) if (day := db.latest_day()) else date.today()
    cutoff = (anchor - timedelta(days=365)).isoformat()
    snap = gain_snapshot(db, 7)
    gains = snap.gains if snap else {}
    eligible: set[int] = set()
    weights: dict[int, float] = {}
    for gid, stars, pushed, desc in db.query(sql):
        if pushed and pushed[:10] >= cutoff and desc and desc.strip():
            eligible.add(gid)
            weights[gid] = max(_pick_weight(stars or 0, gains.get(gid, 0)), 1e-9)
    result = (frozenset(eligible), weights)
    if db.data_version() == version:
        db.memo_put(version, "discover_quality", result)
    return result


def _sample_shelf_ids(
    ids: tuple[int, ...], want: int, rng: random.Random, seen: set[int] | None,
    weights: dict[int, float] | None = None,
) -> list[int]:
    def draw(pool: list[int], k: int) -> list[int]:
        if weights is None:
            return rng.sample(pool, k)
        # Efraimidis–Spirakis: key = u^(1/w); `pool` is in sorted-id order so a seed is reproducible
        return heapq.nlargest(k, pool, key=lambda g: rng.random() ** (1 / weights.get(g, 1.0)))

    if want <= 0 or not ids:
        return []
    if seen is None:
        return draw(list(ids), want)
    fresh = [gid for gid in ids if gid not in seen]
    if len(fresh) >= want:
        return draw(fresh, want)
    picked = draw(fresh, len(fresh))
    picked_set = set(picked)
    remainder = [gid for gid in ids if gid not in picked_set]
    picked.extend(draw(remainder, want - len(picked)))
    return picked


def _lens_ids(
    db: ReadDb, languages: list[str] | None, permissive_only: bool, active_only: bool,
) -> set[int] | frozenset[int] | None:
    """Visible ids passing the Discover lenses, or `None` when no lens is active."""
    langs = [x.strip() for x in languages or [] if x and x.strip()]
    if not (langs or permissive_only or active_only):
        return None
    anchor = date.fromisoformat(day) if (day := db.latest_day()) else date.today()
    return matching_ids(db, RepoFilters(
        languages=langs,
        license_kinds=["permissive"] if permissive_only else [],
        pushed_after=anchor - timedelta(days=30) if active_only else None,
    ))


def discover(
    db: ReadDb,
    seed: int,
    per: int = 6,
    theme: str | None = None,
    *,
    themes_filter: list[str] | None = None,
    languages: list[str] | None = None,
    permissive_only: bool = False,
    active_only: bool = False,
) -> dict:
    """Return seeded random repo shelves for the Discover view.

    `themes_filter` selects (and orders) shelves; `theme` is the single-shelf form. The lens
    arguments restrict every shelf to matching repos, and `total` counts only those."""
    theme = theme or None
    keys = list(dict.fromkeys(k for k in themes_filter or [] if k))
    if keys:
        themes: tuple[Theme, ...] = tuple(_resolve_theme(k) for k in keys)
        seen: set[int] | None = set() if len(themes) > 1 else None
    elif theme is not None:
        themes = (_resolve_theme(theme),)
        seen = None
    else:
        themes = DISCOVER_THEMES
        seen = set()
    allowed = _lens_ids(db, languages, permissive_only, active_only)

    shelves: list[tuple[Theme, int, list[int]]] = []
    for t in themes:
        ids = theme_ids(db, t)
        if allowed is not None:
            ids = tuple(gid for gid in ids if gid in allowed)
        if not ids:
            continue
        want = max(0, min(per, len(ids)))
        rng = random.Random(f"{seed}:{t.key}")
        weighted = t.any_topics or t.rule == "random"
        picked = _sample_shelf_ids(ids, want, rng, seen, _discover_quality(db)[1] if weighted else None)
        if seen is not None:
            seen.update(picked)
        shelves.append((t, len(ids), picked))

    all_picked = list(dict.fromkeys(gid for _, _, picked in shelves for gid in picked))
    by_id = {d["ghr_id"]: d for d in enrich_dtos(db, dtos_for_ids(db, all_picked))}
    return {
        "seed": seed,
        "themes": [
            {
                "key": t.key,
                "title": t.title,
                "blurb": t.blurb,
                "total": total,
                "items": [by_id[gid] for gid in picked if gid in by_id],
            }
            for t, total, picked in shelves
        ],
    }


def discover_niches(
    db: ReadDb,
    *,
    languages: list[str] | None = None,
    permissive_only: bool = False,
    active_only: bool = False,
    limit: int = 8,
    min_repos: int = NICHE_MIN_REPOS,
) -> dict:
    """Topics whose repos gained the most stars over 7 days. A niche needs `min_repos` gaining
    repos; language names are not niches. Built from the cached gain snapshot and the narrow
    `repo_facts` table (or `repos` on old databases), never a full scan."""
    snap = gain_snapshot(db, 7)
    if snap is None:
        return {"niches": []}
    allowed = _lens_ids(db, languages, permissive_only, active_only)
    cand = [gid for gid, g in snap.gains.items() if g > 0 and (allowed is None or gid in allowed)]
    cand.sort(key=lambda gid: -snap.gains[gid])
    cand = cand[:3000]

    table, name_col, lang_col = (
        ("repo_facts", "full_name", "language") if db.has_facts else ("repos", "full_name", "lower(language)")
    )
    by_topic: dict[str, list[tuple[int, str]]] = {}
    langs: set[str] = set()
    for i in range(0, len(cand), 500):
        batch = cand[i:i + 500]
        marks = ",".join("?" * len(batch))
        for gid, name, lang, topics in db.query(
            f"SELECT ghr_id, {name_col}, {lang_col}, topics FROM {table} WHERE ghr_id IN ({marks})", batch,
        ):
            if lang:
                langs.add(lang.lower())
            for topic in {t.lower() for t in _topics(topics) if t}:
                by_topic.setdefault(topic, []).append((gid, name))

    niches = []
    for topic, members in by_topic.items():
        if topic in langs or len(members) < min_repos:
            continue
        gains = sorted((snap.gains[gid] for gid, _ in members), reverse=True)
        _, top_name = max(members, key=lambda m: (snap.gains[m[0]], -m[0]))
        niches.append({
            "topic": topic,
            "repos": len(members),
            "gain_7d": sum(gains),
            "median_gain": int(statistics.median(gains)),
            "top_repo": top_name,
        })
    niches.sort(key=lambda n: (-n["gain_7d"], -n["repos"], n["topic"]))
    return {"niches": niches[:limit]}


# ---- explore pages: topics, curated lists, languages ----
EXPLORE_ACTIVE_DAYS = 90  # "active" = pushed to within this many days of the newest snapshot
EXPLORE_DETAIL_REPOS = 500  # a list detail hydrates at most this many repos (the most starred)
OTHER_SECTION = "Other"


_TOPIC_SORTS = {
    "gain_7d": lambda c: (-c["gain_7d"], -c["repos"], c["topic"]),
    "repos": lambda c: (-c["repos"], -c["total_stars"], c["topic"]),
    "stars": lambda c: (-c["total_stars"], c["topic"]),
}


def _explore_data(db: ReadDb) -> dict:
    """Per-database-version aggregates behind the explore pages: every visible repo's narrow facts,
    plus per-topic, per-language and per-list roll-ups. Built from `repo_facts` when it is ready,
    else from `repos` (old databases); `repo_lists` only when the enrichment tables exist."""
    version = db.data_version()
    cached = db.memo_get(version, "explore")
    if cached is not None:
        return cached
    with _one_build(db._build_lock, db):
        cached = db.memo_get(version, "explore")
        if cached is not None:
            return cached
        data = _build_explore(db)
        if db.data_version() == version:
            db.memo_put(version, "explore", data)
        return data


def _build_explore(db: ReadDb) -> dict:
    use_lang_raw = db.has_facts_lang_raw
    if use_lang_raw:
        sql = (
            "SELECT ghr_id, full_name, stars, language, topics, pushed_at, license, language_raw "
            "FROM repo_facts"
        )
    elif db.has_facts:
        sql = "SELECT ghr_id, full_name, stars, language, topics, pushed_at, license FROM repo_facts"
    else:
        sql = ("SELECT ghr_id, full_name, stars, lower(language), topics, pushed_at, license "
               f"FROM repos WHERE {VISIBLE}")
    day = db.latest_day()
    anchor = date.fromisoformat(day) if day else date.today()
    cutoff = (anchor - timedelta(days=EXPLORE_ACTIVE_DAYS)).isoformat()
    snap = gain_snapshot(db, 7)
    gains = snap.gains if snap else {}
    # id -> (name, stars, language (lowercase), topics, active, permissive, gain_7d)
    rows: dict[int, tuple] = {}
    spellings: dict[str, Counter] = {}
    for rec in db.query(sql):
        gid, name, stars, lang, topics, pushed, lic = rec[:7]
        rows[gid] = (
            name, stars or 0, lang or None,
            tuple(sorted({t.lower() for t in _topics(topics) if t})),
            bool(pushed) and pushed[:10] >= cutoff, license_kind(lic) == "permissive",
            gains.get(gid, 0),
        )
        if use_lang_raw and lang and rec[7]:
            spellings.setdefault(lang, Counter())[rec[7]] += 1
    if not use_lang_raw:
        # Fallback for older databases whose `repo_facts` lacks `language_raw`.
        for lang, n in db.query(
            "SELECT language, COUNT(*) FROM repos WHERE language IS NOT NULL "
            "AND language <> '' GROUP BY language"
        ):
            spellings.setdefault(lang.lower(), Counter())[lang] += n
    display = {k: min(c, key=lambda s: (-c[s], s.isupper(), s)) for k, c in spellings.items()}

    def top_repos(ids, n):
        best = heapq.nlargest(n, ids, key=lambda g: (rows[g][6], rows[g][1], -g))
        return [{"full_name": rows[g][0], "stars": rows[g][1], "gain_7d": rows[g][6]} for g in best]

    def rollup(ids: list[int]) -> dict:
        n = len(ids)
        return {
            "repos": n, "total_stars": sum(rows[g][1] for g in ids),
            "gain_7d": sum(rows[g][6] for g in ids),
            "active_pct": round(100 * sum(rows[g][4] for g in ids) / n) if n else 0,
            "permissive_pct": round(100 * sum(rows[g][5] for g in ids) / n) if n else 0,
        }

    def dominant(ids) -> str | None:
        c = Counter(rows[g][2] for g in ids if rows[g][2])
        if not c:
            return None
        best = min(c, key=lambda k: (-c[k], k))
        return display.get(best, best)

    by_topic: dict[str, list[int]] = {}
    by_lang: dict[str, list[int]] = {}
    light: dict[str, list[int]] = {}  # topic -> [repos, total_stars, gain_7d]
    for gid, r in rows.items():
        for t in r[3]:
            by_topic.setdefault(t, []).append(gid)
            tot = light.setdefault(t, [0, 0, 0])
            tot[0] += 1
            tot[1] += r[1]
            tot[2] += r[6]
        if r[2]:
            by_lang.setdefault(r[2], []).append(gid)

    # Light cards carry what the sorts need; the full card (roll-up, language, top repos) is built
    # on demand for the few topics a page shows (`_topic_card`).
    topic_cards = [{"topic": t, "repos": n, "total_stars": st, "gain_7d": g}
                   for t, (n, st, g) in light.items()]

    lang_cards = []
    for lang, ids in by_lang.items():
        roll = rollup(ids)
        topics = Counter(t for g in ids for t in rows[g][3] if t != lang)
        lang_cards.append({
            "language": display.get(lang, lang), **roll,
            "top_topics": [t for t, _ in sorted(topics.items(), key=lambda kv: (-kv[1], kv[0]))[:5]],
            "top_repos": top_repos(ids, 3),
        })

    lists = _build_lists(db, rows, top_repos, rollup) if db.has_enrich else {}
    topic_sorted = {k: sorted(topic_cards, key=fn) for k, fn in _TOPIC_SORTS.items()}
    return {"rows": rows, "display": display, "by_topic": by_topic, "by_lang": by_lang,
            "topic_cards": topic_cards, "topic_sorted": topic_sorted,
            "lang_cards": lang_cards, "lists": lists,
            "top_repos": top_repos, "rollup": rollup, "dominant": dominant, "topic_full": {}}


def _build_lists(db: ReadDb, rows: dict, top_repos, rollup) -> dict[str, dict]:
    """Directory card + member sections per visible Awesome list, keyed by lowercase full_name."""
    members: dict[int, list[tuple[int, str | None]]] = {}
    for list_id, gid, section in db.query("SELECT list_id, ghr_id, section FROM repo_lists"):
        if gid in rows:
            members.setdefault(list_id, []).append((gid, (section or "").strip() or None))
    ids = list(members)
    meta: dict[int, tuple] = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        for r in db.query(
            "SELECT ghr_id, full_name, description, stars, pushed_at, url FROM repos "
            f"WHERE {VISIBLE} AND ghr_id IN ({','.join('?' * len(part))})", part,
        ):
            meta[r[0]] = tuple(r)
    out: dict[str, dict] = {}
    for list_id, mem in members.items():
        if list_id not in meta:
            continue
        _, name, desc, stars, pushed, url = meta[list_id]
        gids = [g for g, _ in mem]
        sections = Counter(s for _, s in mem if s)
        ordered = [{"name": n, "count": c}
                   for n, c in sorted(sections.items(), key=lambda kv: (-kv[1], kv[0]))]
        roll = rollup(gids)
        best = heapq.nlargest(4, gids, key=lambda g: (rows[g][1], -g))
        out[name.lower()] = {
            "card": {
                "full_name": name, "description": desc, "list_stars": stars or 0,
                "pushed_at": pushed, "curated_repos": len(gids), "sections_count": len(ordered),
                "gain_7d": roll["gain_7d"], "active_pct": roll["active_pct"],
                "top_sections": ordered[:4],
                "sample_repos": [{"full_name": rows[g][0], "stars": rows[g][1]} for g in best],
            },
            "url": url, "sections": ordered, "members": mem,
        }
    return out


def _topic_card(d: dict, topic: str) -> dict:
    """The full directory card for one topic, built once per data version."""
    card = d["topic_full"].get(topic)
    if card is None:
        ids = d["by_topic"][topic]
        roll = d["rollup"](ids)
        card = d["topic_full"][topic] = {
            "topic": topic, "repos": roll["repos"], "total_stars": roll["total_stars"],
            "gain_7d": roll["gain_7d"], "active_pct": roll["active_pct"],
            "top_language": d["dominant"](ids), "top_repos": d["top_repos"](ids, 3),
        }
    return card


def explore_topics(db: ReadDb, *, q: str = "", sort: str = "gain_7d", limit: int = 60,
                   focus: str | None = None) -> dict:
    """Topic directory: one card per topic over visible repos. With `focus`, also the co-occurring
    topics and language mix of that topic (its card is always among the items)."""
    d = _explore_data(db)
    needle = q.strip().lower()
    ordered = d["topic_sorted"].get(sort) or d["topic_sorted"]["gain_7d"]  # presorted per build
    cards = [c for c in ordered if needle in c["topic"]] if needle else ordered
    items = [_topic_card(d, c["topic"]) for c in cards[:max(limit, 0)]]
    out: dict = {"total_topics": len(cards), "items": items}
    topic = (focus or "").strip().lower()
    if topic:
        members = d["by_topic"].get(topic, [])
        if members and not any(c["topic"] == topic for c in items):
            out["items"] = [_topic_card(d, topic), *items]
        rows = d["rows"]
        related = Counter(t for g in members for t in rows[g][3] if t != topic)
        out["related_topics"] = [{"topic": t, "count": n} for t, n in
                                 sorted(related.items(), key=lambda kv: (-kv[1], kv[0]))[:12]]
        langs = Counter(d["display"].get(rows[g][2], rows[g][2]) for g in members if rows[g][2])
        out["language_breakdown"] = [{"language": k, "count": n} for k, n in
                                     sorted(langs.items(), key=lambda kv: (-kv[1], kv[0]))]
    return out


def explore_lists(db: ReadDb, *, q: str = "", sort: str = "repos", limit: int = 60) -> dict:
    """Awesome-list directory: one card per list that has visible curated repos."""
    needle = q.strip().lower()
    cards = [v["card"] for v in _explore_data(db)["lists"].values()
             if not needle or needle in v["card"]["full_name"].lower()
             or needle in (v["card"]["description"] or "").lower()]
    keys = {
        "repos": lambda c: (-c["curated_repos"], -c["list_stars"], c["full_name"]),
        "stars": lambda c: (-c["list_stars"], c["full_name"]),
        "gain_7d": lambda c: (-c["gain_7d"], -c["curated_repos"], c["full_name"]),
    }
    if sort == "pushed":
        cards = sorted(cards, key=lambda c: c["full_name"])
        cards.sort(key=lambda c: c["pushed_at"] or "", reverse=True)
    else:
        cards = sorted(cards, key=keys.get(sort, keys["repos"]))
    return {"total_lists": len(cards), "items": cards[:max(limit, 0)]}


def explore_list_detail(db: ReadDb, full_name: str) -> dict | None:
    """One Awesome list: its card, chapters (`sections`) and its most starred curated repos, each
    with `list_section`. `None` when `full_name` is not a (visible) list."""
    entry = _explore_data(db)["lists"].get(full_name.strip().lower())
    if entry is None:
        return None
    rows = _explore_data(db)["rows"]
    mem = sorted(entry["members"], key=lambda m: (-rows[m[0]][1], m[0]))[:EXPLORE_DETAIL_REPOS]
    section_of = dict(mem)
    dtos = enrich_dtos(db, dtos_for_ids(db, [g for g, _ in mem]))
    for dto in dtos:
        dto["list_section"] = section_of.get(dto["ghr_id"])
    return {**entry["card"], "url": entry["url"], "sections": entry["sections"], "repos": dtos}


def explore_languages(db: ReadDb, *, q: str = "", sort: str = "repos",
                      focus: str | None = None) -> dict:
    """Language directory over visible repos. With `focus`, only that language's card, with more
    top topics and repos for a hub page. Totals always cover every language."""
    d = _explore_data(db)
    all_cards = d["lang_cards"]
    out_totals = {
        "total_languages": len(all_cards),
        "total_repos": sum(c["repos"] for c in all_cards),
        "total_gain_7d": sum(c["gain_7d"] for c in all_cards),
    }
    lang = (focus or "").strip().lower()
    if lang:
        cards = [c for c in all_cards if c["language"].lower() == lang]
        if cards:
            ids = d["by_lang"][lang]
            rows = d["rows"]
            topics = Counter(t for g in ids for t in rows[g][3] if t != lang)
            cards = [{**cards[0],
                      "top_topics": [t for t, _ in
                                     sorted(topics.items(), key=lambda kv: (-kv[1], kv[0]))[:20]],
                      "top_repos": d["top_repos"](ids, 12)}]
        return {**out_totals, "items": cards}
    needle = q.strip().lower()
    cards = [c for c in all_cards if needle in c["language"].lower()] if needle else all_cards
    keys = {
        "repos": lambda c: (-c["repos"], -c["total_stars"], c["language"]),
        "gain_7d": lambda c: (-c["gain_7d"], -c["repos"], c["language"]),
        "stars": lambda c: (-c["total_stars"], c["language"]),
    }
    return {**out_totals, "items": sorted(cards, key=keys.get(sort, keys["repos"]))}
