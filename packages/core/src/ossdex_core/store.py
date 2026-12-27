"""The writable side of ossdex.db: schema, upserts and the visibility rules.

`enrich_status` decides what the web side shows: `ok` is visible; `gone` (deleted on GitHub),
`filtered` (no longer qualifies: archived, mirror, template, unlicensed...) and `below` (under the
current star threshold) are hidden. Nothing is deleted until `ossdex prune`.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable
from datetime import UTC, date, datetime, timedelta
from itertools import pairwise
from pathlib import Path

SCHEMA_VERSION = 1
HIDDEN = ("gone", "filtered", "below")
TRENDING_KEEP_DAYS = 30

SCHEMA = """
CREATE TABLE repos (
  ghr_id INTEGER PRIMARY KEY,
  node_id TEXT,
  full_name TEXT NOT NULL,
  url TEXT,
  language TEXT, description TEXT, topics TEXT,
  homepage TEXT, license TEXT, archived INTEGER, is_fork INTEGER,
  parent_ghr_id INTEGER, parent_full_name TEXT,
  stars INTEGER, forks INTEGER, open_issues INTEGER, stars_at TEXT,
  created_at TEXT, pushed_at TEXT,
  readme TEXT, readme_sha TEXT, readme_at TEXT,
  first_seen TEXT, last_seen TEXT,
  enriched_at TEXT, enrich_status TEXT
);
CREATE UNIQUE INDEX repos_full_name ON repos(lower(full_name));
CREATE INDEX repos_status ON repos(enrich_status);
CREATE INDEX repos_stars ON repos(stars);
CREATE INDEX IF NOT EXISTS repos_language ON repos(lower(language));
CREATE INDEX IF NOT EXISTS repos_pushed ON repos(pushed_at);
CREATE INDEX IF NOT EXISTS repos_created ON repos(created_at);
CREATE INDEX IF NOT EXISTS repos_forks ON repos(forks);
CREATE INDEX IF NOT EXISTS repos_parent ON repos(parent_ghr_id, stars DESC, ghr_id, enrich_status);

CREATE TABLE repo_stats (
  ghr_id INTEGER NOT NULL REFERENCES repos, day TEXT NOT NULL,
  stars INTEGER, forks INTEGER,
  PRIMARY KEY (ghr_id, day)
) WITHOUT ROWID;
CREATE INDEX repo_stats_day ON repo_stats(day);

CREATE TABLE slices (
  query TEXT PRIMARY KEY, total INTEGER NOT NULL, cursor TEXT,
  done INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE chunks (
  id INTEGER PRIMARY KEY, ghr_id INTEGER NOT NULL REFERENCES repos,
  kind TEXT NOT NULL,
  ord INTEGER NOT NULL, heading TEXT, text TEXT NOT NULL, text_hash TEXT NOT NULL
);
CREATE INDEX chunks_repo ON chunks(ghr_id);
CREATE VIRTUAL TABLE chunks_fts USING fts5(
  text, heading, content='chunks', content_rowid='id', tokenize='porter unicode61'
);
CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text, heading) VALUES (new.id, new.text, new.heading);
END;
CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text, heading)
  VALUES ('delete', old.id, old.text, old.heading);
END;
CREATE TRIGGER chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text, heading)
  VALUES ('delete', old.id, old.text, old.heading);
  INSERT INTO chunks_fts(rowid, text, heading) VALUES (new.id, new.text, new.heading);
