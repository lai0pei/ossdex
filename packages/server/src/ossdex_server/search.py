"""Keyword search: FTS5 over README chunks plus a lexical pass over names/topics/descriptions,
fused with Reciprocal Rank Fusion."""

from __future__ import annotations

import json
import math
import re
import unicodedata

from ossdex_core.text import UNSPACED_CLASS as _UNSPACED_CLASS
from ossdex_core.text import has_unspaced as _has_unspaced

from .db import VISIBLE, ReadDb, window_ok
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
README_BM25_LIMIT = 2000  # cap BM25 sorting in _readme_match; tail repos rank by stars
LEXICAL_WEIGHT = 1.0
POPULARITY_WEIGHT = 0.003  # x log10(stars); 0.005+ beats README-only matches in test_similar (see scripts/golden_search.py)
NAME_PIN_BOOST = 1.0  # an exact repo-name match always ranks first
AND_MIN_HITS = 20  # fewer AND matches than this get topped up with the OR query

# Query-side aliases; both directions are expanded before FTS and the lexical pass.
_SYNONYM_PAIRS = [
    ("k8s", "kubernetes"), ("js", "javascript"), ("ts", "typescript"), ("postgres", "postgresql"),
    ("llm", "large language model"), ("ml", "machine learning"), ("py", "python"),
    ("golang", "go"), ("db", "database"),
    ("向量数据库", "vector database"), ("大模型", "llm"), ("爬虫", "crawler"), ("数据库", "database"),
]
SYNONYMS: dict[str, list[str]] = {}
for _a, _b in _SYNONYM_PAIRS:
    SYNONYMS.setdefault(_a, []).append(_b)
    SYNONYMS.setdefault(_b, []).append(_a)

STOPWORDS = frozenset(
    ["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "i", "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "what", "which", "who", "with", "would", "could", "should", "can", "do", "does", "did", "me", "my", "show", "list", "find", "give", "tell", "about", "any", "some", "good", "best", "top", "projects", "project", "repos", "repo", "repositories"]
)


# Keep unspaced script runs separate from spaced-script word runs (preserving Indic vowel signs).
_TOKEN_RE = re.compile(
    rf"[{_UNSPACED_CLASS}]+|(?:[^\W{_UNSPACED_CLASS}]|[\u0300-\u036f\u0900-\u0d7f])+"
)
# Split mixed non-ASCII name/description queries on whitespace and script boundaries while keeping
# hyphens/slashes/dots inside ASCII runs (e.g. "AI工具" -> ["ai", "工具"], "acme/rag-kit" intact).
_MIXED_NAME_RE = re.compile(rf"[{_UNSPACED_CLASS}]+|[^{_UNSPACED_CLASS}\s]+")
_CJK_PUNCT_BREAK = frozenset("。！？，、；：")

FREQUENT_MIN_CHUNKS = 5000  # below this corpus size, never treat terms as too frequent
FREQUENT_RATIO = 0.15       # terms in >15% of chunks are dropped from multi-word README queries


def _normalize_query(q: str) -> str:
    return unicodedata.normalize("NFKC", q)


def _fold_diacritics(text: str) -> str:
    nfd = unicodedata.normalize("NFD", unicodedata.normalize("NFKC", text))
    return "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn").casefold()


def _tokenize_query(q: str) -> list[str]:
    norm = _normalize_query(q).lower()
    return _TOKEN_RE.findall(norm)


def _single_term_pattern(term: str) -> re.Pattern[str]:
    if _has_unspaced(term):
        return re.compile(re.escape(term), re.IGNORECASE)
    return re.compile(rf"\b{re.escape(term)}", re.IGNORECASE)


def fts_query(q: str) -> str | None:
    """Quote every word so user text can't break FTS5 syntax; OR them together."""
    terms = _tokenize_query(q)
    return " OR ".join(f'"{t}"' for t in terms) if terms else None


def query_terms(q: str) -> list[str]:
    words = _tokenize_query(q)
    terms = [w for w in words if w not in STOPWORDS and (len(w) > 1 or _has_unspaced(w))]
    return terms or words


def expand_synonyms(terms: list[str]) -> list[str]:
    out = list(terms)
    for t in terms:
        for alias in SYNONYMS.get(t, ()):
            out += _tokenize_query(alias)
    return list(dict.fromkeys(out))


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
    prepared = []
    for t in terms:
        unspaced = _has_unspaced(t)
        folded = t if (t.isascii() or unspaced) else _fold_diacritics(t)
        pat = _single_term_pattern(folded)
        prepared.append((t, folded, unspaced, pat))
    need_fold = any(not t.isascii() and not unspaced for t, _, unspaced, _ in prepared)

    conds, params = [], []
    use_facts = db.has_facts
    name_col = "r.full_name_lower" if use_facts else "lower(r.full_name)"
    lang_col = "r.language" if use_facts else "lower(r.language)"
    for t, _, unspaced, _ in prepared:  # one condition per term, so a mixed query still gets a prefilter
        if t.isascii():  # SQLite's lower() is ASCII-only
            conds.append(f"instr({name_col}, ?) > 0 OR instr(lower(r.description), ?) > 0 "
                         f"OR instr(lower(r.topics), ?) > 0 OR {lang_col} = ?")
            params += [t, t, t, t]
        elif unspaced:  # caseless scripts: direct instr()
            conds.append("instr(r.full_name, ?) > 0 OR instr(COALESCE(r.description, ''), ?) > 0 "
                         "OR instr(COALESCE(r.topics, ''), ?) > 0")
            params += [t, t, t]
        else:  # accented term: the scorer folds diacritics, SQL can't, so scan everything
            conds, params = [], []
            break
    if use_facts:
        where = f" WHERE {' OR '.join(conds)}" if conds else ""
        sql = f"SELECT r.ghr_id, r.full_name, r.description, r.topics, r.language FROM repo_facts r{where}"
    else:
        where = f" AND ({' OR '.join(conds)})" if conds else ""
        sql = (
            "SELECT r.ghr_id, r.full_name, r.description, r.topics, r.language "
            f"FROM repos r WHERE {VISIBLE}{where}"
        )
    out = []
    for r in db.query(sql, params):
        if allowed is not None and r["ghr_id"] not in allowed:
            continue
        name = _fold_diacritics(r["full_name"]) if need_fold else r["full_name"].lower()
        raw_desc = r["description"] or ""
        desc = _fold_diacritics(raw_desc) if need_fold else raw_desc.lower()
        raw_topics = r["topics"] or ""
        topics_raw = _fold_diacritics(raw_topics) if need_fold else raw_topics.lower()
        topics: set[str] | None = None
        lang = (r["language"] or "").lower()
        score, reason = 0.0, ""
        for t, folded, unspaced, pat in prepared:
            if folded in topics_raw:
                if topics is None:
                    try:
                        topics = {
                            (_fold_diacritics(x) if need_fold else x.lower())
                            for x in json.loads(raw_topics or "[]")
                            if isinstance(x, str)
                        }
                    except ValueError:
                        topics = set()
                if folded in topics or any(folded in x for x in topics if len(folded) > 3 or unspaced):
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


