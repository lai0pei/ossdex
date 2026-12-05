"""Keyword search: FTS5 over README chunks plus a lexical pass over names/topics/descriptions,
fused with Reciprocal Rank Fusion."""

from __future__ import annotations

import json
import re

from .db import VISIBLE, ReadDb
from .repo_query import (
    RepoFilters,
    dtos_for_ids,
    gain_expr,
    gain_snapshot,
    matching_ids,
    where_clause,
)

RRF_K = 60
CANDIDATES = 300
LEXICAL_WEIGHT = 1.0

STOPWORDS = frozenset(
    ["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "i", "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "what", "which", "who", "with", "would", "could", "should", "can", "do", "does", "did", "me", "my", "show", "list", "find", "give", "tell", "about", "any", "some", "good", "best", "top", "projects", "project", "repos", "repo", "repositories"]
)


def fts_query(q: str) -> str | None:
    """Quote every word so user text can't break FTS5 syntax; OR them together."""
    terms = re.findall(r"\w+", q)
    return " OR ".join(f'"{t}"' for t in terms) if terms else None


def query_terms(q: str) -> list[str]:
    words = re.findall(r"\w+", q.lower())
    terms = [w for w in words if w not in STOPWORDS and len(w) > 1]
    return terms or words


MAX_LEXICAL_TERMS = 8  # a long query (find_similar sends a repo's whole description + topics)
MAX_WITHIN = 8  # maximum chained refine-search keywords


def _lexical(db: ReadDb, terms: list[str], allowed: set[int] | None) -> list[tuple[int, float, str]]:
    """Repos whose topics / name / description mention a query term: (ghr_id, score, reason).

    SQL first narrows the table to rows containing a term as a substring in the name, description,
    topics or language: a superset of everything the scoring below can match (it needs a substring
    or a word-start match in one of them, or an exact language). Only those rows are scored in Python."""
    terms = list(dict.fromkeys(terms))[:MAX_LEXICAL_TERMS]
    if not terms:
        return []
    patterns = [(t, re.compile(rf"\b{re.escape(t)}", re.IGNORECASE)) for t in terms]
    conds, params = [], []
    if all(t.isascii() for t in terms):  # SQLite's lower() is ASCII-only: don't prefilter otherwise
        for t in terms:
            conds.append("instr(lower(full_name), ?) > 0 OR instr(lower(description), ?) > 0 "
                         "OR instr(lower(topics), ?) > 0 OR lower(language) = ?")
            params += [t, t, t, t]
    where = f" AND ({' OR '.join(conds)})" if conds else ""
    out = []
    for r in db.query("SELECT ghr_id, full_name, description, topics, language FROM repos "
                      f"WHERE {VISIBLE}{where}", params):
        if allowed is not None and r["ghr_id"] not in allowed:
            continue
        name = r["full_name"].lower()
        desc = (r["description"] or "").lower()
        topics_raw = (r["topics"] or "").lower()
        topics: set[str] | None = None
        lang = (r["language"] or "").lower()
        score, reason = 0.0, ""
        for t, pat in patterns:
            if t in topics_raw:
                if topics is None:
                    try:
                        topics = {x.lower() for x in json.loads(r["topics"] or "[]") if isinstance(x, str)}
                    except ValueError:
                        topics = set()
                if t in topics or any(t in x for x in topics if len(t) > 3):
                    score += 3
                    reason = reason or "topic"
            if pat.search(name):
                score += 2
                reason = reason or "name"
            if t == lang:
                score += 1.5
            if pat.search(desc):
                score += 1
                reason = reason or "description"
        if score:
            out.append((r["ghr_id"], score, reason))
    out.sort(key=lambda x: (-x[1], x[0]))
    return out[:CANDIDATES]


