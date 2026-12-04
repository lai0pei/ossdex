"""Step 0 benchmark for plan 10: time GitHub GraphQL search vs nodes(ids:) and concurrency.

Read-only; uses GITHUB_TOKEN (or `gh auth token`) and node_ids from the local DB.
Uses distinct star ranges and distinct ID batches so GitHub query caching does not skew timings.
"""

from __future__ import annotations

import argparse
import sqlite3
import statistics
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass

import httpx
from ossdex_collector.collect import base_query
from ossdex_collector.github import API, RATE, REPO_FIELDS
from ossdex_core.config import load_settings, resolve_token

LIGHT_FIELDS = """
  databaseId id nameWithOwner url
  licenseInfo { spdxId key }
  stargazerCount forkCount
  pushedAt isArchived isFork isMirror isTemplate
"""

SEARCH_FULL = (
    "query($q: String!, $first: Int!) { " + RATE +
    " search(query: $q, type: REPOSITORY, first: $first) {"
    " repositoryCount pageInfo { hasNextPage endCursor }"
    " nodes { ... on Repository { " + REPO_FIELDS + " } } } }"
)
SEARCH_LIGHT = (
    "query($q: String!, $first: Int!) { " + RATE +
    " search(query: $q, type: REPOSITORY, first: $first) {"
    " repositoryCount pageInfo { hasNextPage endCursor }"
    " nodes { ... on Repository { " + LIGHT_FIELDS + " } } } }"
)
NODES_FULL = (
    "query($ids: [ID!]!) { " + RATE +
    " nodes(ids: $ids) { ... on Repository { " + REPO_FIELDS + " } } }"
)
NODES_LIGHT = (
    "query($ids: [ID!]!) { " + RATE +
    " nodes(ids: $ids) { ... on Repository { " + LIGHT_FIELDS + " } } }"
)


@dataclass
class Sample:
    dt: float
    cost: int = 0
    remaining: int | None = None
    items: int = 0
    limit_403: bool = False
    error: str | None = None


def run_one(client: httpx.Client, query: str, variables: dict) -> Sample:
    t0 = time.perf_counter()
    try:
        resp = client.post(f"{API}/graphql", json={"query": query, "variables": variables})
    except httpx.TransportError as e:
        return Sample(dt=time.perf_counter() - t0, error=type(e).__name__)
    dt = time.perf_counter() - t0
    if resp.status_code in (403, 429):
        return Sample(dt=dt, limit_403=True, error=f"HTTP {resp.status_code}")
    if resp.status_code != 200:
        return Sample(dt=dt, error=f"HTTP {resp.status_code}")
    try:
        payload = resp.json()
    except ValueError:
        return Sample(dt=dt, error="non-JSON")
    data = payload.get("data") or {}
    errors = [e for e in (payload.get("errors") or []) if (e or {}).get("type") != "NOT_FOUND"]
    rl = data.get("rateLimit") or {}
    cost = int(rl.get("cost") or 0)
    remaining = rl.get("remaining")
    if errors:
        is_rl = any((e or {}).get("type") == "RATE_LIMITED" for e in errors)
        return Sample(dt=dt, cost=cost, remaining=remaining, limit_403=is_rl,
                      error=errors[0].get("type") or "GQL_ERR")
    if "nodes" in data:
        items = len([x for x in (data["nodes"] or []) if x])
    else:
        items = len([x for x in ((data.get("search") or {}).get("nodes") or []) if x])
    return Sample(dt=dt, cost=cost, remaining=remaining, items=items)


def p90(vals: list[float]) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, int(0.9 * len(s)))
    return s[idx]


def bench(name: str, client: httpx.Client, query: str, var_list: list[dict], *,
          concurrency: int = 1, spacing: float = 0.25) -> tuple[float, int, int]:
    t0 = time.perf_counter()
    samples: list[Sample] = []
    if concurrency <= 1:
        for i, v in enumerate(var_list):
            if i and spacing > 0:
                time.sleep(spacing)
            s = run_one(client, query, v)
            samples.append(s)
            if s.limit_403:
                break
    else:
        with ThreadPoolExecutor(max_workers=concurrency) as ex:
            futs = []
            for i, v in enumerate(var_list):
                if i and spacing > 0:
                    time.sleep(spacing)
                futs.append(ex.submit(run_one, client, query, v))
            for f in as_completed(futs):
                samples.append(f.result())
    wall = time.perf_counter() - t0
    ok = [s for s in samples if not s.error]
    dts = [s.dt for s in ok]
    med = statistics.median(dts) if dts else 0.0
    p90_v = p90(dts)
    pts = sum(s.cost for s in samples)
    limits = sum(1 for s in samples if s.limit_403)
    errs = sum(1 for s in samples if s.error and not s.limit_403)
    rem = next((s.remaining for s in reversed(samples) if s.remaining is not None), None)
    items = sum(s.items for s in ok)
    first_err = next((s.error for s in samples if s.error), None)
    err_note = f" ({first_err})" if first_err else ""
    print(
        f"{name:32s} | ok={len(ok):2d}/{len(samples):2d} wall={wall:6.2f}s "
        f"med={med:5.2f}s p90={p90_v:5.2f}s | pts={pts:3d} ({pts / max(len(ok), 1):.1f}/req) "
        f"items={items:4d} | 403/429={limits} err={errs}{err_note} rem={rem}",
        flush=True,
    )
    return med, limits, pts