def _unspaced_chunk_hits(
    db: ReadDb,
    term: str,
    allowed: set[int] | None,
    *,
    readme_only: bool = True,
) -> tuple[set[int], dict[int, tuple[int, str]]]:
    """Find chunks containing an unspaced-script substring (Chinese/Japanese/Korean/Thai/...).
    When `chunks_cjk_fts` is available:
    - terms of >= 3 chars use the trigram FTS5 index directly;
    - 1-2 char terms scan only `chunks_cjk` (the unspaced-script subset) or `chunks_repo` when
      `allowed` is small.
    Falls back to scanning `chunks` directly on older databases.
    Returns `(matched_ghr_ids, {ghr_id: (best_chunk_id, kind)})` preferring heading matches."""
    kind_sql = "c.kind = 'readme' AND " if readme_only else ""
    kind_and = " AND c.kind = 'readme'" if readme_only else ""
    hits: set[int] = set()
    best: dict[int, tuple[int, str]] = {}
    heading_matched: set[int] = set()

    def _consume(rows) -> None:
        for r in rows:
            cid, gid, kind, heading = r[0], r[1], r[2], r[3]
            if allowed is not None and gid not in allowed:
                continue
            hits.add(gid)
            in_heading = bool(heading and term in heading)
            if gid not in best or (in_heading and gid not in heading_matched):
                best[gid] = (cid, kind)
                if in_heading:
                    heading_matched.add(gid)

    has_cjk = db.has_cjk_fts
    if has_cjk and len(term) >= 3:
        escaped = term.replace('"', '""')
        _consume(
            db.query(
                "SELECT c.id, c.ghr_id, c.kind, c.heading "
                "FROM chunks_cjk_fts f JOIN chunks c ON c.id = f.rowid "
                f"WHERE chunks_cjk_fts MATCH ?{kind_and}",
                (f'"{escaped}"',),
            )
        )
        return hits, best

    if allowed is not None and len(allowed) <= 1000:
        ids = sorted(allowed)
        cjk_join = "JOIN chunks_cjk j ON j.id = c.id " if has_cjk else ""
        for i in range(0, len(ids), 500):
            part = ids[i:i + 500]
            marks = ",".join("?" * len(part))
            _consume(
                db.query(
                    f"SELECT c.id, c.ghr_id, c.kind, c.heading FROM chunks c {cjk_join}"
                    f"WHERE c.ghr_id IN ({marks}) AND {kind_sql}"
                    "(instr(c.text, ?) > 0 OR instr(COALESCE(c.heading, ''), ?) > 0)",
                    [*part, term, term],
                )
            )
    elif has_cjk:
        _consume(
            db.query(
                "SELECT c.id, c.ghr_id, c.kind, c.heading "
                "FROM chunks_cjk j CROSS JOIN chunks c ON c.id = j.id "
                f"WHERE {kind_sql}(instr(c.text, ?) > 0 OR instr(COALESCE(c.heading, ''), ?) > 0)",
                (term, term),
            )
        )
    else:
        _consume(
            db.query(
                f"SELECT c.id, c.ghr_id, c.kind, c.heading FROM chunks c "
                f"WHERE {kind_sql}(instr(c.text, ?) > 0 OR instr(COALESCE(c.heading, ''), ?) > 0)",
                (term, term),
            )
        )
    return hits, best