def search(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    limit: int = 20,
) -> list[dict]:
    """Ranked repo DTOs (see repo_query.rows_to_dtos) plus `score`, `why` and `snippet`."""
    f = filters or RepoFilters()
    where, wparams = where_clause(f, db.latest_day())
    has_filters = where != VISIBLE
    allowed = matching_ids(db, f)
    if not allowed:
        return []
    terms = query_terms(q)

    # chunk-level candidate lists -> {chunk key: (ghr_id, kind)}
    chunk_info: dict[str, tuple[int, str]] = {}
    bm25_keys: list[str] = []
    match = fts_query(" ".join(terms))
    if match:
        if has_filters:
            rows = db.query(
                "SELECT f.rowid AS id, c.ghr_id, c.kind "
                "FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
                f"WHERE chunks_fts MATCH ? AND c.ghr_id IN (SELECT r.ghr_id FROM repos r WHERE {where}) "
                "ORDER BY bm25(chunks_fts) LIMIT ?",
                [match, *wparams, CANDIDATES],
            )
        else:
            rows = db.query(
                "SELECT f.rowid AS id, c.ghr_id, c.kind FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
                "WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?", (match, CANDIDATES),
            )
        for r in rows:
            if r["ghr_id"] in allowed:
                key = f"c{r['id']}"
                chunk_info[key] = (r["ghr_id"], r["kind"])
                bm25_keys.append(key)
        bm25_keys = bm25_keys[:100]

    scores: dict[str, float] = {}
    via: dict[str, set[str]] = {}
    for name, keys in (("keyword", bm25_keys),):
        for rank, key in enumerate(keys, start=1):
            scores[key] = scores.get(key, 0.0) + 1.0 / (RRF_K + rank)
            via.setdefault(key, set()).add(name)

    per_repo: dict[int, list[tuple[float, str]]] = {}
    for key, s in scores.items():
        per_repo.setdefault(chunk_info[key][0], []).append((s, key))
    repo_score: dict[int, float] = {}
    repo_why: dict[int, set[str]] = {}
    snippet_key: dict[int, str] = {}
    for g, lst in per_repo.items():
        lst.sort(reverse=True)
        repo_score[g] = lst[0][0] + (0.1 * lst[1][0] if len(lst) > 1 else 0.0)
        repo_why[g] = set().union(*(via[k] for _, k in lst))
        snippet_key[g] = next((k for _, k in lst if chunk_info[k][1] == "readme"), "")

    for rank, (g, _, reason) in enumerate(_lexical(db, terms, allowed), start=1):
        repo_score[g] = repo_score.get(g, 0.0) + LEXICAL_WEIGHT / (RRF_K + rank)
        repo_why.setdefault(g, set()).add(reason)

    top = sorted(repo_score.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]
    dtos = dtos_for_ids(db, [g for g, _ in top], f)
    snippets = _snippets(db, {g: snippet_key[g] for g, _ in top if snippet_key.get(g)})
    out = []
    for dto in dtos:
        g = dto["ghr_id"]
        out.append(dto | {"score": round(repo_score[g], 5), "why": sorted(repo_why[g]),
                          "snippet": snippets.get(g)})
    return out


def _snippets(db: ReadDb, keys: dict[int, str]) -> dict[int, str]:
    ids = [int(k[1:]) for k in keys.values() if k.startswith("c")]
    if not ids:
        return {}
    text = {r["id"]: r["text"] for r in db.query(
        f"SELECT id, text FROM chunks WHERE id IN ({','.join('?' * len(ids))})", ids)}
    out = {}
    for g, k in keys.items():
        t = text.get(int(k[1:]))
        if t:
            out[g] = (t.split("\n", 1)[1] if "\n" in t else t).strip()[:400]
    return out


def readme_sections(db: ReadDb, ghr_id: int, query: str, n: int = 3) -> list[dict]:
    """Best README chunks of one repo for a query, ranked by keyword overlap."""
    chunks = db.query("SELECT id, heading, text FROM chunks WHERE ghr_id = ? AND kind = 'readme' "
                      "ORDER BY ord", (ghr_id,))
    if not chunks:
        return []
    terms = set(query_terms(query))
    ranked = sorted(chunks, key=lambda c: -sum(t in c["text"].lower() for t in terms))
    return [{"heading": c["heading"], "text": c["text"]} for c in ranked[:n]]


