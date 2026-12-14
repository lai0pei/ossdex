"""Read-only access to ossdex.db (the collector owns writes; the web side only reads)."""

from __future__ import annotations

import os
import re
import sqlite3
import threading
import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path

from ossdex_core.store import (
    GAIN_WINDOWS,
    HIDDEN,
    SCHEMA_VERSION,
    valid_gain_windows,
)

BUSY_RETRIES = 5
MMAP_BYTES = 2_147_418_112  # SQLite's default ceiling; the database is mapped, not read()
ENRICH_TABLES = r"repo_lists|repo_papers|papers|repo_money|trending_repos"

# `gone`, `filtered` and `below` (under the star threshold) repos are hidden everywhere.
VISIBLE = "COALESCE(enrich_status, '') NOT IN (" + ",".join(f"'{s}'" for s in HIDDEN) + ")"
# a repo with a README is fully indexed; the rest are known by their GitHub metadata only
ENRICHED = "readme IS NOT NULL"


class DbError(RuntimeError):
    pass


class QueryTimeout(DbError):
    """The request used up its time budget, or waited too long for a free query slot."""


_RUN_DAYS_BACK = max(GAIN_WINDOWS) + 2  # same reach as `stats_run_days`


class Anchor(str):
    """The newest snapshot day. It also says which growth windows can be trusted: `valid` holds
    the window sizes (days) with no collector gap in them. A plain string means all are valid."""

    valid: frozenset[int] = frozenset(GAIN_WINDOWS)

    def __new__(cls, day: str, valid: frozenset[int]):
        self = super().__new__(cls, day)
        self.valid = valid
        return self


def window_ok(anchor: str | None, days: int) -> bool:
    """True when growth over `days` can be measured from `anchor`."""
    return anchor is not None and days in getattr(anchor, "valid", GAIN_WINDOWS)