def search(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    limit: int = 20,
) -> list[dict]:
    """Ranked repo DTOs (see repo_query.rows_to_dtos) plus `score`, `why` and `snippet`."""
    f = filters or RepoFilters()
    use_facts = db.has_facts
    table = "repo_facts" if use_facts else "repos"
    where, wparams = where_clause(f, db.latest_day(), use_facts=use_facts)
    has_filters = (where != "1 = 1") if use_facts else (where != VISIBLE)
    allowed = matching_ids(db, f)
    if not allowed:
        return []
    terms = query_terms(q)

    # chunk-level candidate lists -> {chunk key: (ghr_id, kind)}
    chunk_info: dict[str, tuple[int, str]] = {}
    bm25_keys: list[str] = []
    fts_terms = [t for t in terms if not _has_unspaced(t)]
    unspaced_terms = sorted(
        list(dict.fromkeys(t for t in terms if _has_unspaced(t)))[:MAX_LEXICAL_TERMS],
        key=len,
        reverse=True,
    )
    or_match = fts_query(" ".join(expand_synonyms(fts_terms)))
    and_match = (" AND ".join(f'"{t}"' for t in dict.fromkeys(fts_terms))
                 if len(set(fts_terms)) > 1 else None)

    def _fts_keys(match: str) -> list[str]:
        if has_filters:
            rows = db.query(
                "SELECT f.rowid AS id, c.ghr_id, c.kind "
                "FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
                f"WHERE chunks_fts MATCH ? AND c.ghr_id IN (SELECT r.ghr_id FROM {table} r WHERE {where}) "
                "ORDER BY bm25(chunks_fts, 1.0, 3.0) LIMIT ?",  # heading matches count 3x
                [match, *wparams, CANDIDATES],
            )
        else:
            rows = db.query(
                "SELECT f.id, c.ghr_id, c.kind "
                "FROM (SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ? "
                "ORDER BY bm25(chunks_fts, 1.0, 3.0) LIMIT ?) f "
                "JOIN chunks c ON c.id = f.id",
                (match, CANDIDATES),
            )
        keys = []
        for r in rows:
            if r["ghr_id"] in allowed:
                key = f"c{r['id']}"
                chunk_info[key] = (r["ghr_id"], r["kind"])
                keys.append(key)
        return keys

    if or_match:
        if and_match:  # chunks with every word first; the OR query only tops up a thin result
            bm25_keys = _fts_keys(and_match)
            if len(bm25_keys) < AND_MIN_HITS:
                have = set(bm25_keys)
                bm25_keys += [k for k in _fts_keys(or_match) if k not in have]
        else:
            bm25_keys = _fts_keys(or_match)
        bm25_keys = bm25_keys[:100]

    unspaced_keys: list[str] = []
    if unspaced_terms:
        repo_term_hits: dict[int, int] = {}
        repo_chunk: dict[int, tuple[int, str]] = {}
        for t in unspaced_terms:
            hits, best = _unspaced_chunk_hits(db, t, allowed, readme_only=False)
            for gid in hits:
                repo_term_hits[gid] = repo_term_hits.get(gid, 0) + 1
                prev = repo_chunk.get(gid)
                cand = best[gid]
                if prev is None or (prev[1] != "readme" and cand[1] == "readme"):
                    repo_chunk[gid] = cand
        if repo_term_hits:
            stars = _stars_for_ids(db, list(repo_term_hits))
            ranked_gids = sorted(
                repo_term_hits,
                key=lambda g: (-repo_term_hits[g], -stars.get(g, 0), g),
            )[:100]
            for gid in ranked_gids:
                cid, kind = repo_chunk[gid]
                key = f"c{cid}"
                chunk_info[key] = (gid, kind)
                unspaced_keys.append(key)

    scores: dict[str, float] = {}
    via: dict[str, set[str]] = {}
    for name, keys in (("keyword", bm25_keys), ("keyword", unspaced_keys)):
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

    for rank, (g, _, reason) in enumerate(_lexical(db, expand_synonyms(terms), allowed), start=1):
        repo_score[g] = repo_score.get(g, 0.0) + LEXICAL_WEIGHT / (RRF_K + rank)
        repo_why.setdefault(g, set()).add(reason)

    # An exact repo-name match goes first: the most-starred repo called `q` (or `owner/q`), and the
    # same for each one-word alias ("k8s" also pins kubernetes/kubernetes). 0.01 x log10(stars)
    # orders the pins, so the big project beats a tiny repo that happens to share the literal name.
    q_name = _normalize_query(q).strip().lower()
    if q_name and " " not in q_name and q_name.isascii():
        for name in [q_name, *(a for a in SYNONYMS.get(q_name, ()) if " " not in a)]:
            like_pat = "%/" + re.sub(r"([%_\\])", r"\\\1", name)
            if use_facts:
                # Select ghr_id only so SQLite uses the covering `repo_facts_name` index instead of
                # scanning all of `repo_facts` to read `stars`.
                cand_ids = [
                    r[0]
                    for r in db.query(
                        "SELECT r.ghr_id FROM repo_facts r "
                        "WHERE r.full_name_lower = ? OR r.full_name_lower LIKE ? ESCAPE '\\'",
                        (name, like_pat),
                    )
                    if r[0] in allowed
                ]
                cand_stars = _stars_for_ids(db, cand_ids)
                pinned_id = max(cand_ids, key=lambda gid: cand_stars.get(gid, 0), default=None)
                pinned_stars = cand_stars.get(pinned_id, 0) if pinned_id is not None else 0
            else:
                pinned_id, pinned_stars = None, -1
                for r in db.query(
                    "SELECT ghr_id, stars FROM repos r WHERE (lower(r.full_name) = ? "
                    f"OR lower(r.full_name) LIKE ? ESCAPE '\\') AND {where}",
                    [name, like_pat, *wparams],
                ):
                    if r["ghr_id"] in allowed and (r["stars"] or 0) > pinned_stars:
                        pinned_id, pinned_stars = r["ghr_id"], r["stars"] or 0
            if pinned_id is not None:
                repo_score[pinned_id] = (
                    repo_score.get(pinned_id, 0.0) + NAME_PIN_BOOST
                    + 0.01 * math.log10(max(pinned_stars, 1))
                )
                repo_why.setdefault(pinned_id, set()).add("name")

    stars = _stars_for_ids(db, list(repo_score))
    for g in repo_score:
        repo_score[g] += POPULARITY_WEIGHT * math.log10(max(stars.get(g, 0), 1))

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


README_SECTION_MAX = 3  # chunks returned per get_readme_section call
README_SECTION_CHARS = 1500  # characters per returned chunk


def _clip(text: str, limit: int) -> str:
    """Cut at a whitespace boundary within `limit` characters, marking the cut."""
    if len(text) <= limit:
        return text
    cut = text[:limit]
    sp = max(cut.rfind(" "), cut.rfind("\n"))
    if sp > limit * 0.6:
        cut = cut[:sp]
    return cut.rstrip() + " …"