def similar(db: ReadDb, full_name: str, filters: RepoFilters | None = None,
            limit: int = 10) -> dict | None:
    """Repos closest to `full_name` by keyword search on its description and topics:
    {"repos": [dto]}. None when the repo is not in the database."""
    row = db.one(f"SELECT ghr_id, description, topics, language FROM repos r "
                 f"WHERE lower(r.full_name) = lower(?) AND {VISIBLE}", (full_name,))
    if row is None:
        return None
    f = filters or RepoFilters()
    topics = " ".join(t for t in json.loads(row["topics"] or "[]") if isinstance(t, str))
    text = f"{row['description'] or ''} {topics}".strip() or full_name
    hits = [h for h in search(db, text, f, limit + 1) if h["ghr_id"] != row["ghr_id"]]
    return {"repos": hits[:limit], "note": "matched by keywords in the description and topics"}


def _name_match_rows(db: ReadDb, terms: list[str]) -> list:
    """Candidate `(ghr_id, name)` pairs matching every whitespace-separated term in `lower(full_name)`.
    Uses the `repos_full_name` covering index so wide README columns are never touched."""
    if all(t.isascii() for t in terms):
        conds = " AND ".join("instr(lower(full_name), ?) > 0" for _ in terms)
        return db.query(f"SELECT ghr_id, lower(full_name) AS name FROM repos WHERE {conds}", terms)
    rows = db.query("SELECT ghr_id, lower(full_name) AS name FROM repos")
    return [r for r in rows if all(t in r["name"] for t in terms)]


def _name_rank_tier(name: str, q_norm: str, word_pats: list[re.Pattern[str]]) -> int:
    """Rank tier (lower is better) for a repo's lowercased `owner/repo` name:
    0 = exact owner/repo or exact repo name
    1 = repo name starts with query
    2 = any term starts a word (at start, or after '/', '-', '_' or '.')
    3 = substring match"""
    _, _, slug = name.partition("/")
    if name == q_norm or slug == q_norm:
        return 0
    if slug.startswith(q_norm):
        return 1
    if any(pat.search(name) for pat in word_pats):
        return 2
    return 3


def _stars_for_ids(db: ReadDb, ids: list[int]) -> dict[int, int]:
    """Star counts for `ids`, reading from covering indexes when possible."""
    if not ids:
        return {}
    if len(ids) <= 500:
        marks = ",".join("?" * len(ids))
        return {r["ghr_id"]: r["stars"] or 0
                for r in db.query(f"SELECT ghr_id, stars FROM repos WHERE ghr_id IN ({marks})", ids)}
    wanted = set(ids)
    return {r["ghr_id"]: r["stars"] or 0
            for r in db.query("SELECT ghr_id, stars FROM repos") if r["ghr_id"] in wanted}


def _rank_name_ids(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    *,
    allowed: set[int] | None = None,
) -> list[int]:
    """Matching visible `ghr_id`s ordered by name-match tier, then stars descending."""
    terms = q.strip().lower().split()
    if not terms:
        return []
    f = filters or RepoFilters()
    if allowed is None:
        allowed = matching_ids(db, f)
    if not allowed:
        return []
    rows = [r for r in _name_match_rows(db, terms) if r["ghr_id"] in allowed]
    if not rows:
        return []
    q_norm = " ".join(terms)
    word_pats = [re.compile(rf"(?:^|[/\-_.]){re.escape(t)}") for t in dict.fromkeys(terms)]
    stars = _stars_for_ids(db, [r["ghr_id"] for r in rows])
    ranked = sorted(
        rows,
        key=lambda r: (_name_rank_tier(r["name"], q_norm, word_pats), -stars.get(r["ghr_id"], 0), r["ghr_id"]),
    )
    return [r["ghr_id"] for r in ranked]


def search_names(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    limit: int | None = 20,
) -> list[dict]:
    """Match repos by `owner/repo` name only, ranked by match closeness then stars."""
    ranked_ids = _rank_name_ids(db, q, filters)
    if limit is not None:
        ranked_ids = ranked_ids[:limit]
    dtos = dtos_for_ids(db, ranked_ids, filters)
    return [dto | {"why": ["name"], "snippet": None} for dto in dtos]


_GAIN_CHUNK_THRESHOLD = 2000