class ReadDb:
    """Read-only access with one SQLite connection per thread.

    SQLite releases the GIL while it runs a query, so threads with their own connections really run
    in parallel (WAL mode: readers never block each other or the collector's writer). Three limits
    keep a busy public server healthy:
    - each *lane* caps the requests using SQLite at once *in this process*: `max_concurrent` for the
      web UI's API (lane "api", default 1, see `open_db`) and `max_concurrent_mcp` for MCP tool
      calls (lane "mcp", defaults to the same number). Separate lanes mean a burst of slow MCP
      analyses cannot starve the UI, at the cost of up to two queries per process competing for
      the GIL. Python's sqlite3 hands the GIL over on every row step, so competing threads burn
      CPU in the kernel instead of working (measured: 4 threads in one process are slower than 1,
      while 4 processes are 4x faster). Scale with worker processes, not threads;
    - `budget()` gives a request a deadline and holds a slot for the whole request, so requests do
      not interleave; waiting for the slot counts against the deadline, and a request that cannot
      get one in time is refused (QueryTimeout) instead of piling up;
    - SQLite is *interrupted* when the deadline passes, so an abandoned query cannot keep a thread
      and a slot busy.
    """

    PROGRESS_STEPS = 20_000  # SQLite VM instructions between deadline checks

    LANES = ("api", "mcp", "warm")

    def __init__(self, path: Path, *, check_schema: bool = True, max_concurrent: int | None = None,
                 max_concurrent_mcp: int | None = None, query_timeout: float | None = None,
                 settle_seconds: float = 0):
        self.path = Path(path)
        if not self.path.exists():
            raise DbError(f"database not found: {self.path} "
                          "(run `ossdex-collector update` to collect repos, or set OSSDEX_DB)")
        self.query_timeout = query_timeout
        mcp_cap = max_concurrent if max_concurrent_mcp is None else max_concurrent_mcp
        self._gates: dict[str, threading.BoundedSemaphore | None] = {
            "api": threading.BoundedSemaphore(max_concurrent) if max_concurrent else None,
            "mcp": threading.BoundedSemaphore(mcp_cap) if mcp_cap else None,
            "warm": threading.BoundedSemaphore(1),  # cache warmup never queues behind visitors
        }
        self._gate = self._gates["api"]  # the lane for plain queries outside a budget() block
        self._local = threading.local()
        self._conns: list[sqlite3.Connection] = []
        self._conns_lock = threading.Lock()
        self._have: set[str] = set()
        self._facts_ready_version: int | None = None
        self._facts_ready: bool | None = None
        self._cjk_ready_version: int | None = None
        self._cjk_ready: bool | None = None
        self._ver_conn: sqlite3.Connection | None = None
        self._ver_lock = threading.Lock()
        self.settle_seconds = settle_seconds
        self._raw_ver: int | None = None
        self._raw_at = 0.0
        self._settled_ver: int | None = None
        self._gain_lock = threading.Lock()
        self._facet_cache: tuple[int | None, dict] = (None, {})  # unfiltered facets per version
        self._build_lock = threading.Lock()  # one explore build at a time
        self._gain_build_lock = threading.Lock()  # one gain-snapshot build at a time
        self._gain_version: int | None = None
        self._gain_cache: dict[int, object] = {}
        self._anchor_version: int | None = None
        self._anchor: Anchor | None = None
        self._theme_version: int | None = None
        self._theme_cache: dict[str, tuple[int, ...]] = {}
        self._chunks_count_version: int | None = None
        self._chunks_count: int | None = None
        self._visible_ids_version: int | None = None
        self._visible_ids: frozenset[int] | None = None
        if check_schema:
            version = self.conn.execute("PRAGMA user_version").fetchone()[0]
            if version != SCHEMA_VERSION:
                raise DbError(f"{self.path} has schema version {version}, expected "
                              f"{SCHEMA_VERSION}")

    def _connect(self) -> sqlite3.Connection:
        # each connection is used by its own thread only; the flag just lets close() run anywhere
        conn = sqlite3.connect(f"file:{self.path}?mode=ro", uri=True, timeout=10,
                               check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA mmap_size = {MMAP_BYTES}")  # no read() calls: pages come from the OS cache
        with self._conns_lock:
            self._conns.append(conn)
        return conn

    @property
    def conn(self) -> sqlite3.Connection:
        """This thread's connection (created on first use)."""
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = self._local.conn = self._connect()
        return conn

    # ---- time budget ----
    @contextmanager
    def budget(self, seconds: float | None = None, lane: str = "api") -> Iterator[None]:
        """Give the queries this thread runs inside the block one shared deadline and hold one slot
        of `lane` ("api" for the web UI, "mcp" for tool calls) for the whole block. Nested blocks
        keep the earlier deadline and the slot already held."""
        if lane not in self._gates:
            raise ValueError(f"lane must be one of {self.LANES}")
        gate = self._gates[lane]
        seconds = self.query_timeout if seconds is None else seconds
        previous = getattr(self._local, "deadline", None)
        if seconds is not None:
            deadline = time.monotonic() + seconds
            self._local.deadline = deadline if previous is None else min(previous, deadline)
        outermost = not getattr(self._local, "holding", False) and gate is not None
        try:
            if outermost:
                if not gate.acquire(timeout=seconds):
                    raise QueryTimeout("server busy: no free query slot before the time budget ended")
                self._local.holding = True
            try:
                yield
            finally:
                if outermost:
                    self._local.holding = False
                    gate.release()
        finally:
            self._local.deadline = previous

    def _run(self, sql: str, params: tuple) -> list[sqlite3.Row]:
        deadline = getattr(self._local, "deadline", None)
        conn = self.conn
        if deadline is None:
            return conn.execute(sql, params).fetchall()
        if time.monotonic() >= deadline:
            raise QueryTimeout("request time budget used up")
        conn.set_progress_handler(lambda: time.monotonic() >= deadline, self.PROGRESS_STEPS)
        try:
            return conn.execute(sql, params).fetchall()
        except sqlite3.OperationalError as e:
            if "interrupted" in str(e):
                raise QueryTimeout("query exceeded the time budget") from e
            raise
        finally:
            conn.set_progress_handler(None, 0)

    def _has(self, *names: str) -> bool:
        """Whether these tables exist. Snapshots from an older collector lack the newer ones; a
        `True` is remembered, a `False` is re-checked (the collector may add them while we run)."""
        if not self._have.issuperset(names):
            marks = ",".join("?" * len(names))
            got = {r[0] for r in self.conn.execute(
                f"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ({marks})", names)}
            self._have |= got
        return self._have.issuperset(names)

    @property
    def has_enrich(self) -> bool:  # Awesome lists and paper mentions
        return self._has("repo_lists", "repo_papers", "papers")

    @property
    def has_money(self) -> bool:  # funding links and business-model tags
        return self._has("repo_money")

    @property
    def sparse_stats(self) -> bool:
        """`repo_stats` holds rows only when stars/forks changed (meta `repo_stats_sparse` = 1,
        set by the collector). Without the marker the table is dense and read as stored."""
        return self.meta("repo_stats_sparse") == "1"

    @property
    def has_trending(self) -> bool:  # trending_repos snapshots
        return self._has("trending_repos")

    @property
    def has_facts(self) -> bool:  # narrow visible-only lookup tables (repo_facts/topics/signals)
        version = self.data_version()
        with self._gain_lock:
            if self._facts_ready_version == version and self._facts_ready is not None:
                return self._facts_ready
        ok = self._has("repo_facts", "repo_topics", "repo_signals") and self.meta("facts_ready") == "1"
        with self._gain_lock:
            self._facts_ready_version = version
            self._facts_ready = ok
        return ok

    @property
    def has_cjk_fts(self) -> bool:  # trigram FTS5 index over unspaced-script chunks
        version = self.data_version()
        with self._gain_lock:
            if self._cjk_ready_version == version and self._cjk_ready is not None:
                return self._cjk_ready
        ok = False
        if self._has("chunks_cjk", "chunks_cjk_fts") and self.meta("cjk_fts_ready") == "1":
            raw_max = self.meta("cjk_fts_max_id")
            if raw_max is not None:
                cur_max = self.scalar("SELECT COALESCE(MAX(id), 0) FROM chunks") or 0
                ok = int(cur_max) <= int(raw_max)
            else:
                ok = True
        with self._gain_lock:
            self._cjk_ready_version = version
            self._cjk_ready = ok
        return ok

    def chunks_count(self) -> int:
        """Total rows in `chunks`, cached per database version."""
        version = self.data_version()
        with self._gain_lock:
            if self._chunks_count_version == version and self._chunks_count is not None:
                return self._chunks_count
        count = int(self.scalar("SELECT COUNT(*) FROM chunks") or 0)
        with self._gain_lock:
            self._chunks_count_version = version
            self._chunks_count = count
        return count

    def visible_ids(self) -> frozenset[int]:
        """All visible `ghr_id`s, cached per database version."""
        version = self.data_version()
        with self._gain_lock:
            if self._visible_ids_version == version and self._visible_ids is not None:
                return self._visible_ids
        if self.has_facts:
            sql = "SELECT ghr_id FROM repo_facts"
        else:
            sql = f"SELECT ghr_id FROM repos WHERE {VISIBLE}"
        ids = frozenset(r[0] for r in self.query(sql))
        with self._gain_lock:
            self._visible_ids_version = version
            self._visible_ids = ids
        return ids

    def data_version(self) -> int:
        """Changes whenever another connection (the collector) commits, but only once the database
        has been quiet for `settle_seconds`: a collector run commits for hours, and every change
        drops all caches. It is only meaningful on one long-lived connection, so this uses its own,
        not the per-thread ones."""
        with self._ver_lock:
            if self._ver_conn is None:
                self._ver_conn = sqlite3.connect(f"file:{self.path}?mode=ro", uri=True, timeout=10,
                                                 check_same_thread=False)
            raw = self._ver_conn.execute("PRAGMA data_version").fetchone()[0]
            now = time.monotonic()
            if raw != self._raw_ver:
                self._raw_ver, self._raw_at = raw, now
            if self._settled_ver is None or now - self._raw_at >= self.settle_seconds:
                self._settled_ver = raw
            return self._settled_ver

    def get_gain_cache(self, version: int, days: int):
        """Return the cached gain snapshot for `(version, days)`, clearing stale versions."""
        with self._gain_lock:
            if self._gain_version != version:
                self._gain_cache.clear()
                self._gain_version = version
                return None
            return self._gain_cache.get(days)

    def set_gain_cache(self, version: int, days: int, value: object) -> None:
        """Store a gain snapshot for `(version, days)`, discarding older versions."""
        with self._gain_lock:
            if self._gain_version != version:
                self._gain_cache.clear()
                self._gain_version = version
            self._gain_cache[days] = value

    def get_theme_cache(self, version: int, key: str) -> tuple[int, ...] | None:
        """Return cached sorted repo IDs for `(version, key)`, clearing stale versions."""
        with self._gain_lock:
            if self._theme_version != version:
                self._theme_cache.clear()
                self._theme_version = version
                return None
            return self._theme_cache.get(key)

    def set_theme_cache(self, version: int, key: str, ids: tuple[int, ...]) -> None:
        """Store sorted repo IDs for `(version, key)`, discarding older versions."""
        with self._gain_lock:
            if self._theme_version != version:
                self._theme_cache.clear()
                self._theme_version = version
            self._theme_cache[key] = ids

    def query(self, sql: str, params: Iterable = ()) -> list[sqlite3.Row]:
        params = tuple(params)
        deadline = getattr(self._local, "deadline", None)
        take_slot = self._gate is not None and not getattr(self._local, "holding", False)
        if take_slot:  # outside a budget() block: one slot per query
            wait = None if deadline is None else max(deadline - time.monotonic(), 0.0)
            if not self._gate.acquire(timeout=wait):
                raise QueryTimeout("server busy: no free query slot before the time budget ended")
        try:
            for attempt in range(BUSY_RETRIES):
                try:
                    return self._run(sql, params)
                except sqlite3.OperationalError as e:
                    if "no such table" in str(e) and re.search(ENRICH_TABLES, str(e)):
                        return []  # a filter on enrichment data this database lacks: nothing matches
                    busy = "locked" in str(e) or "busy" in str(e)
                    if not busy or attempt == BUSY_RETRIES - 1:
                        raise
                    time.sleep(0.2 * (attempt + 1))
            return []
        finally:
            if take_slot:
                self._gate.release()

    def one(self, sql: str, params: Iterable = ()) -> sqlite3.Row | None:
        rows = self.query(sql, params)
        return rows[0] if rows else None

    def scalar(self, sql: str, params: Iterable = ()):
        row = self.one(sql, params)
        return row[0] if row else None

    def meta(self, key: str) -> str | None:
        return self.scalar("SELECT value FROM meta WHERE key = ?", (key,))

    @property
    def as_of(self) -> str | None:
        return self.meta("last_sync")

    def latest_day(self) -> str | None:
        """The newest star-snapshot day. Growth is measured back from it, not from the wall clock,
        so a few days without a collector run don't turn every gain into "no data"."""
        version = self.data_version()
        with self._gain_lock:
            if self._anchor_version == version:
                return self._anchor
        day = self.scalar("SELECT MAX(day) FROM repo_stats")
        anchor = None
        if day:
            runs = [r[0] for r in self.query(
                "WITH RECURSIVE d(day) AS (SELECT MAX(day) FROM repo_stats UNION ALL "
                "SELECT (SELECT MAX(day) FROM repo_stats WHERE day < d.day) FROM d "
                "WHERE d.day IS NOT NULL AND d.day > date(?, ?)) "
                "SELECT day FROM d WHERE day IS NOT NULL", (day, f"-{_RUN_DAYS_BACK} days"))]
            runs += [d for d in (self.meta("stats_run_days") or "").split(",") if d]
            anchor = Anchor(day, valid_gain_windows(runs, day))
        with self._gain_lock:
            self._anchor_version, self._anchor = version, anchor
        return anchor

    def history_days(self) -> int:
        """How many days of star snapshots exist (a growth window needs at least that many)."""
        # Two scalar subqueries let SQLite answer each end via an O(log N) seek on repo_stats_day
        # instead of scanning the entire index.
        row = self.one(
            "SELECT julianday((SELECT MAX(day) FROM repo_stats)) - "
            "julianday((SELECT MIN(day) FROM repo_stats))"
        )
        return int(row[0] or 0) if row else 0

    def close(self) -> None:
        with self._conns_lock:
            conns, self._conns = self._conns, []
        for c in conns:
            c.close()
        if self._ver_conn is not None:
            self._ver_conn.close()
            self._ver_conn = None
        with self._gain_lock:
            self._gain_cache.clear()
            self._gain_version = None
            self._theme_cache.clear()
            self._theme_version = None
            self._chunks_count = None
            self._chunks_count_version = None
            self._visible_ids = None
            self._visible_ids_version = None
            self._facts_ready = None
            self._facts_ready_version = None
            self._cjk_ready = None
            self._cjk_ready_version = None


def open_db(path: Path) -> ReadDb:
    """The production reader: per process, `OSSDEX_MAX_QUERIES` web UI requests (default 1) and
    `OSSDEX_MAX_QUERIES_MCP` MCP tool calls (default 1) using SQLite at once (to serve more, add
    worker processes), and each request limited to `OSSDEX_QUERY_TIMEOUT` seconds (default 5),
    queue time included."""
    cap = int(os.environ.get("OSSDEX_MAX_QUERIES") or 1)
    mcp_cap = int(os.environ.get("OSSDEX_MAX_QUERIES_MCP") or 1)
    timeout = float(os.environ.get("OSSDEX_QUERY_TIMEOUT") or 5)
    settle = float(os.environ.get("OSSDEX_SETTLE_SECONDS") or 120)  # caches outlive a collector run
    return ReadDb(path, max_concurrent=cap, max_concurrent_mcp=mcp_cap, query_timeout=timeout,
                  settle_seconds=settle)