def readme_sections(db: ReadDb, ghr_id: int, query: str, n: int = 3) -> list[dict]:
    """Best README chunks of one repo for a query, ranked by keyword overlap."""
    chunks = db.query("SELECT id, heading, text FROM chunks WHERE ghr_id = ? AND kind = 'readme' "
                      "ORDER BY ord", (ghr_id,))
    if not chunks:
        return []
    terms = {_fold_diacritics(t) for t in query_terms(query)}
    ranked = sorted(chunks, key=lambda c: -sum(t in _fold_diacritics(c["text"]) for t in terms))
    return [{"heading": c["heading"], "text": _clip(c["text"], README_SECTION_CHARS)}
            for c in ranked[:min(n, README_SECTION_MAX)]]


def similar(db: ReadDb, full_name: str, filters: RepoFilters | None = None,
            limit: int = 10) -> dict | None:
    """Repos closest to `full_name` by keyword search on its description and topics:
    {"repos": [dto]}. None when the repo is not in the database."""
    row = db.one(f"SELECT ghr_id, description, topics, language FROM repos r "
                 f"WHERE lower(r.full_name) = lower(?) AND {VISIBLE}", (full_name,))
    if row is None:
        return None
    f = filters or RepoFilters()
    topic_list = [t for t in json.loads(row["topics"] or "[]") if isinstance(t, str)]
    if db.has_facts and topic_list:
        # Shared topics are an index lookup (~10 ms); the keyword search below costs 1-2 s because
        # a whole description is a long query. It only runs when topics find too few repos.
        where, params = where_clause(f, db.latest_day(), use_facts=True)
        ids = [r[0] for r in db.query(
            "SELECT r.ghr_id FROM repo_topics t1 "
            "JOIN repo_topics t2 ON t2.topic = t1.topic AND t2.ghr_id <> t1.ghr_id "
            f"JOIN repo_facts r ON r.ghr_id = t2.ghr_id WHERE t1.ghr_id = ? AND {where} "
            "GROUP BY r.ghr_id HAVING COUNT(*) >= ? "
            "ORDER BY COUNT(*) DESC, r.stars DESC, r.ghr_id LIMIT ?",
            [row["ghr_id"], *params, min(2, len(topic_list)), limit])]
        if len(ids) >= limit:
            return {"repos": dtos_for_ids(db, ids, f), "note": "matched by shared topics"}
    text = f"{row['description'] or ''} {' '.join(topic_list)}".strip() or full_name
    hits = [h for h in search(db, text, f, limit + 1) if h["ghr_id"] != row["ghr_id"]]
    return {"repos": hits[:limit], "note": "matched by keywords in the description and topics"}


def _non_ascii_terms(q: str) -> list[str]:
    """Split a non-ASCII query on whitespace and unspaced-script boundaries while keeping
    hyphens/slashes inside Latin runs (e.g. 'AI工具' -> ['ai', '工具'])."""
    return _MIXED_NAME_RE.findall(_normalize_query(q).lower())


def _name_match_rows(db: ReadDb, terms: list[str]) -> list:
    """Candidate `(ghr_id, name)` pairs matching every whitespace-separated term in `lower(full_name)`.
    Uses the `repos_full_name` covering index so wide README columns are never touched."""
    if all(t.isascii() for t in terms):
        conds = " AND ".join("instr(lower(full_name), ?) > 0" for _ in terms)
        return db.query(f"SELECT ghr_id, lower(full_name) AS name FROM repos WHERE {conds}", terms)
    folded = [_fold_diacritics(t) for t in terms]
    rows = db.query("SELECT ghr_id, full_name AS name FROM repos")
    return [
        {"ghr_id": r["ghr_id"], "name": r["name"].lower()}
        for r in rows
        if all(t in _fold_diacritics(r["name"]) for t in folded)
    ]


def _non_ascii_name_or_desc_rows(
    db: ReadDb,
    q: str,
    allowed: set[int],
) -> tuple[list[dict], set[int]]:
    """For queries with non-ASCII characters (Chinese/Japanese/Korean/Cyrillic/Arabic/accented...),
    GitHub `owner/repo` names are ASCII-only so matching `description` too lets default search find
    matching repos without toggling README. Returns `(rows, desc_only_ids)`."""
    terms = _non_ascii_terms(q)
    if not terms or not allowed:
        return [], set()
    folded = [_fold_diacritics(t) for t in terms]
    unspaced = sorted((t for t in terms if _has_unspaced(t)), key=len, reverse=True)
    if db.has_facts:
        if unspaced:
            anchor = unspaced[0]
            raw = db.query(
                "SELECT ghr_id, full_name, description FROM repo_facts "
                "WHERE instr(COALESCE(description, ''), ?) > 0 OR instr(full_name, ?) > 0",
                (anchor, anchor),
            )
        else:
            raw = db.query("SELECT ghr_id, full_name, description FROM repo_facts")
    elif unspaced:
        anchor = unspaced[0]
        raw = db.query(
            f"SELECT ghr_id, full_name, description FROM repos "
            f"WHERE {VISIBLE} AND (instr(COALESCE(description, ''), ?) > 0 OR instr(full_name, ?) > 0)",
            (anchor, anchor),
        )
    else:
        raw = db.query(f"SELECT ghr_id, full_name, description FROM repos WHERE {VISIBLE}")
    rows: list[dict] = []
    desc_only: set[int] = set()
    for r in raw:
        gid = r["ghr_id"]
        if gid not in allowed:
            continue
        name_l = r["full_name"].lower()
        name_f = _fold_diacritics(name_l)
        if all(t in name_f for t in folded):
            rows.append({"ghr_id": gid, "name": name_l})
            continue
        desc = r["description"] or ""
        if not desc:
            continue
        hay = f"{name_f} {_fold_diacritics(desc)}"
        if all(t in hay for t in folded):
            rows.append({"ghr_id": gid, "name": name_l})
            desc_only.add(gid)
    return rows, desc_only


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
    """Star counts for `ids`, reading from `repo_facts` or covering indexes when possible."""
    if not ids:
        return {}
    table = "repo_facts" if db.has_facts else "repos"
    if len(ids) <= 500:
        marks = ",".join("?" * len(ids))
        return {r["ghr_id"]: r["stars"] or 0
                for r in db.query(f"SELECT ghr_id, stars FROM {table} WHERE ghr_id IN ({marks})", ids)}
    wanted = set(ids)
    return {r["ghr_id"]: r["stars"] or 0
            for r in db.query(f"SELECT ghr_id, stars FROM {table}") if r["ghr_id"] in wanted}