def main() -> int:
    ap = argparse.ArgumentParser(description="Benchmark GitHub GraphQL search vs nodes(ids:)")
    ap.add_argument("--n", type=int, default=30, help="requests per benchmark (default 30)")
    ap.add_argument("--concurrency", type=int, default=4, help="parallel workers for (e)/(f) (default 4)")
    ap.add_argument("--spacing", type=float, default=0.25, help="start spacing in seconds (default 0.25)")
    args = ap.parse_args()

    settings = load_settings()
    token = resolve_token(settings)
    if not token:
        print("error: GITHUB_TOKEN not set and `gh auth token` unavailable", file=sys.stderr)
        return 1

    conn = sqlite3.connect(f"file:{settings.db_path}?mode=ro", uri=True)
    need_ids = args.n * 100 * 3
    ids = [
        r[0]
        for r in conn.execute(
            "SELECT node_id FROM repos WHERE enrich_status = 'ok' AND node_id IS NOT NULL "
            "ORDER BY stars DESC LIMIT ?",
            (need_ids,),
        )
    ]
    conn.close()
    if len(ids) < args.n * 100:
        print(f"error: need at least {args.n * 100} node_ids in {settings.db_path}, found {len(ids)}",
              file=sys.stderr)
        return 1

    base = base_query(tuple(settings.exclude_topics))

    def search_vars(offset: int) -> list[dict]:
        # Distinct 10-star slices starting at 1000 + offset*10 so each query is uncached
        return [
            {"q": f"{base} stars:{1000 + (offset + i) * 10}..{1009 + (offset + i) * 10} sort:stars-desc",
             "first": 100}
            for i in range(args.n)
        ]

    def id_batches(group: int) -> list[dict]:
        start = (group * args.n * 100) % max(len(ids) - args.n * 100 + 1, 1)
        return [{"ids": ids[start + i * 100 : start + (i + 1) * 100]} for i in range(args.n)]

    client = httpx.Client(
        timeout=60,
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": "ossdex-bench",
            "Accept": "application/vnd.github+json",
        },
    )
    try:
        probe = run_one(client, "query { " + RATE + " }", {})
        if probe.error == "HTTP 401":
            print("error: GitHub rejected the token (HTTP 401): update GITHUB_TOKEN in .env", file=sys.stderr)
            return 1
        print(f"Benchmarking N={args.n}, concurrency={args.concurrency}, spacing={args.spacing}s "
              f"(remaining={probe.remaining})", flush=True)
        med_a, _, _ = bench("(a) search 100 full (1x)", client, SEARCH_FULL, search_vars(0),
                            concurrency=1, spacing=args.spacing)
        med_b, _, _ = bench("(b) search 100 light (1x)", client, SEARCH_LIGHT, search_vars(args.n),
                            concurrency=1, spacing=args.spacing)
        med_c, _, _ = bench("(c) nodes 100 light (1x)", client, NODES_LIGHT, id_batches(0),
                            concurrency=1, spacing=args.spacing)
        bench("(d) nodes 100 full (1x)", client, NODES_FULL, id_batches(1),
              concurrency=1, spacing=args.spacing)
        bench(f"(e) nodes 100 light ({args.concurrency}x)", client, NODES_LIGHT, id_batches(2),
              concurrency=args.concurrency, spacing=args.spacing)
        bench(f"(f1) search 100 full ({args.concurrency}x)", client, SEARCH_FULL, search_vars(2 * args.n),
              concurrency=args.concurrency, spacing=args.spacing)
        if med_b < med_a * 0.85:
            bench(f"(f2) search 100 light ({args.concurrency}x)", client, SEARCH_LIGHT,
                  search_vars(3 * args.n), concurrency=args.concurrency, spacing=args.spacing)
        print(f"\nRatio (a)/(c): {med_a / med_c:.1f}x faster per request" if med_c else "")
    finally:
        client.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