def _sort_ids_covering(db: ReadDb, ids: list[int], sort: str) -> list[int]:
    """Sort `ids` (already in relevance order) without scanning wide repo rows."""
    wanted = set(ids)
    if sort == "stars":
        vals = {r[0]: r[1] for r in db.query("SELECT ghr_id, stars FROM repos") if r[0] in wanted}
        return sorted(ids, key=lambda gid: -(vals.get(gid) or 0))
    if sort == "forks":
        vals = {r[0]: r[1] for r in db.query("SELECT ghr_id, forks FROM repos") if r[0] in wanted}
        return sorted(ids, key=lambda gid: -(vals.get(gid) or 0))
    if sort == "pushed":
        vals = {r[0]: r[1] for r in db.query("SELECT ghr_id, pushed_at FROM repos") if r[0] in wanted}
        return sorted(ids, key=lambda gid: (vals.get(gid) is None, tuple(-ord(c) for c in (vals.get(gid) or ""))))
    if sort == "created":
        vals = {r[0]: r[1] for r in db.query("SELECT ghr_id, created_at FROM repos") if r[0] in wanted}
        return sorted(ids, key=lambda gid: (vals.get(gid) is None, tuple(-ord(c) for c in (vals.get(gid) or ""))))
    if sort == "oldest":
        vals = {r[0]: r[1] for r in db.query("SELECT ghr_id, created_at FROM repos") if r[0] in wanted}
        return sorted(ids, key=lambda gid: (vals.get(gid) is None, vals.get(gid) or ""))
    # gain_1d / gain_7d / gain_30d
    days = int(sort.split("_")[1][:-1])
    snap = gain_snapshot(db, days, cached_only=len(ids) <= _GAIN_CHUNK_THRESHOLD)
    if snap is not None:
        gains = snap.gains
        return sorted(ids, key=lambda gid: (gid not in gains, -gains.get(gid, 0)))
    anchor = db.latest_day()
    if not anchor:
        return ids
    expr = gain_expr(days)
    chunk_gains: dict[int, int | None] = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        marks = ",".join("?" * len(part))
        for r in db.query(f"SELECT r.ghr_id, {expr} FROM repos r WHERE r.ghr_id IN ({marks})",
                          [anchor, *part]):
            chunk_gains[r[0]] = r[1]
    return sorted(ids, key=lambda gid: (chunk_gains.get(gid) is None, -(chunk_gains.get(gid) or 0)))


def _readme_match(
    db: ReadDb,
    terms: list[str],
    allowed: set[int],
    *,
    rank: bool = True,
) -> tuple[list[int], dict[int, int]]:
    """Visible repos whose README chunks contain every term (possibly across different chunks).
    When `rank=True`, returns repos ordered by best BM25 chunk score plus `{ghr_id: best_chunk_id}`.
    When `rank=False`, skips full-DB BM25 and returns `(sorted_ids, {})`."""
    terms = list(dict.fromkeys(terms))[:MAX_LEXICAL_TERMS]
    if not terms or not allowed:
        return [], {}

    if len(terms) == 1 and rank:
        match = fts_query(terms[0])
        if not match:
            return [], {}
        best: dict[int, int] = {}
        ranked: list[int] = []
        for r in db.query(
            "SELECT f.rowid AS id, c.ghr_id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
            "WHERE chunks_fts MATCH ? AND c.kind = 'readme' ORDER BY bm25(chunks_fts)",
            (match,),
        ):
            gid = r[1]
            if gid in allowed and gid not in best:
                best[gid] = r[0]
                ranked.append(gid)
        return ranked, best

    inter = set(allowed)
    for t in terms:
        m = fts_query(t)
        if not m:
            return [], {}
        hits = {
            r[0]
            for r in db.query(
                "SELECT DISTINCT c.ghr_id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
                "WHERE chunks_fts MATCH ? AND c.kind = 'readme'",
                (m,),
            )
        }
        inter &= hits
        if not inter:
            return [], {}

    if not rank:
        return sorted(inter), {}

    match_or = fts_query(" ".join(terms))
    if not match_or:
        return sorted(inter), {}
    best = {}
    ranked = []
    for r in db.query(
        "SELECT f.rowid AS id, c.ghr_id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
        "WHERE chunks_fts MATCH ? AND c.kind = 'readme' ORDER BY bm25(chunks_fts)",
        (match_or,),
    ):
        gid = r[1]
        if gid in inter and gid not in best:
            best[gid] = r[0]
            ranked.append(gid)
            if len(ranked) == len(inter):
                break
    return ranked, best


