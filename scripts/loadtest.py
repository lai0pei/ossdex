"""Load test for a running ossdex-server.

Closed loop: N virtual users each send a request, wait for the reply, and send the next one until
the duration ends. By default every request is *uncached* (random filters and search words), which
is the worst case; `--cached` draws from a small fixed pool instead, to see the cache's effect.

    uv run python scripts/loadtest.py --base-url http://127.0.0.1:8200 --scenario mix -c 20 -d 30
    uv run python scripts/loadtest.py --scenario mcp -c 20 --host-header ossdex.example.com

Scenarios:
  mix  60% list, 25% text search, 15% repo detail / MCP tool call   (the web UI plus some MCP)
  api  25% each: /api/repos list, /api/facets, /api/discover, keyword search (the scale benchmark;
       pair it with scripts/make_synthetic_db.py)
  mcp  100% MCP tools/call (search_repos, list_repos, get_repo, find_similar, count_repos)
  all  every API GET route and all 9 MCP tools (plus tools/list), chosen evenly;
       the slowest tools get as much traffic
       as the cheap ones, which is the stress case

Stress mode: `--ramp 10,25,50,100,200` runs each concurrency for -d seconds and prints one row per
step. It stops at the first step with more than --max-error-pct errors (default 5) or a p95 above
--max-p95-ms (default 2000), and reports the last step that held.

    uv run python scripts/loadtest.py --scenario all --ramp 10,25,50,100 -d 20

Rate limiting is off on localhost unless OSSDEX_RATE_LIMIT=on: leave it off to measure capacity,
turn it on to see the 429/503 behaviour. Non-local URLs need --allow-remote.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import statistics
import time
from collections import Counter
from urllib.parse import urlparse

import httpx

MCP_HEADERS = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
SORTS = ["stars", "pushed", "forks", "gain_7d", "created"]


class Pools:
    def __init__(self, languages: list[str], topics: list[str], repos: list[str],
                 lists: list[str] | None = None):
        self.languages, self.topics, self.repos = languages, topics, repos
        self.lists = lists or []


async def discover(client: httpx.AsyncClient) -> Pools:
    facets = (await client.get("/api/facets")).json()
    languages = [x["value"] for x in facets.get("languages", [])][:40] or ["Python"]
    topics = [x["value"] for x in facets.get("topics", [])][:300] or ["ai"]
    page = (await client.get("/api/repos", params={"page_size": 100})).json()
    repos = [r["full_name"] for r in page["items"]] or ["acme/example"]
    awesome = (await client.get("/api/explore/lists", params={"limit": 50})).json().get("items", [])
    return Pools(languages, topics, repos, [x["full_name"] for x in awesome])


def make_requests(pools: Pools, rng: random.Random, scenario: str, cached: bool):
    """Return a function that yields one (label, method, url, params, json_body) per call."""
    def pick(seq):
        return rng.choice(seq[:5]) if cached else rng.choice(seq)

    def stars():
        return rng.choice([1000, 5000]) if cached else rng.randint(1000, 30000)

    def words():
        return " ".join(pick(pools.topics) for _ in range(rng.choice([1, 2, 2, 3])))

    def rpc(tool, arguments):
        body = {"jsonrpc": "2.0", "id": rng.randint(1, 10**9), "method": "tools/call",
                "params": {"name": tool, "arguments": arguments}}
        return (f"mcp:{tool}", "POST", "/mcp", None, body)

    def rpc_method(method):
        body = {"jsonrpc": "2.0", "id": rng.randint(1, 10**9), "method": method, "params": {}}
        return (f"mcp:{method}", "POST", "/mcp", None, body)

    def list_req():
        return ("list", "GET", "/api/repos", {"sort": rng.choice(SORTS[:2] if cached else SORTS),
                "languages": pick(pools.languages), "min_stars": stars(),
                "page": 1 if cached else rng.randint(1, 5), "page_size": 50}, None)

    def search_req():
        return ("search", "GET", "/api/repos", {"q": words(), "min_stars": stars()}, None)

    def detail_req():
        return ("detail", "GET", f"/api/repos/{pick(pools.repos)}", None, None)

    def mcp_req():
        kind = rng.choices(["search_repos", "list_repos", "get_repo", "find_similar", "count_repos"],
                           [40, 25, 15, 10, 10])[0]
        if kind == "search_repos":
            return rpc(kind, {"query": words(), "limit": 10})
        if kind == "list_repos":
            return rpc(kind, {"language": pick(pools.languages), "min_stars": stars(), "limit": 10})
        if kind == "get_repo":
            return rpc(kind, {"full_name": pick(pools.repos)})
        if kind == "find_similar":
            return rpc(kind, {"full_name": pick(pools.repos), "limit": 6})
        return rpc(kind, {"group_by": rng.choice(["language", "license_kind", "created_year"]),
                          "min_stars": stars()})

    def mix():
        r = rng.random()
        if r < 0.60:
            return list_req()
        if r < 0.85:
            return search_req()
        return detail_req() if r < 0.925 else mcp_req()

    def facets_req():
        f = {"languages": pick(pools.languages)} if rng.random() < 0.5 else {}
        return ("facets", "GET", "/api/facets", f | {"min_stars": stars()}, None)

    def discover_req():
        return ("discover", "GET", "/api/discover", {"seed": rng.randint(1, 5 if cached else 10**6)}, None)

    def api():
        return rng.choice([list_req, facets_req, discover_req, search_req])()

    def get(label, url, params=None):
        return lambda: (label, "GET", url, params() if callable(params) else params, None)

    def tool(name, args):
        return lambda: rpc(name, args())

    repo = lambda: pick(pools.repos)
    lang = lambda: pick(pools.languages)
    api_all = [
        get("status", "/api/status"),
        discover_req,
        get("discover/niches", "/api/discover/niches"),
        list_req, search_req, facets_req,
        get("facets/values", "/api/facets/values",
            lambda: {"kind": "topics", "q": pick(pools.topics)}),
        get("trending", "/api/trending",
            lambda: {"since": rng.choice(["daily", "weekly", "monthly"]), "limit": 50}),
        get("explore/topics", "/api/explore/topics"),
        get("explore/lists", "/api/explore/lists"),
        get("explore/languages", "/api/explore/languages"),
        lambda: ("repo/similar", "GET", f"/api/repos/{repo()}/similar", None, None),
        detail_req,
    ]
    if pools.lists:
        api_all.append(lambda: ("explore/list", "GET",
                                f"/api/explore/lists/{pick(pools.lists)}", None, None))
    mcp_all = [
        tool("search_repos", lambda: {"query": words(), "limit": 10}),
        tool("list_repos", lambda: {"language": lang(), "min_stars": stars(), "limit": 10}),
        tool("get_repo", lambda: {"full_name": repo()}),
        tool("find_similar", lambda: {"full_name": repo(), "limit": 6}),
        tool("compare_repos", lambda: {"full_names": rng.sample(pools.repos, 3)}),
        tool("count_repos", lambda: {"group_by": rng.choice(
            ["language", "license_kind", "topic", "created_year"]), "min_stars": stars()}),
        tool("get_readme_section", lambda: {"full_name": repo(), "query": pick(pools.topics)}),
        tool("trending", lambda: {"period": rng.choice(["day", "week", "month"]), "language": lang()}),
        tool("facets", lambda: {"kind": rng.choice(["languages", "topics", "licenses"])}),
        lambda: rpc_method("tools/list"),
    ]

    def every():
        return rng.choice(api_all + mcp_all)()

    return {"mcp": mcp_req, "api": api, "all": every}.get(scenario, mix)


async def user(client, pools, scenario, cached, seed, deadline, results, host_header):
    rng = random.Random(seed)
    nxt = make_requests(pools, rng, scenario, cached)
    extra = {"Host": host_header} if host_header else {}
    while time.monotonic() < deadline:
        label, method, url, params, body = nxt()
        headers = extra | (MCP_HEADERS if body else {})
        started = time.perf_counter()
        try:
            resp = await client.request(method, url, params=params, json=body, headers=headers)
            status = resp.status_code
            if status == 200 and body:  # an MCP reply can be 200 with a JSON-RPC error inside
                status = 200 if "error" not in resp.json() else 599
        except httpx.HTTPError as e:
            status = type(e).__name__
        results.append((label, status, time.perf_counter() - started))


def pct(values: list[float], q: float) -> float:
    return statistics.quantiles(values, n=100, method="inclusive")[int(q) - 1] if len(values) > 1 else (
        values[0] if values else 0.0)


def report(results, elapsed: float, label: str) -> dict:
    ok = [t for _, s, t in results if s == 200]
    codes = Counter(str(s) for _, s, _ in results)
    summary = {"requests": len(results), "rps": round(len(results) / elapsed, 1),
               "ok": len(ok), "statuses": dict(codes),
               "p50_ms": round(1000 * pct(ok, 50)), "p95_ms": round(1000 * pct(ok, 95)),
               "p99_ms": round(1000 * pct(ok, 99)), "max_ms": round(1000 * max(ok, default=0))}
    print(f"\n== {label}")
    print(f"{summary['requests']} requests in {elapsed:.0f}s = {summary['rps']} req/s; statuses {summary['statuses']}")
    print(f"latency of the 200s: p50 {summary['p50_ms']} ms  p95 {summary['p95_ms']} ms  "
          f"p99 {summary['p99_ms']} ms  max {summary['max_ms']} ms")
    by = {}
    for lab, s, t in results:
        if s == 200:
            by.setdefault(lab, []).append(t)
    for lab, ts in sorted(by.items(), key=lambda kv: -len(kv[1])):
        print(f"  {lab:22} n={len(ts):5d}  p50 {1000 * pct(ts, 50):6.0f} ms  p95 {1000 * pct(ts, 95):6.0f} ms")
    return summary


async def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base-url", default="http://127.0.0.1:8200")
    ap.add_argument("--scenario", choices=["mix", "mcp", "api", "all"], default="mix")
    ap.add_argument("--ramp", help="comma-separated concurrencies, e.g. 10,25,50,100 (stress mode)")
    ap.add_argument("--max-error-pct", type=float, default=5.0, help="ramp stops above this")
    ap.add_argument("--max-p95-ms", type=float, default=2000.0, help="ramp stops above this")
    ap.add_argument("--allow-remote", action="store_true",
                    help="allow a base URL that is not localhost (can hurt real users)")
    ap.add_argument("-c", "--concurrency", type=int, default=20)
    ap.add_argument("-d", "--duration", type=float, default=30.0, help="seconds")
    ap.add_argument("--cached", action="store_true", help="draw from a small pool (cache-friendly)")
    ap.add_argument("--host-header", help="Host to send (the OSSDEX_PUBLIC_HOST value, for /mcp)")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--json", action="store_true", help="also print the summary as one JSON line")
    args = ap.parse_args()

    host = urlparse(args.base_url).hostname
    if host not in ("localhost", "127.0.0.1", "::1") and not args.allow_remote:
        raise SystemExit(f"refusing to load-test {host}: pass --allow-remote if you mean it")

    steps = [int(x) for x in args.ramp.split(",")] if args.ramp else [args.concurrency]
    limits = httpx.Limits(max_connections=max(steps) + 5)
    held = None
    async with httpx.AsyncClient(base_url=args.base_url, limits=limits, timeout=30) as client:
        pools = await discover(client)
        for conc in steps:
            results: list = []
            t0 = time.monotonic()
            await asyncio.gather(*(user(client, pools, args.scenario, args.cached,
                                        args.seed * 1000 + i, t0 + args.duration, results,
                                        args.host_header) for i in range(conc)))
            elapsed = time.monotonic() - t0
            label = (f"{args.scenario}, {conc} concurrent, "
                     f"{'cache-friendly' if args.cached else 'uncached'}")
            summary = report(results, elapsed, label)
            if args.json:
                print(json.dumps({"label": label, **summary}))
            if not args.ramp:
                continue
            errors = 100 * (1 - summary["ok"] / max(summary["requests"], 1))
            bad = errors > args.max_error_pct or summary["p95_ms"] > args.max_p95_ms
            print(f"-> {conc} concurrent: {errors:.1f}% errors, p95 {summary['p95_ms']} ms "
                  f"{'BREAKS the limits' if bad else 'holds'}")
            if bad:
                break
            held = (conc, summary["rps"])
    if args.ramp:
        print(f"\nsustainable up to {held[0]} concurrent / {held[1]} req/s" if held
              else "\nthe first step already broke the limits")


if __name__ == "__main__":
    asyncio.run(main())