def _rank_name_and_desc_ids(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    *,
    allowed: set[int] | None = None,
) -> tuple[list[int], set[int]]:
    """Matching visible `ghr_id`s ordered by match tier, then stars descending.
    ASCII queries match `owner/repo` via the covering index; non-ASCII queries also match
    descriptions (since GitHub repo names are ASCII-only). Returns `(ordered_ids, desc_only_ids)`."""
    q_norm = _normalize_query(q).strip()
    if not q_norm:
        return [], set()
    f = filters or RepoFilters()
    if allowed is None:
        allowed = matching_ids(db, f)
    if not allowed:
        return [], set()
    if q_norm.isascii():
        terms = q_norm.lower().split()
        rows = [r for r in _name_match_rows(db, terms) if r["ghr_id"] in allowed]
        desc_only: set[int] = set()
    else:
        terms = _non_ascii_terms(q_norm)
        rows, desc_only = _non_ascii_name_or_desc_rows(db, q_norm, allowed)
    if not rows:
        return [], set()
    rank_terms = terms if q_norm.isascii() else [_fold_diacritics(t) for t in terms]
    q_key = " ".join(rank_terms)
    word_pats = [re.compile(rf"(?:^|[/\-_.]){re.escape(t)}") for t in dict.fromkeys(rank_terms)]
    stars = _stars_for_ids(db, [r["ghr_id"] for r in rows])
    ranked = sorted(
        rows,
        key=lambda r: (
            4 if r["ghr_id"] in desc_only else _name_rank_tier(
                r["name"] if q_norm.isascii() else _fold_diacritics(r["name"]),
                q_key,
                word_pats,
            ),
            -stars.get(r["ghr_id"], 0),
            r["ghr_id"],
        ),
    )
    return [r["ghr_id"] for r in ranked], desc_only


def _rank_name_ids(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    *,
    allowed: set[int] | None = None,
) -> list[int]:
    """Matching visible `ghr_id`s ordered by name-match tier, then stars descending."""
    return _rank_name_and_desc_ids(db, q, filters, allowed=allowed)[0]


def search_names(
    db: ReadDb,
    q: str,
    filters: RepoFilters | None = None,
    limit: int | None = 20,
) -> list[dict]:
    """Match repos by `owner/repo` name (and description for non-ASCII queries), ranked by closeness then stars."""
    ranked_ids, desc_only = _rank_name_and_desc_ids(db, q, filters)
    if limit is not None:
        ranked_ids = ranked_ids[:limit]
    dtos = dtos_for_ids(db, ranked_ids, filters)
    return [
        dto | {"why": ["description"] if dto["ghr_id"] in desc_only else ["name"], "snippet": None}
        for dto in dtos
    ]


_GAIN_CHUNK_THRESHOLD = 2000


def _col_for_ids(db: ReadDb, ids: list[int], col: str) -> dict[int, object]:
    table = "repo_facts" if db.has_facts else "repos"
    if len(ids) <= 1000:
        out: dict[int, object] = {}
        for i in range(0, len(ids), 500):
            part = ids[i:i + 500]
            marks = ",".join("?" * len(part))
            for r in db.query(f"SELECT ghr_id, {col} FROM {table} WHERE ghr_id IN ({marks})", part):
                out[r[0]] = r[1]
        return out
    wanted = set(ids)
    return {r[0]: r[1] for r in db.query(f"SELECT ghr_id, {col} FROM {table}") if r[0] in wanted}


def _sort_ids_covering(db: ReadDb, ids: list[int], sort: str) -> list[int]:
    """Sort `ids` (already in relevance order) without scanning wide repo rows."""
    table = "repo_facts" if db.has_facts else "repos"
    if sort == "stars":
        vals = _col_for_ids(db, ids, "stars")
        return sorted(ids, key=lambda gid: -(vals.get(gid) or 0))
    if sort == "forks":
        vals = _col_for_ids(db, ids, "forks")
        return sorted(ids, key=lambda gid: -(vals.get(gid) or 0))
    if sort == "pushed":
        vals = _col_for_ids(db, ids, "pushed_at")
        return sorted(ids, key=lambda gid: (vals.get(gid) is None, tuple(-ord(c) for c in (vals.get(gid) or ""))))
    if sort == "created":
        vals = _col_for_ids(db, ids, "created_at")
        return sorted(ids, key=lambda gid: (vals.get(gid) is None, tuple(-ord(c) for c in (vals.get(gid) or ""))))
    if sort == "oldest":
        vals = _col_for_ids(db, ids, "created_at")
        return sorted(ids, key=lambda gid: (vals.get(gid) is None, vals.get(gid) or ""))
    # gain_1d / gain_7d / gain_30d
    days = int(sort.split("_")[1][:-1])
    snap = gain_snapshot(db, days, cached_only=len(ids) <= _GAIN_CHUNK_THRESHOLD)
    if snap is not None:
        gains = snap.gains
        return sorted(ids, key=lambda gid: (gid not in gains, -gains.get(gid, 0)))
    anchor = db.latest_day()
    if not window_ok(anchor, days):
        return ids
    expr = gain_expr(days)
    chunk_gains: dict[int, int | None] = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        marks = ",".join("?" * len(part))
        for r in db.query(f"SELECT r.ghr_id, {expr} FROM {table} r WHERE r.ghr_id IN ({marks})",
                          [anchor, *part]):
            chunk_gains[r[0]] = r[1]
    return sorted(ids, key=lambda gid: (chunk_gains.get(gid) is None, -(chunk_gains.get(gid) or 0)))