END;
"""

# Enrichment tables (see enrich.py). `IF NOT EXISTS`, so older databases gain them without a
# schema-version bump; a snapshot from an older collector simply lacks them (ReadDb copes).
ENRICH_SCHEMA = """
CREATE TABLE IF NOT EXISTS repo_lists (
  ghr_id INTEGER NOT NULL, list_id INTEGER NOT NULL, section TEXT,
  PRIMARY KEY (ghr_id, list_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS repo_lists_list ON repo_lists(list_id);
CREATE TABLE IF NOT EXISTS repo_papers (
  ghr_id INTEGER NOT NULL, arxiv_id TEXT NOT NULL, PRIMARY KEY (ghr_id, arxiv_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS papers (
  arxiv_id TEXT PRIMARY KEY, title TEXT, published TEXT, fetched_at TEXT
);
CREATE TABLE IF NOT EXISTS paper_src (ghr_id INTEGER PRIMARY KEY, readme_sha TEXT);
CREATE TABLE IF NOT EXISTS repo_money (
  ghr_id INTEGER PRIMARY KEY,
  funding TEXT,   -- JSON [{platform, url}] from the repo's funding links (set by discover)
  signals TEXT,   -- JSON ["hosted_cloud", ...] business-model tags found in the README
  readme_sha TEXT -- the README the signals were read from
);
DROP TABLE IF EXISTS repo_issues;  -- the removed `demand` feature
DROP TABLE IF EXISTS repo_demand;
CREATE TABLE IF NOT EXISTS trending_repos (
  day TEXT NOT NULL, since TEXT NOT NULL, rank INTEGER NOT NULL,
  full_name TEXT NOT NULL, ghr_id INTEGER,          -- from record_id; NULL if unparsable
  description TEXT, language TEXT, stars INTEGER, forks INTEGER,
  stars_gained INTEGER, built_by TEXT,              -- legacy, always NULL now
  PRIMARY KEY (day, since, rank)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS trending_repos_repo ON trending_repos(ghr_id, day);

CREATE TABLE IF NOT EXISTS repo_facts (
  ghr_id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  full_name_lower TEXT NOT NULL,
  description TEXT,
  stars INTEGER,
  forks INTEGER,
  language TEXT,
  license TEXT,
  license_lower TEXT,
  created_at TEXT,
  pushed_at TEXT,
  has_readme INTEGER NOT NULL,
  topics TEXT,
  language_raw TEXT
);
CREATE INDEX IF NOT EXISTS repo_facts_stars ON repo_facts(stars DESC, ghr_id);
CREATE INDEX IF NOT EXISTS repo_facts_lang_stars ON repo_facts(language, stars DESC, ghr_id);
CREATE INDEX IF NOT EXISTS repo_facts_license_lower ON repo_facts(license_lower);
CREATE INDEX IF NOT EXISTS repo_facts_license ON repo_facts(license);
CREATE INDEX IF NOT EXISTS repo_facts_forks ON repo_facts(forks DESC, stars DESC, ghr_id);
CREATE INDEX IF NOT EXISTS repo_facts_pushed ON repo_facts(pushed_at DESC, stars DESC, ghr_id);
CREATE INDEX IF NOT EXISTS repo_facts_created ON repo_facts(created_at DESC, stars DESC, ghr_id);
CREATE INDEX IF NOT EXISTS repo_facts_name ON repo_facts(full_name_lower);

CREATE TABLE IF NOT EXISTS repo_topics (
  topic TEXT NOT NULL,
  ghr_id INTEGER NOT NULL,
  PRIMARY KEY (topic, ghr_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS repo_topics_repo ON repo_topics(ghr_id);

CREATE TABLE IF NOT EXISTS repo_signals (
  signal TEXT NOT NULL,
  ghr_id INTEGER NOT NULL,
  PRIMARY KEY (signal, ghr_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS repo_signals_repo ON repo_signals(ghr_id);

-- Dirty set for the incremental facts rebuild: every write that can change a facts row notes the
-- repo here (see rebuild_facts). Filled by triggers, so no write path can forget it.
-- (`ON CONFLICT DO NOTHING`, not `OR IGNORE`: the outer statement's conflict policy would win.)
CREATE TABLE IF NOT EXISTS facts_dirty (ghr_id INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS facts_dirty_ins AFTER INSERT ON repos
BEGIN
  INSERT INTO facts_dirty(ghr_id) VALUES (new.ghr_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS facts_dirty_del AFTER DELETE ON repos
BEGIN
  INSERT INTO facts_dirty(ghr_id) VALUES (old.ghr_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS facts_dirty_upd AFTER UPDATE OF
  ghr_id, full_name, description, stars, forks, language, license, created_at, pushed_at, topics,
  enrich_status, readme ON repos
WHEN old.ghr_id IS NOT new.ghr_id OR old.full_name IS NOT new.full_name
  OR old.description IS NOT new.description OR old.stars IS NOT new.stars
  OR old.forks IS NOT new.forks OR old.language IS NOT new.language
  OR old.license IS NOT new.license OR old.created_at IS NOT new.created_at
  OR old.pushed_at IS NOT new.pushed_at OR old.topics IS NOT new.topics
  OR old.enrich_status IS NOT new.enrich_status
  OR (old.readme IS NULL) IS NOT (new.readme IS NULL)
BEGIN
  INSERT INTO facts_dirty(ghr_id) VALUES (old.ghr_id) ON CONFLICT DO NOTHING;
  INSERT INTO facts_dirty(ghr_id) VALUES (new.ghr_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS facts_dirty_money_ins AFTER INSERT ON repo_money
BEGIN
  INSERT INTO facts_dirty(ghr_id) VALUES (new.ghr_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS facts_dirty_money_del AFTER DELETE ON repo_money
BEGIN
  INSERT INTO facts_dirty(ghr_id) VALUES (old.ghr_id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER IF NOT EXISTS facts_dirty_money_upd AFTER UPDATE ON repo_money
WHEN old.ghr_id IS NOT new.ghr_id OR old.funding IS NOT new.funding OR old.signals IS NOT new.signals
BEGIN
  INSERT INTO facts_dirty(ghr_id) VALUES (old.ghr_id) ON CONFLICT DO NOTHING;
  INSERT INTO facts_dirty(ghr_id) VALUES (new.ghr_id) ON CONFLICT DO NOTHING;
END;

CREATE TABLE IF NOT EXISTS chunks_cjk (
  id INTEGER PRIMARY KEY
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_cjk_fts USING fts5(
  text, heading, content='chunks', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS chunks_cjk_ad AFTER DELETE ON chunks
WHEN EXISTS (SELECT 1 FROM chunks_cjk WHERE id = old.id)
BEGIN
  INSERT INTO chunks_cjk_fts(chunks_cjk_fts, rowid, text, heading)
  VALUES ('delete', old.id, old.text, old.heading);
  DELETE FROM chunks_cjk WHERE id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS chunks_cjk_au AFTER UPDATE ON chunks
WHEN EXISTS (SELECT 1 FROM chunks_cjk WHERE id = old.id)
BEGIN
  INSERT INTO chunks_cjk_fts(chunks_cjk_fts, rowid, text, heading)
  VALUES ('delete', old.id, old.text, old.heading);
  DELETE FROM chunks_cjk WHERE id = old.id;
END;
"""

_VISIBLE_SQL = "COALESCE(enrich_status, '') NOT IN (" + ",".join(f"'{s}'" for s in HIDDEN) + ")"

# GitHub timestamps are `...Z`; ours use the same shape so they compare correctly as text.
def now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def today_iso() -> str:
    return datetime.now(UTC).date().isoformat()


FACTS_TRACK = "2"  # bump when the facts SQL changes: forces one full rebuild


def _facts_columns_sql(target: str, where: str) -> str:
    return f"""
        INSERT INTO {target} (
          ghr_id, full_name, full_name_lower, description, stars, forks, language, license,
          license_lower, created_at, pushed_at, has_readme, topics, language_raw
        )
        SELECT
          ghr_id, full_name, lower(full_name), description, stars, forks, lower(language),
          license, lower(license), created_at, pushed_at,
          CASE WHEN readme IS NOT NULL THEN 1 ELSE 0 END, topics, language
        FROM repos
        WHERE {_VISIBLE_SQL}{where}"""


def _topics_sql(target: str, facts: str, where: str) -> str:
    return f"""
        INSERT OR IGNORE INTO {target} (topic, ghr_id)
        SELECT lower(t.value), f.ghr_id
        FROM {facts} f,
             json_each(CASE WHEN json_valid(f.topics) THEN f.topics ELSE '[]' END) t
        WHERE t.value IS NOT NULL AND lower(t.value) <> ''{where}"""


def _signals_sql(target: str, facts: str, where: str) -> list[str]:
    return [f"""
        INSERT OR IGNORE INTO {target} (signal, ghr_id)
        SELECT j.value, m.ghr_id
        FROM repo_money m
        JOIN {facts} f ON f.ghr_id = m.ghr_id,
             json_each(CASE WHEN json_valid(m.signals) THEN m.signals ELSE '[]' END) j
        WHERE j.value IS NOT NULL AND j.value <> ''{where}""", f"""
        INSERT OR IGNORE INTO {target} (signal, ghr_id)
        SELECT 'sponsors', m.ghr_id
        FROM repo_money m
        JOIN {facts} f ON f.ghr_id = m.ghr_id
        WHERE COALESCE(m.funding, '[]') NOT IN ('', '[]'){where}"""]


def _can_rebuild_incrementally(conn: sqlite3.Connection) -> bool:
    if get_meta(conn, "facts_ready") != "1" or get_meta(conn, "facts_track") != FACTS_TRACK:
        return False
    have = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    return {"repo_facts", "repo_topics", "repo_signals", "facts_dirty", "repo_money"} <= have


def rebuild_facts(conn: sqlite3.Connection, *, full: bool = False) -> dict[str, int]:
    """Bring the narrow `repo_facts`, `repo_topics` and `repo_signals` lookup tables (visible repos
    only) up to date, atomically: readers under WAL see either the complete previous state or the
    complete new one.

    Incremental by default: only the repos noted in `facts_dirty` (by triggers on `repos` and
    `repo_money`) are deleted and re-derived, which yields exactly the rows a full rebuild would.
    A full drop-and-rebuild happens when `full=True`, on the first run (or after a migration, or
    when the facts SQL changed: `facts_track` mismatch), and whenever the tables are missing."""
    conn.commit()
    prev_iso = conn.isolation_level
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS facts_dirty (ghr_id INTEGER PRIMARY KEY)")
            incremental = not full and _can_rebuild_incrementally(conn)
            dirty = conn.execute("SELECT COUNT(*) FROM facts_dirty").fetchone()[0]
            if incremental:
                _rebuild_incremental(conn)
            else:
                _rebuild_full(conn)
            conn.execute("DELETE FROM facts_dirty")
            set_meta(conn, "facts_ready", "1")
            set_meta(conn, "facts_track", FACTS_TRACK)
            counts = {
                "repos": conn.execute("SELECT COUNT(*) FROM repo_facts").fetchone()[0],
                "topics": conn.execute("SELECT COUNT(*) FROM repo_topics").fetchone()[0],
                "signals": conn.execute("SELECT COUNT(*) FROM repo_signals").fetchone()[0],
                "incremental": int(incremental),
                "dirty": dirty if incremental else 0,
            }
            conn.execute("COMMIT")
            return counts
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.isolation_level = prev_iso


def _rebuild_incremental(conn: sqlite3.Connection) -> None:
    ids = "(SELECT ghr_id FROM facts_dirty)"
    for table in ("repo_facts", "repo_topics", "repo_signals"):
        conn.execute(f"DELETE FROM {table} WHERE ghr_id IN {ids}")
    conn.execute(_facts_columns_sql("repo_facts", f" AND ghr_id IN {ids}"))
    conn.execute(_topics_sql("repo_topics", "repo_facts", f" AND f.ghr_id IN {ids}"))
    for sql in _signals_sql("repo_signals", "repo_facts", f" AND m.ghr_id IN {ids}"):
        conn.execute(sql)


def _rebuild_full(conn: sqlite3.Connection) -> None:
    conn.execute("DROP TABLE IF EXISTS repo_facts_new")
    conn.execute("DROP TABLE IF EXISTS repo_topics_new")
    conn.execute("DROP TABLE IF EXISTS repo_signals_new")
    conn.execute("""
        CREATE TABLE repo_facts_new (
          ghr_id INTEGER PRIMARY KEY,
          full_name TEXT NOT NULL,
          full_name_lower TEXT NOT NULL,
          description TEXT,
          stars INTEGER,
          forks INTEGER,
          language TEXT,
          license TEXT,
          license_lower TEXT,
          created_at TEXT,
          pushed_at TEXT,
          has_readme INTEGER NOT NULL,
          topics TEXT,
          language_raw TEXT
        )
    """)
    conn.execute(_facts_columns_sql("repo_facts_new", ""))
    conn.execute("""
        CREATE TABLE repo_topics_new (
          topic TEXT NOT NULL,
          ghr_id INTEGER NOT NULL,
          PRIMARY KEY (topic, ghr_id)
        ) WITHOUT ROWID
    """)
    conn.execute(_topics_sql("repo_topics_new", "repo_facts_new", ""))
    conn.execute("""
        CREATE TABLE repo_signals_new (
          signal TEXT NOT NULL,
          ghr_id INTEGER NOT NULL,
          PRIMARY KEY (signal, ghr_id)
        ) WITHOUT ROWID
    """)
    has_money = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo_money'"
    ).fetchone() is not None
    if has_money:
        for sql in _signals_sql("repo_signals_new", "repo_facts_new", ""):
            conn.execute(sql)

    conn.execute("DROP TABLE IF EXISTS repo_facts")
    conn.execute("ALTER TABLE repo_facts_new RENAME TO repo_facts")
    conn.execute("CREATE INDEX repo_facts_stars ON repo_facts(stars DESC, ghr_id)")
    conn.execute("CREATE INDEX repo_facts_lang_stars ON repo_facts(language, stars DESC, ghr_id)")
    conn.execute("CREATE INDEX repo_facts_license_lower ON repo_facts(license_lower)")
    conn.execute("CREATE INDEX repo_facts_license ON repo_facts(license)")
    conn.execute("CREATE INDEX repo_facts_forks ON repo_facts(forks DESC, stars DESC, ghr_id)")
    conn.execute("CREATE INDEX repo_facts_pushed ON repo_facts(pushed_at DESC, stars DESC, ghr_id)")
    conn.execute(
        "CREATE INDEX repo_facts_created ON repo_facts(created_at DESC, stars DESC, ghr_id)"
    )
    conn.execute("CREATE INDEX repo_facts_name ON repo_facts(full_name_lower)")

    conn.execute("DROP TABLE IF EXISTS repo_topics")
    conn.execute("ALTER TABLE repo_topics_new RENAME TO repo_topics")
    conn.execute("CREATE INDEX repo_topics_repo ON repo_topics(ghr_id)")

    conn.execute("DROP TABLE IF EXISTS repo_signals")
    conn.execute("ALTER TABLE repo_signals_new RENAME TO repo_signals")
    conn.execute("CREATE INDEX repo_signals_repo ON repo_signals(ghr_id)")


def finish(conn: sqlite3.Connection, *, full_rebuild: bool = False) -> bool:
    """End-of-run housekeeping: update narrow lookup tables (incrementally unless `full_rebuild`
    or the dirty set is unknown, see `rebuild_facts`), refresh the query planner's
    statistics, then fold the write-ahead log back into the database and truncate it. Readers that
    never stop (the web server) would otherwise keep the WAL file growing. Returns False if readers
    held it up (it is retried on the next run)."""
    rebuild_facts(conn, full=full_rebuild)
    conn.execute("INSERT INTO chunks_fts(chunks_fts) VALUES ('optimize')")  # merge FTS segments
    conn.commit()
    conn.execute("PRAGMA optimize")
    busy, _, _ = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    return not busy


def cleanup_trending(conn: sqlite3.Connection) -> None:
    """Idempotent: drop the retired developer data (`trending_devs` rows, `built_by` logins) that
    older databases still hold, and prune trending rows older than TRENDING_KEEP_DAYS."""
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    if "trending_devs" in tables:
        conn.execute("DELETE FROM trending_devs")
    if "trending_repos" in tables:
        conn.execute("UPDATE trending_repos SET built_by = NULL WHERE built_by IS NOT NULL")
        conn.execute("DELETE FROM trending_repos WHERE day < date('now', ?)",
                     (f"-{TRENDING_KEEP_DAYS} days",))
    conn.commit()


def connect(path: Path | str) -> sqlite3.Connection:
    """Open (and create) the database for writing. WAL, so the web server can read meanwhile."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    if version == 0:
        conn.executescript(SCHEMA)
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        conn.commit()
    elif version != SCHEMA_VERSION:
        conn.close()
        raise RuntimeError(f"{path} has schema version {version}, expected {SCHEMA_VERSION}")
    # Additive columns for older databases (no schema-version bump).
    cols = {r[1] for r in conn.execute("PRAGMA table_info(repos)")}
    if "parent_ghr_id" not in cols:
        conn.execute("ALTER TABLE repos ADD COLUMN parent_ghr_id INTEGER")
    if "parent_full_name" not in cols:
        conn.execute("ALTER TABLE repos ADD COLUMN parent_full_name TEXT")
    # Ensure helpful secondary indexes exist
    conn.execute("CREATE INDEX IF NOT EXISTS repos_language ON repos(lower(language))")
    conn.execute("CREATE INDEX IF NOT EXISTS repos_pushed ON repos(pushed_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS repos_created ON repos(created_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS repos_forks ON repos(forks)")
    conn.execute("CREATE INDEX IF NOT EXISTS repos_parent ON repos(parent_ghr_id, stars DESC, ghr_id, enrich_status)")
    conn.executescript(ENRICH_SCHEMA)
    conn.commit()
    cleanup_trending(conn)
    return conn


def get_meta(conn: sqlite3.Connection, key: str) -> str | None:
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute("INSERT INTO meta(key, value) VALUES (?, ?) "
                 "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))


def touch_sync(conn: sqlite3.Connection) -> None:
    """`meta.last_sync` is the data's "as of"; the web side shows it and keys its index on it."""
    set_meta(conn, "last_sync", now_iso())


def reject_reason(node: dict, exclude_topics: tuple[str, ...] = (), *,
                  require_license: bool = True) -> str | None:
    """Why a GitHub repo node is not a repo we keep, or None if it qualifies."""
    if node.get("isArchived"):
        return "archived"
    if node.get("isMirror"):
        return "mirror"
    if node.get("isTemplate"):
        return "template"
    if require_license and not node.get("licenseInfo"):
        return "unlicensed"
    if exclude_topics and set(node_topics(node)) & set(exclude_topics):
        return "excluded-topic"
    return None


def node_topics(node: dict) -> list[str]:
    nodes = ((node.get("repositoryTopics") or {}).get("nodes")) or []
    return [n["topic"]["name"].lower() for n in nodes if n and n.get("topic")]


def _free_name_clash(conn: sqlite3.Connection, name: str, ghr_id: int) -> None:
    """A name can be reused by a different repo after a rename: free it up first."""
    clash = conn.execute("SELECT ghr_id FROM repos WHERE lower(full_name) = lower(?) AND ghr_id != ?",
                         (name, ghr_id)).fetchone()
    if clash:
        conn.execute("UPDATE repos SET full_name = full_name || '~' || ghr_id WHERE ghr_id = ?",
                     (clash[0],))


STATS_CHECKPOINT_DAYS = 30
STATS_KEEP_DAYS = 30  # the longest growth window; older snapshots are never read
GAIN_WINDOWS = (1, 7, 30)
GAIN_GAP_TOLERANCE = 2  # days between collector runs a growth window may span (one missed run)


def prune_stats(conn: sqlite3.Connection, keep_days: int = STATS_KEEP_DAYS) -> int:
    """Delete star snapshots older than `keep_days` before the newest snapshot day, keeping each
    repo's newest row on or before that cutoff: it is the baseline the longest window reads.
    Returns the number of rows deleted."""
    latest = conn.execute("SELECT MAX(day) FROM repo_stats").fetchone()[0]
    if not latest:
        return 0
    cutoff = (date.fromisoformat(latest) - timedelta(days=keep_days)).isoformat()
    cur = conn.execute(
        "DELETE FROM repo_stats WHERE day < :cutoff AND day < "
        "(SELECT MAX(s.day) FROM repo_stats s WHERE s.ghr_id = repo_stats.ghr_id AND s.day <= :cutoff)",
        {"cutoff": cutoff})
    conn.commit()
    return cur.rowcount


def stats_run_days(conn: sqlite3.Connection, anchor: str) -> list[str]:
    """Days (newest first) the collector ran, back to just before the longest growth window: days
    with any snapshot row plus the days it noted in meta. One index seek per day, no table scan."""
    since = (date.fromisoformat(anchor) - timedelta(days=max(GAIN_WINDOWS) + GAIN_GAP_TOLERANCE)).isoformat()
    rows = conn.execute(
        "WITH RECURSIVE d(day) AS (SELECT MAX(day) FROM repo_stats UNION ALL "
        "SELECT (SELECT MAX(day) FROM repo_stats WHERE day < d.day) FROM d "
        "WHERE d.day IS NOT NULL AND d.day > ?) SELECT day FROM d WHERE day IS NOT NULL", (since,))
    meta = conn.execute("SELECT value FROM meta WHERE key = 'stats_run_days'").fetchone()
    noted = [d for d in (meta[0].split(",") if meta and meta[0] else []) if d]
    return sorted({r[0] for r in rows} | set(noted), reverse=True)


def valid_gain_windows(run_days: Iterable[str], anchor: str,
                       windows: Iterable[int] = GAIN_WINDOWS,
                       tolerance: int = GAIN_GAP_TOLERANCE) -> frozenset[int]:
    """The windows (in days) whose growth can be trusted. Snapshots are sparse per repo, so a gap
    in the collector's runs looks like a quiet repo and would put weeks of growth into a one-day
    number. A window is valid when a run day lies within `tolerance` days before its start and
    no two consecutive run days from there to `anchor` are more than `tolerance` days apart."""
    days = sorted({date.fromisoformat(d) for d in run_days})
    end = date.fromisoformat(anchor)
    ok = set()
    for n in windows:
        target = end - timedelta(days=n)
        base = max((d for d in days if d <= target), default=None)
        if base is None or (target - base).days > tolerance:
            continue
        span = [d for d in days if base <= d <= end]
        if all((b - a).days <= tolerance for a, b in pairwise(span)):
            ok.add(n)
    return frozenset(ok)


def _note_run_day(conn: sqlite3.Connection, day: str) -> None:
    """Remember that the collector ran on `day` (meta `stats_run_days`, the last 45 days). Sparse
    snapshots write no row for a repo that did not change, so a quiet day could otherwise look
    like a day the collector did not run."""
    row = conn.execute("SELECT value FROM meta WHERE key = 'stats_run_days'").fetchone()
    days = row[0].split(",") if row and row[0] else []
    if day in days:
        return
    days = sorted({*days, day})[-45:]
    set_meta(conn, "stats_run_days", ",".join(days))


def record_snapshot(conn: sqlite3.Connection, ghr_id: int, day: str, stars: int | None,
                    forks: int | None, *, snap_state: set[str] | None = None) -> bool:
    """Sparse star snapshots. Write `(ghr_id, day, stars, forks)` only when the repo has no row,
    its latest row has other stars or forks, or its latest row is `STATS_CHECKPOINT_DAYS` or more
    days old (a checkpoint). Readers take, for any target day, the latest row with day <= target."""
    if stars is None:
        return False
    day_key = f"day:{day}"
    if snap_state is None or day_key not in snap_state:
        _note_run_day(conn, day)
        if snap_state is not None:
            snap_state.add(day_key)
    last = conn.execute("SELECT day, stars, forks FROM repo_stats WHERE ghr_id = ? "
                        "ORDER BY day DESC LIMIT 1", (ghr_id,)).fetchone()
    if last is not None and last[1] == stars and last[2] == forks:
        try:
            age = (date.fromisoformat(day) - date.fromisoformat(last[0])).days
        except ValueError:
            age = STATS_CHECKPOINT_DAYS
        if age < STATS_CHECKPOINT_DAYS:
            # The first skipped day makes the table sparse; tell the server (it forward-fills
            # sparklines and history only when this marker is present).
            if snap_state is None or "sparse" not in snap_state:
                conn.execute(
                    "INSERT OR IGNORE INTO meta(key, value) VALUES ('repo_stats_sparse', '1')"
                )
                if snap_state is not None:
                    snap_state.add("sparse")
            return False
    conn.execute("INSERT OR REPLACE INTO repo_stats(ghr_id, day, stars, forks) VALUES (?,?,?,?)",
                 (ghr_id, day, stars, forks))
    return True


def upsert_repo(conn: sqlite3.Connection, node: dict, *, now: str, day: str,
                snap_state: set[str] | None = None) -> bool:
    """Insert or update one repo from a GraphQL node and record today's star snapshot.
    Returns True when the repo is new. README columns are never touched here."""
    ghr_id, name = node["databaseId"], node["nameWithOwner"]
    _free_name_clash(conn, name, ghr_id)
    existed = conn.execute("SELECT 1 FROM repos WHERE ghr_id = ?", (ghr_id,)).fetchone() is not None
    lic = node.get("licenseInfo") or {}
    parent = node.get("parent") or {}
    stars = node.get("stargazerCount")
    conn.execute(
        """INSERT INTO repos (ghr_id, node_id, full_name, url, language, description, topics,
             homepage, license, archived, is_fork, parent_ghr_id, parent_full_name,
             stars, forks, open_issues, stars_at,
             created_at, pushed_at, first_seen, last_seen, enriched_at, enrich_status)
           VALUES (:id, :node, :name, :url, :lang, :desc, :topics, :home, :lic, :arch, :fork,
             :parent_id, :parent_name, :stars, :forks, :issues, :now, :created, :pushed,
             :now, :now, :now, 'ok')
           ON CONFLICT(ghr_id) DO UPDATE SET
             node_id = excluded.node_id, full_name = excluded.full_name, url = excluded.url,
             language = excluded.language, description = excluded.description,
             topics = excluded.topics, homepage = excluded.homepage, license = excluded.license,
             archived = excluded.archived, is_fork = excluded.is_fork,
             parent_ghr_id = excluded.parent_ghr_id, parent_full_name = excluded.parent_full_name,
             stars = excluded.stars, forks = excluded.forks, open_issues = excluded.open_issues,
             stars_at = excluded.stars_at, created_at = excluded.created_at,
             pushed_at = excluded.pushed_at, last_seen = excluded.last_seen,
             enriched_at = excluded.enriched_at, enrich_status = 'ok'""",
        {"id": ghr_id, "node": node.get("id"), "name": name,
         "url": node.get("url") or f"https://github.com/{name}",
         "lang": (node.get("primaryLanguage") or {}).get("name"),
         "desc": node.get("description"), "topics": json.dumps(node_topics(node)),
         "home": node.get("homepageUrl") or None, "lic": lic.get("spdxId") or lic.get("key"),
         "arch": int(bool(node.get("isArchived"))), "fork": int(bool(node.get("isFork"))),
         "parent_id": parent.get("databaseId"), "parent_name": parent.get("nameWithOwner"),
         "stars": stars, "forks": node.get("forkCount"),
         "issues": (node.get("openIssues") or {}).get("totalCount"), "now": now,
         "created": node.get("createdAt"), "pushed": node.get("pushedAt")})
    if isinstance(node.get("fundingLinks"), list):
        links = [{"platform": x.get("platform"), "url": x.get("url")} for x in node["fundingLinks"]]
        conn.execute("INSERT INTO repo_money(ghr_id, funding) VALUES (?, ?) "
                     "ON CONFLICT(ghr_id) DO UPDATE SET funding = excluded.funding",
                     (ghr_id, json.dumps(links)))
    record_snapshot(conn, ghr_id, day, stars, node.get("forkCount"), snap_state=snap_state)
    return not existed


def touch_repo(conn: sqlite3.Connection, node: dict, *, now: str, day: str,
               snap_state: set[str] | None = None) -> None:
    """Light daily update from a `NODES_LIGHT` node: updates stars, forks, push time, rename and
    license/status/parent fields plus today's star snapshot. Preserves `enrich_status` (so `below`
    repos wait for `apply_threshold`) and never touches topics, open_issues, description, language,
    homepage or repo_money."""
    ghr_id, name = node["databaseId"], node["nameWithOwner"]
    _free_name_clash(conn, name, ghr_id)
    lic = node.get("licenseInfo") or {}
    parent = node.get("parent") or {}
    stars = node.get("stargazerCount")
    conn.execute(
        """UPDATE repos SET
             full_name = :name, url = :url, license = :lic,
             archived = :arch, is_fork = :fork,
             parent_ghr_id = :parent_id, parent_full_name = :parent_name,
             stars = :stars, forks = :forks,
             stars_at = :now, pushed_at = :pushed, last_seen = :now, enriched_at = :now
           WHERE ghr_id = :id""",
        {
            "id": ghr_id,
            "name": name,
            "url": node.get("url") or f"https://github.com/{name}",
            "lic": lic.get("spdxId") or lic.get("key"),
            "arch": int(bool(node.get("isArchived"))),
            "fork": int(bool(node.get("isFork"))),
            "parent_id": parent.get("databaseId"),
            "parent_name": parent.get("nameWithOwner"),
            "stars": stars,
            "forks": node.get("forkCount"),
            "now": now,
            "pushed": node.get("pushedAt"),
        },
    )
    record_snapshot(conn, ghr_id, day, stars, node.get("forkCount"), snap_state=snap_state)


def mark(conn: sqlite3.Connection, ghr_id: int, status: str, now: str) -> None:
    conn.execute("UPDATE repos SET enrich_status = ?, enriched_at = ? WHERE ghr_id = ?",
                 (status, now, ghr_id))


def apply_threshold(conn: sqlite3.Connection, min_stars: int) -> None:
    """Visible means: qualifies and has at least `min_stars` (or trended recently). Lowering the
    threshold brings the hidden `below` repos back with the stars we last saw; raising it hides
    without deleting."""
    window = f"-{TRENDING_KEEP_DAYS} days"
    conn.execute(
        "UPDATE repos SET enrich_status = 'below' "
        "WHERE enrich_status = 'ok' AND COALESCE(stars, 0) < ? "
        "AND NOT EXISTS (SELECT 1 FROM trending_repos t WHERE t.ghr_id = repos.ghr_id AND t.day >= date('now', ?))",
        (min_stars, window),
    )
    conn.execute(
        "UPDATE repos SET enrich_status = 'ok' "
        "WHERE enrich_status = 'below' AND (COALESCE(stars, 0) >= ? "
        "OR EXISTS (SELECT 1 FROM trending_repos t WHERE t.ghr_id = repos.ghr_id AND t.day >= date('now', ?)))",
        (min_stars, window),
    )
    set_meta(conn, "min_stars", str(min_stars))


def free_readmes_below(conn: sqlite3.Connection, min_stars: int) -> dict[str, int]:
    """Drop stored READMEs (and their README search chunks) of repos under `min_stars`. The
    file is not shrunk: run `VACUUM` by hand to give the space back. Does nothing for 0."""
    out = {"readmes": 0, "chunks": 0}
    if min_stars <= 0:
        return out
    below = "COALESCE(stars, 0) < ?"
    out["chunks"] = conn.execute(
        f"DELETE FROM chunks WHERE kind = 'readme' AND ghr_id IN "
        f"(SELECT ghr_id FROM repos WHERE {below})", (min_stars,)).rowcount
    out["readmes"] = conn.execute(
        f"UPDATE repos SET readme = NULL, readme_sha = NULL, readme_at = NULL "
        f"WHERE readme IS NOT NULL AND {below}", (min_stars,)).rowcount
    if out["readmes"] or out["chunks"]:
        touch_sync(conn)
    conn.commit()
    return out


def prune(conn: sqlite3.Connection, *, dry_run: bool = False) -> dict[str, int]:
    """Delete hidden repos for good, with their chunks and star snapshots."""
    marks = ",".join("?" * len(HIDDEN))
    ids = [r[0] for r in conn.execute(f"SELECT ghr_id FROM repos WHERE enrich_status IN ({marks})",
                                      HIDDEN)]
    out = {"repos": len(ids), "chunks": 0, "snapshots": 0}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        q = ",".join("?" * len(part))
        out["chunks"] += conn.execute(f"SELECT COUNT(*) FROM chunks WHERE ghr_id IN ({q})",
                                      part).fetchone()[0]
        out["snapshots"] += conn.execute(f"SELECT COUNT(*) FROM repo_stats WHERE ghr_id IN ({q})",
                                         part).fetchone()[0]
        if not dry_run:
            conn.execute(f"DELETE FROM chunks WHERE ghr_id IN ({q})", part)
            conn.execute(f"DELETE FROM repo_lists WHERE ghr_id IN ({q}) OR list_id IN ({q})",
                         part + part)
            conn.execute(f"DELETE FROM repo_papers WHERE ghr_id IN ({q})", part)
            conn.execute(f"DELETE FROM paper_src WHERE ghr_id IN ({q})", part)
            for table in ("repo_money",):
                conn.execute(f"DELETE FROM {table} WHERE ghr_id IN ({q})", part)
            conn.execute(f"DELETE FROM repo_stats WHERE ghr_id IN ({q})", part)
            conn.execute(f"DELETE FROM repos WHERE ghr_id IN ({q})", part)
    if not dry_run:
        touch_sync(conn)
        conn.commit()
        if get_meta(conn, "facts_ready") == "1":
            rebuild_facts(conn)
    return out


def warm_page_cache(db_path: Path) -> dict[str, int]:
    """Read-only pass over hot search/facet tables and indexes to pull their pages into the OS
    page cache (e.g. after a daily collector run that evicted pages)."""
    path = Path(db_path)
    if not path.exists():
        raise FileNotFoundError(f"database not found: {path}")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        scans: list[tuple[str, str]] = []
        for prefix in ("chunks_fts", "chunks_cjk_fts"):
            if f"{prefix}_data" in tables:
                scans.append((f"{prefix}_data", f"SELECT SUM(length(block)) FROM {prefix}_data"))
            if f"{prefix}_idx" in tables:
                scans.append((f"{prefix}_idx", f"SELECT COUNT(*) FROM {prefix}_idx"))
            if f"{prefix}_docsize" in tables:
                scans.append((f"{prefix}_docsize", f"SELECT SUM(length(sz)) FROM {prefix}_docsize"))
        if "repo_facts" in tables:
            scans.extend([
                ("repo_facts",
                 ("SELECT COUNT(*), SUM(length(full_name) + length(COALESCE(description, '')) "
                  "+ length(COALESCE(topics, ''))) FROM repo_facts")),
                ("repo_facts", "SELECT COUNT(*) FROM repo_facts WHERE stars >= 0"),
                ("repo_facts", "SELECT language, COUNT(*) FROM repo_facts GROUP BY language"),
                ("repo_facts",
                 "SELECT license_lower, COUNT(*) FROM repo_facts GROUP BY license_lower"),
                ("repo_facts", "SELECT license, COUNT(*) FROM repo_facts GROUP BY license"),
                ("repo_facts", "SELECT COUNT(*) FROM repo_facts WHERE forks >= 0"),
                ("repo_facts", "SELECT COUNT(*) FROM repo_facts WHERE pushed_at IS NOT NULL"),
                ("repo_facts", "SELECT COUNT(*) FROM repo_facts WHERE created_at IS NOT NULL"),
                ("repo_facts", "SELECT COUNT(*) FROM repo_facts WHERE full_name_lower >= ''"),
            ])
        if "repo_topics" in tables:
            scans.extend([
                ("repo_topics", "SELECT COUNT(*), SUM(length(topic)) FROM repo_topics"),
                ("repo_topics", "SELECT COUNT(*) FROM repo_topics WHERE ghr_id >= 0"),
            ])
        for _, sql in scans:
            conn.execute(sql).fetchall()
        warmed_tables = len({name for name, _ in scans})
        return {"tables": warmed_tables, "scans": len(scans)}
    finally:
        conn.close()