def _term_patterns(terms: list[str]) -> tuple[re.Pattern[str] | None, re.Pattern[str] | None]:
    clean = list(dict.fromkeys(t for t in terms if t))
    if not clean:
        return None, None
    exact = re.compile(
        r"\b(?:" + "|".join(re.escape(t) for t in sorted(clean, key=len, reverse=True)) + r")",
        re.IGNORECASE,
    )
    stems = [t[: max(3, len(t) - 2)] for t in clean if len(t) >= 4]
    fuzzy = (
        re.compile(
            r"\b(?:" + "|".join(re.escape(s) for s in sorted(set(stems), key=len, reverse=True)) + r")",
            re.IGNORECASE,
        )
        if stems
        else None
    )
    return exact, fuzzy


def _center_snippet(
    text: str,
    heading: str | None,
    exact_pat: re.Pattern[str] | None,
    fuzzy_pat: re.Pattern[str] | None,
    *,
    max_len: int = 240,
) -> str:
    """Build a compact single-paragraph excerpt centered around the first matching term."""
    body = text.split("\n", 1)[1] if "\n" in text else text
    clean_body = re.sub(r"\s+", " ", body).strip()
    clean_heading = re.sub(r"\s+", " ", heading).strip() if heading else ""

    match = None
    if clean_body:
        if exact_pat is not None:
            match = exact_pat.search(clean_body)
        if match is None and fuzzy_pat is not None:
            match = fuzzy_pat.search(clean_body)

    if match is not None:
        source = clean_body
        idx = match.start()
    else:
        source = f"{clean_heading} — {clean_body}" if (clean_heading and clean_body) else (clean_heading or clean_body)
        if not source:
            return ""
        m_src = (exact_pat.search(source) if exact_pat is not None else None) or (
            fuzzy_pat.search(source) if fuzzy_pat is not None else None
        )
        idx = m_src.start() if m_src is not None else 0

    if len(source) <= max_len:
        return source

    start = max(0, idx - 60)
    end = min(len(source), start + max_len)
    if end == len(source):
        start = max(0, end - max_len)
    if start > 0:
        sp = source.find(" ", start, idx)
        if sp != -1:
            start = sp + 1
    if end < len(source):
        sp = source.rfind(" ", idx, end)
        if sp > start + 40:
            end = sp
    excerpt = source[start:end].strip()
    if start > 0:
        excerpt = f"…{excerpt}"
    if end < len(source):
        excerpt = f"{excerpt}…"
    return excerpt


def _refine_within(
    db: ReadDb,
    within: list[str],
    allowed: set[int],
) -> tuple[set[int], set[int], list[tuple[set[int], list[str]]]]:
    """Narrow `allowed` sequentially by each locked keyword (name substring OR README whole words).
    Returns `(matched_ids, used_readme_ids, readme_steps)` without mutating `allowed`."""
    keywords = [k.strip() for k in within if k and k.strip()][:MAX_WITHIN]
    current = set(allowed)
    used_readme: set[int] = set()
    readme_steps: list[tuple[set[int], list[str]]] = []
    for kw in keywords:
        if not current:
            break
        name_terms = kw.lower().split()
        name_hits = {r["ghr_id"] for r in _name_match_rows(db, name_terms) if r["ghr_id"] in current}
        remaining = current - name_hits
        readme_terms = query_terms(kw)
        if remaining and readme_terms:
            readme_only = set(_readme_match(db, readme_terms, remaining, rank=False)[0])
        else:
            readme_only = set()
        current = name_hits | readme_only
        if readme_only:
            used_readme |= readme_only
            readme_steps.append((readme_only, readme_terms))
    used_readme &= current
    return current, used_readme, readme_steps