def _prepare_fts_terms(
    db: ReadDb,
    fts_terms: list[str],
    *,
    has_other_terms: bool = False,
) -> tuple[list[tuple[str, str]], bool] | None:
    """Count each FTS5 term's matches, drop overly frequent terms (>15% of chunks on large corpora)
    from multi-term queries, and order the kept terms rarest-first so intersections shrink early.
    Returns `None` if any required term has zero matches; otherwise `(ordered_terms, all_frequent)`
    where each item is `(term, fts_match_expr)`."""
    counted: list[tuple[str, str, int]] = []
    for t in fts_terms:
        m = fts_query(t)
        if not m:
            return None
        cnt = int(db.scalar("SELECT COUNT(*) FROM chunks_fts WHERE chunks_fts MATCH ?", (m,)) or 0)
        counted.append((t, m, cnt))

    total_chunks = db.chunks_count()
    freq_cutoff = int(total_chunks * FREQUENT_RATIO) if total_chunks >= FREQUENT_MIN_CHUNKS else None

    if freq_cutoff is not None:
        selective = [item for item in counted if item[2] <= freq_cutoff]
        if selective:
            # Drop >15% terms from multi-term queries; fail fast if any selective term has 0 hits
            if any(c == 0 for _, _, c in selective):
                return None
            selective.sort(key=lambda x: x[2])
            return [(t, m) for t, m, _ in selective], False
        if has_other_terms:
            # Every FTS term is overly frequent, while unspaced terms remain to narrow the query
            return [], False
        # Every term in a pure FTS query is overly frequent: keep them, rarest first, skip BM25
        if any(c == 0 for _, _, c in counted):
            return None
        counted.sort(key=lambda x: x[2])
        return [(t, m) for t, m, _ in counted], True

    if any(c == 0 for _, _, c in counted):
        return None
    counted.sort(key=lambda x: x[2])
    return [(t, m) for t, m, _ in counted], False


def _readme_match(
    db: ReadDb,
    terms: list[str],
    allowed: set[int],
    *,
    rank: bool = True,
) -> tuple[list[int], dict[int, int]]:
    """Visible repos whose README chunks contain every term (possibly across different chunks).
    Spaced-script terms use FTS5 `chunks_fts`; unspaced-script terms (Chinese/Japanese/Korean/Thai/...)
    use `chunks_cjk_fts` / substring matching over README chunks so words inside continuous text are
    never missed.
    When `rank=True`, returns repos ordered by relevance (BM25 or stars) plus `{ghr_id: best_chunk_id}`.
    When `rank=False`, skips full-DB ranking and returns `(sorted_ids, {})`."""
    terms = list(dict.fromkeys(terms))[:MAX_LEXICAL_TERMS]
    if not terms or not allowed:
        return [], {}

    fts_terms = [t for t in terms if not _has_unspaced(t)]
    unspaced_terms = sorted((t for t in terms if _has_unspaced(t)), key=len, reverse=True)

    prepared_fts: list[tuple[str, str]] = []
    all_frequent = False
    if fts_terms:
        prep = _prepare_fts_terms(db, fts_terms, has_other_terms=bool(unspaced_terms))
        if prep is None:
            return [], {}
        prepared_fts, all_frequent = prep

    if not unspaced_terms:
        if len(prepared_fts) == 1 and rank and not all_frequent:
            match = prepared_fts[0][1]
            best: dict[int, int] = {}
            ranked: list[int] = []
            top_rows = db.query(
                "SELECT f.id, c.ghr_id, c.kind "
                "FROM (SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ? "
                "ORDER BY bm25(chunks_fts) LIMIT ?) f "
                "JOIN chunks c ON c.id = f.id",
                (match, README_BM25_LIMIT),
            )
            for r in top_rows:
                if r[2] != "readme":
                    continue
                gid = r[1]
                if gid in allowed and gid not in best:
                    best[gid] = r[0]
                    ranked.append(gid)
            if len(top_rows) == README_BM25_LIMIT:
                # More chunks matched than the BM25 cap: append the rest by stars so `total` stays
                # exact without sorting tens of thousands of chunks by BM25.
                seen = set(ranked)
                rest = [
                    r[0]
                    for r in db.query(
                        "SELECT DISTINCT c.ghr_id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid "
                        "WHERE chunks_fts MATCH ? AND c.kind = 'readme'",
                        (match,),
                    )
                    if r[0] in allowed and r[0] not in seen
                ]
                if rest:
                    ranked.extend(_sort_ids_covering(db, rest, "stars"))
            return ranked, best

        inter = set(allowed)
        for _, m in prepared_fts:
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
        if all_frequent:
            return _sort_ids_covering(db, sorted(inter), "stars"), {}

        # Rank single-chunk AND matches first by BM25 (bounded), then append cross-chunk / tail
        # matches from `inter` ordered by stars instead of sorting the entire OR union by BM25.
        match_and = " AND ".join(m for _, m in prepared_fts)
        best = {}
        ranked = []
        for r in db.query(
            "SELECT f.id, c.ghr_id, c.kind "
            "FROM (SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ? "
            "ORDER BY bm25(chunks_fts) LIMIT ?) f "
            "JOIN chunks c ON c.id = f.id",
            (match_and, README_BM25_LIMIT),
        ):
            if r[2] != "readme":
                continue
            gid = r[1]
            if gid in inter and gid not in best:
                best[gid] = r[0]
                ranked.append(gid)
                if len(ranked) == len(inter):
                    break
        if len(ranked) < len(inter):
            seen = set(ranked)
            rest = [gid for gid in inter if gid not in seen]
            ranked.extend(_sort_ids_covering(db, rest, "stars"))
        return ranked, best

    # Mixed or pure unspaced-script query: run fast FTS5 terms (rarest first) to narrow candidates,
    # then match unspaced terms (longest/most selective first).
    inter = set(allowed)
    for _, m in prepared_fts:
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

    best_unspaced: dict[int, int] = {}
    for t in unspaced_terms:
        hits, chunk_map = _unspaced_chunk_hits(db, t, inter, readme_only=True)
        inter &= hits
        if not inter:
            return [], {}
        for gid in inter:
            if gid not in best_unspaced and gid in chunk_map:
                best_unspaced[gid] = chunk_map[gid][0]

    if not rank:
        return sorted(inter), {}

    best = {gid: best_unspaced[gid] for gid in inter if gid in best_unspaced}
    ranked = _sort_ids_covering(db, sorted(inter), "stars")
    return ranked, best


def _term_patterns(terms: list[str]) -> tuple[re.Pattern[str] | None, re.Pattern[str] | None]:
    clean = list(dict.fromkeys(t for t in terms if t))
    if not clean:
        return None, None
    unspaced = sorted((t for t in clean if _has_unspaced(t)), key=len, reverse=True)
    spaced = sorted((t for t in clean if not _has_unspaced(t)), key=len, reverse=True)
    parts: list[str] = []
    if unspaced:
        parts.append("(?:" + "|".join(re.escape(t) for t in unspaced) + ")")
    if spaced:
        parts.append(r"\b(?:" + "|".join(re.escape(t) for t in spaced) + r")")
    exact = re.compile("|".join(parts), re.IGNORECASE)
    stems = [t[: max(3, len(t) - 2)] for t in spaced if t.isascii() and len(t) >= 4]
    fuzzy = (
        re.compile(
            r"\b(?:" + "|".join(re.escape(s) for s in sorted(set(stems), key=len, reverse=True)) + r")",
            re.IGNORECASE,
        )
        if stems
        else None
    )
    return exact, fuzzy


def _folded_match_index(source: str, terms: list[str]) -> int | None:
    """Fallback index lookup with diacritic folding (e.g. matching 'cafe' in 'Café')."""
    folded_terms = [_fold_diacritics(t) for t in terms if t and not _has_unspaced(t)]
    if not folded_terms:
        return None
    # Map each folded char position back to its original string index
    orig_idx: list[int] = []
    folded_chars: list[str] = []
    for i, ch in enumerate(source):
        for fc in _fold_diacritics(ch):
            folded_chars.append(fc)
            orig_idx.append(i)
    folded_src = "".join(folded_chars)
    best_pos: int | None = None
    for ft in folded_terms:
        m = re.search(rf"\b{re.escape(ft)}", folded_src)
        if m is not None and (best_pos is None or m.start() < best_pos):
            best_pos = m.start()
    return orig_idx[best_pos] if best_pos is not None else None


def _center_snippet(
    text: str,
    heading: str | None,
    exact_pat: re.Pattern[str] | None,
    fuzzy_pat: re.Pattern[str] | None,
    *,
    terms: list[str] | None = None,
    max_len: int = 240,
) -> str:
    """Build a compact single-paragraph excerpt centered around the first matching term."""
    body = text.split("\n", 1)[1] if "\n" in text else text
    clean_body = re.sub(r"\s+", " ", body).strip()
    clean_heading = re.sub(r"\s+", " ", heading).strip() if heading else ""

    idx: int | None = None
    if clean_body:
        match = exact_pat.search(clean_body) if exact_pat is not None else None
        if match is None and fuzzy_pat is not None:
            match = fuzzy_pat.search(clean_body)
        if match is not None:
            idx = match.start()
        elif terms:
            idx = _folded_match_index(clean_body, terms)

    if idx is not None:
        source = clean_body
    else:
        source = f"{clean_heading} — {clean_body}" if (clean_heading and clean_body) else (clean_heading or clean_body)
        if not source:
            return ""
        m_src = (exact_pat.search(source) if exact_pat is not None else None) or (
            fuzzy_pat.search(source) if fuzzy_pat is not None else None
        )
        if m_src is not None:
            idx = m_src.start()
        elif terms:
            idx = _folded_match_index(source, terms) or 0
        else:
            idx = 0

    if len(source) <= max_len:
        return source

    start = max(0, idx - 60)
    end = min(len(source), start + max_len)
    if end == len(source):
        start = max(0, end - max_len)
    if start > 0:
        # Snap to a nearby word boundary (within 20 chars) so unspaced CJK text isn't jumped far away
        snap_lim = min(idx, start + 20)
        sp = source.find(" ", start, snap_lim)
        if sp != -1:
            start = sp + 1
        else:
            for pos in range(start, snap_lim):
                if source[pos] in _CJK_PUNCT_BREAK:
                    start = pos + 1
                    break
    if end < len(source):
        snap_lo = max(idx, end - 20)
        sp = source.rfind(" ", snap_lo, end)
        if sp > start + 40:
            end = sp
        else:
            for pos in range(end - 1, snap_lo - 1, -1):
                if source[pos] in _CJK_PUNCT_BREAK and pos + 1 > start + 40:
                    end = pos + 1
                    break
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
) -> tuple[set[int], set[int], set[int], list[tuple[set[int], list[str]]]]:
    """Narrow `allowed` sequentially by each locked keyword (name substring, plus description for
    non-ASCII keywords, OR README match). Returns `(matched_ids, desc_matched_ids, used_readme_ids,
    readme_steps)` without mutating `allowed`."""
    keywords = [_normalize_query(k).strip() for k in within if k and k.strip()][:MAX_WITHIN]
    current = set(allowed)
    used_desc: set[int] = set()
    used_readme: set[int] = set()
    readme_steps: list[tuple[set[int], list[str]]] = []
    for kw in keywords:
        if not current:
            break
        if kw.isascii():
            name_terms = kw.lower().split()
            direct_hits = {r["ghr_id"] for r in _name_match_rows(db, name_terms) if r["ghr_id"] in current}
            desc_hits: set[int] = set()
        else:
            rows, desc_hits = _non_ascii_name_or_desc_rows(db, kw, current)
            direct_hits = {r["ghr_id"] for r in rows}
        remaining = current - direct_hits
        readme_terms = query_terms(kw)
        if remaining and readme_terms:
            readme_only = set(_readme_match(db, readme_terms, remaining, rank=False)[0])
        else:
            readme_only = set()
        current = direct_hits | readme_only
        if desc_hits:
            used_desc |= desc_hits
        if readme_only:
            used_readme |= readme_only
            readme_steps.append((readme_only, readme_terms))
    used_desc &= current
    used_readme &= current
    return current, used_desc, used_readme, readme_steps