def refine_ids(db: ReadDb, within: list[str], allowed: set[int]) -> set[int]:
    """Narrow `allowed` sequentially by each locked keyword (matching repo name or README)."""
    return _refine_within(db, within, allowed)[0]


def _readme_snippets(
    db: ReadDb,
    readme_page_ids: list[int],
    best_chunks: dict[int, int],
    terms: list[str],
    *,
    per_repo_terms: dict[int, list[str]] | None = None,
) -> dict[int, str]:
    """Match-centered README excerpts for README-matched repos on the current page."""
    if not readme_page_ids:
        return {}
    default_terms = list(dict.fromkeys(terms))[:MAX_LEXICAL_TERMS]
    pat_cache: dict[
        tuple[str, ...],
        tuple[re.Pattern[str] | None, re.Pattern[str] | None, list[re.Pattern[str]], list[re.Pattern[str]]],
    ] = {}

    def _patterns_for(gid: int):
        raw = per_repo_terms.get(gid) if per_repo_terms is not None else None
        clean = list(dict.fromkeys(raw))[:MAX_LEXICAL_TERMS] if raw else default_terms
        key = tuple(clean)
        cached = pat_cache.get(key)
        if cached is None:
            exact_pat, fuzzy_pat = _term_patterns(clean)
            term_pats = [re.compile(rf"\b{re.escape(t)}", re.IGNORECASE) for t in clean]
            stem_pats = [
                re.compile(rf"\b{re.escape(t[: max(3, len(t) - 2)])}", re.IGNORECASE)
                for t in clean
                if len(t) >= 4
            ]
            cached = (exact_pat, fuzzy_pat, term_pats, stem_pats)
            pat_cache[key] = cached
        return cached

    out: dict[int, str] = {}

    known_pairs = [(g, best_chunks[g]) for g in readme_page_ids if g in best_chunks]
    if known_pairs:
        cids = [cid for _, cid in known_pairs]
        marks = ",".join("?" * len(cids))
        by_id = {
            r["id"]: r
            for r in db.query(f"SELECT id, heading, text FROM chunks WHERE id IN ({marks})", cids)
        }
        for g, cid in known_pairs:
            row = by_id.get(cid)
            if row is not None:
                exact_pat, fuzzy_pat, _, _ = _patterns_for(g)
                snip = _center_snippet(row["text"], row["heading"], exact_pat, fuzzy_pat)
                if snip:
                    out[g] = snip

    missing = [g for g in readme_page_ids if g not in best_chunks]
    if missing:
        marks = ",".join("?" * len(missing))
        by_repo: dict[int, list] = {}
        for r in db.query(
            f"SELECT id, ghr_id, heading, text FROM chunks "
            f"WHERE ghr_id IN ({marks}) AND kind = 'readme' ORDER BY ghr_id, ord",
            missing,
        ):
            by_repo.setdefault(r["ghr_id"], []).append(r)
        for g in missing:
            chunks = by_repo.get(g)
            if not chunks:
                continue
            exact_pat, fuzzy_pat, term_pats, stem_pats = _patterns_for(g)

            def _chunk_score(row, _tp=term_pats, _sp=stem_pats) -> tuple[int, int]:
                body = row["text"].split("\n", 1)[1] if "\n" in row["text"] else row["text"]
                hay = f"{row['heading'] or ''}\n{body}"
                exact_hits = sum(1 for p in _tp if p.search(hay))
                stem_hits = sum(1 for p in _sp if p.search(hay))
                return (exact_hits, stem_hits)

            chosen = max(chunks, key=_chunk_score)
            snip = _center_snippet(chosen["text"], chosen["heading"], exact_pat, fuzzy_pat)
            if snip:
                out[g] = snip

    return out