def refine_ids(db: ReadDb, within: list[str], allowed: set[int]) -> set[int]:
    """Narrow `allowed` sequentially by each locked keyword (matching repo name/description or README)."""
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
        tuple[
            list[str],
            re.Pattern[str] | None,
            re.Pattern[str] | None,
            list[re.Pattern[str]],
            list[re.Pattern[str]],
        ],
    ] = {}

    def _patterns_for(gid: int):
        raw = per_repo_terms.get(gid) if per_repo_terms is not None else None
        clean = list(dict.fromkeys(raw))[:MAX_LEXICAL_TERMS] if raw else default_terms
        key = tuple(clean)
        cached = pat_cache.get(key)
        if cached is None:
            exact_pat, fuzzy_pat = _term_patterns(clean)
            term_pats = [_single_term_pattern(t) for t in clean]
            stem_pats = [
                re.compile(rf"\b{re.escape(t[: max(3, len(t) - 2)])}", re.IGNORECASE)
                for t in clean
                if t.isascii() and len(t) >= 4
            ]
            cached = (clean, exact_pat, fuzzy_pat, term_pats, stem_pats)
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
                clean, exact_pat, fuzzy_pat, _, _ = _patterns_for(g)
                snip = _center_snippet(row["text"], row["heading"], exact_pat, fuzzy_pat, terms=clean)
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
            clean, exact_pat, fuzzy_pat, term_pats, stem_pats = _patterns_for(g)

            def _chunk_score(row, _tp=term_pats, _sp=stem_pats, _terms=clean) -> tuple[int, int]:
                body = row["text"].split("\n", 1)[1] if "\n" in row["text"] else row["text"]
                hay = f"{row['heading'] or ''}\n{body}"
                exact_hits = sum(1 for p in _tp if p.search(hay))
                if exact_hits == 0 and any(not t.isascii() and not _has_unspaced(t) for t in _terms):
                    folded_hay = _fold_diacritics(hay)
                    exact_hits = sum(1 for t in _terms if _fold_diacritics(t) in folded_hay)
                stem_hits = sum(1 for p in _sp if p.search(hay))
                return (exact_hits, stem_hits)

            chosen = max(chunks, key=_chunk_score)
            snip = _center_snippet(chosen["text"], chosen["heading"], exact_pat, fuzzy_pat, terms=clean)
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
    """Return `(page_dtos, total)` for name/description search, optionally narrowed by `within` and/or READMEs."""
    f = filters or RepoFilters()
    allowed = matching_ids(db, f)
    if not allowed:
        return [], 0

    chips = [_normalize_query(k).strip() for k in (within or []) if k and k.strip()][:MAX_WITHIN]
    used_desc: set[int] = set()
    used_readme: set[int] = set()
    readme_steps: list[tuple[set[int], list[str]]] = []
    if chips:
        allowed, used_desc, used_readme, readme_steps = _refine_within(db, chips, allowed)
        if not allowed:
            return [], 0

    def _chip_terms_for(gid: int) -> list[str]:
        found: list[str] = []
        for step_ids, step_terms in readme_steps:
            if gid in step_ids:
                found.extend(step_terms)
        return list(dict.fromkeys(found))[:MAX_LEXICAL_TERMS]

    q_clean = _normalize_query(q).strip()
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

        def _chip_only_why(gid: int) -> list[str]:
            if gid in used_readme:
                return ["description", "readme"] if gid in used_desc else ["readme"]
            return ["description"] if gid in used_desc else ["name"]

        return [
            dto | {
                "why": _chip_only_why(dto["ghr_id"]),
                "snippet": snippets.get(dto["ghr_id"]),
            }
            for dto in dtos
        ], total

    direct_ids, desc_only = _rank_name_and_desc_ids(db, q_clean, f, allowed=allowed)
    direct_set = set(direct_ids)
    terms: list[str] = []
    best_chunks: dict[int, int] = {}
    if readme:
        terms = query_terms(q_clean)
        readme_ids, best_chunks = _readme_match(db, terms, allowed, rank=(sort == "relevance"))
        ordered = direct_ids + [g for g in readme_ids if g not in direct_set]
    else:
        ordered = direct_ids
    total = len(ordered)
    if not ordered:
        return [], 0
    ordered_ids = ordered if sort == "relevance" else _sort_ids_covering(db, ordered, sort)
    start = max(page - 1, 0) * page_size
    page_ids = ordered_ids[start:start + page_size]
    dtos = dtos_for_ids(db, page_ids, f)
    readme_page_ids = [g for g in page_ids if g not in direct_set or g in used_readme]
    if readme_page_ids:
        if used_readme:
            per_repo = {
                g: (list(dict.fromkeys(terms + _chip_terms_for(g)))[:MAX_LEXICAL_TERMS]
                    if g not in direct_set else _chip_terms_for(g))
                for g in readme_page_ids
            }
            q_best = {g: cid for g, cid in best_chunks.items() if g not in direct_set}
            snippets = _readme_snippets(db, readme_page_ids, q_best, terms, per_repo_terms=per_repo)
        else:
            snippets = _readme_snippets(db, readme_page_ids, best_chunks, terms)
    else:
        snippets = {}

    def _row_why(gid: int) -> list[str]:
        if gid in direct_set:
            base = "description" if gid in desc_only else "name"
            return [base, "readme"] if gid in used_readme else [base]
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