def search_page(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    *,
    within: list[str] | None = None,
    readme: bool = False,
    sort: str = "relevance",
    page: int = 1,
    page_size: int = 50,
) -> tuple[list[dict], int]:
    """Return `(page_dtos, total)` for name search, optionally narrowed by `within` and/or READMEs."""
    f = filters or RepoFilters()
    allowed = matching_ids(db, f)
    if not allowed:
        return [], 0

    chips = [k.strip() for k in (within or []) if k and k.strip()][:MAX_WITHIN]
    used_readme: set[int] = set()
    readme_steps: list[tuple[set[int], list[str]]] = []
    if chips:
        allowed, used_readme, readme_steps = _refine_within(db, chips, allowed)
        if not allowed:
            return [], 0

    def _chip_terms_for(gid: int) -> list[str]:
        found: list[str] = []
        for step_ids, step_terms in readme_steps:
            if gid in step_ids:
                found.extend(step_terms)
        return list(dict.fromkeys(found))[:MAX_LEXICAL_TERMS]

    q_clean = q.strip()
    if not q_clean:
        if not chips:
            return [], 0
        total = len(allowed)
        base_ids = sorted(allowed)
        if sort == "relevance":
            by_stars = _sort_ids_covering(db, base_ids, "stars")
            ordered_ids = [g for g in by_stars if g not in used_readme] + [g for g in by_stars if g in used_readme]
        else:
            ordered_ids = _sort_ids_covering(db, base_ids, sort)
        start = max(page - 1, 0) * page_size
        page_ids = ordered_ids[start:start + page_size]
        dtos = dtos_for_ids(db, page_ids, f)
        readme_page_ids = [g for g in page_ids if g in used_readme]
        per_repo = {g: _chip_terms_for(g) for g in readme_page_ids}
        snippets = _readme_snippets(db, readme_page_ids, {}, [], per_repo_terms=per_repo) if readme_page_ids else {}
        return [
            dto | {
                "why": ["readme"] if dto["ghr_id"] in used_readme else ["name"],
                "snippet": snippets.get(dto["ghr_id"]),
            }
            for dto in dtos
        ], total

    name_ids = _rank_name_ids(db, q, f, allowed=allowed)
    name_set = set(name_ids)
    terms: list[str] = []
    best_chunks: dict[int, int] = {}
    if readme:
        terms = query_terms(q)
        readme_ids, best_chunks = _readme_match(db, terms, allowed, rank=(sort == "relevance"))
        ordered = name_ids + [g for g in readme_ids if g not in name_set]
    else:
        ordered = name_ids
    total = len(ordered)
    if not ordered:
        return [], 0
    ordered_ids = ordered if sort == "relevance" else _sort_ids_covering(db, ordered, sort)
    start = max(page - 1, 0) * page_size
    page_ids = ordered_ids[start:start + page_size]
    dtos = dtos_for_ids(db, page_ids, f)
    readme_page_ids = [g for g in page_ids if g not in name_set or g in used_readme]
    if readme_page_ids:
        if used_readme:
            per_repo = {
                g: (list(dict.fromkeys(terms + _chip_terms_for(g)))[:MAX_LEXICAL_TERMS]
                    if g not in name_set else _chip_terms_for(g))
                for g in readme_page_ids
            }
            q_best = {g: cid for g, cid in best_chunks.items() if g not in name_set}
            snippets = _readme_snippets(db, readme_page_ids, q_best, terms, per_repo_terms=per_repo)
        else:
            snippets = _readme_snippets(db, readme_page_ids, best_chunks, terms)
    else:
        snippets = {}

    def _row_why(gid: int) -> list[str]:
        if gid in name_set:
            return ["name", "readme"] if gid in used_readme else ["name"]
        return ["readme"]

    return [
        dto | {
            "why": _row_why(dto["ghr_id"]),
            "snippet": snippets.get(dto["ghr_id"]),
        }
        for dto in dtos
    ], total


def search_names_page(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    sort: str = "relevance",
    page: int = 1,
    page_size: int = 50,
) -> tuple[list[dict], int]:
    """Return `(page_dtos, total)` for a name-only search, hydrating only the requested page."""
    return search_page(db, q, filters, readme=False, sort=sort, page=page, page_size=page_size)


__all__ = [
    "fts_query",
    "query_terms",
    "readme_sections",
    "refine_ids",
    "search",
    "search_names",
    "search_names_page",
    "search_page",
    "similar",
]
