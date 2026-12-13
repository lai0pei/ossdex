"""Build a synthetic ossdex.db with the real schema, for load tests at scale.

    uv run python scripts/make_synthetic_db.py --repos 20000 --out data/synthetic/ossdex.db
    uv run python scripts/make_synthetic_db.py                      # 500,000 repos (slow, big)
    OSSDEX_HOME=data/synthetic uv run --package ossdex-server ossdex-server serve --port 8300
    uv run python scripts/loadtest.py --base-url http://127.0.0.1:8300 -c 20 -d 30

The output goes under data/ (gitignored) by default. Only the top 20% of repos by stars get a
README (and README chunks), like the tiered README threshold in plan 23; every repo gets a card
chunk, so keyword search covers all of them. `repo_stats` is sparse: a row only when stars or forks
changed, a 30-day checkpoint, or the first row, and meta `repo_stats_sparse` = 1 marks it.
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import time
from datetime import date, timedelta
from pathlib import Path

from ossdex_core.chunks import index_chunks
from ossdex_core.store import connect, finish, set_meta

LANGS = ["Python", "TypeScript", "JavaScript", "Go", "Rust", "Java", "C++", "C", "C#", "Ruby", "PHP",
         "Kotlin", "Swift", "Shell", "Dart", "Scala", "Elixir", "Lua", "Zig", "Haskell"]
LANG_W = [20, 18, 14, 9, 8, 8, 5, 4, 3, 2, 2, 2, 1.5, 1.5, 1, 0.8, 0.5, 0.5, 0.4, 0.3]
LICENSES = ["MIT", "Apache-2.0", "GPL-3.0", "BSD-3-Clause", "AGPL-3.0", "MPL-2.0", "ISC", "LGPL-3.0",
            "Unlicense", "BSD-2-Clause"]
LICENSE_W = [45, 22, 10, 6, 3, 3, 3, 2, 2, 4]
WORDS = ["api", "agent", "vector", "search", "database", "cache", "queue", "stream", "parser", "compiler", "editor", "terminal", "kernel", "graph", "render", "engine", "framework", "client", "server", "proxy", "gateway", "auth", "cli", "sdk", "plugin", "monitor", "logger", "metrics", "deploy", "docker", "kubernetes", "llm", "rag", "embedding", "model", "train", "inference", "web", "mobile", "game", "audio", "video", "image", "pdf", "markdown", "sync", "backup", "crypto", "wallet", "network"]
TOPICS = WORDS + ["machine-learning", "devops", "security", "testing", "automation", "self-hosted", "awesome"]
FIRST = ["acme", "foo", "bar", "nova", "zed", "kilo", "orbit", "lumen", "atlas", "pixel", "quark"]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repos", type=int, default=500_000)
    ap.add_argument("--out", type=Path, default=Path("data/synthetic/ossdex.db"))
    ap.add_argument("--min-stars", type=int, default=100)
    ap.add_argument("--readme-share", type=float, default=0.20, help="top share of repos with a README")
    ap.add_argument("--days", type=int, default=35, help="days of star history")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--force", action="store_true", help="overwrite an existing --out")
    args = ap.parse_args()

    out = args.out
    if out.exists():
        if not args.force:
            sys.exit(f"{out} exists; pass --force to replace it")
        for suffix in ("", "-wal", "-shm"):
            Path(str(out) + suffix).unlink(missing_ok=True)
    rng = random.Random(args.seed)
    t0 = time.time()
    n = args.repos
    today = date.today()

    # Pareto stars: many near the minimum, a long tail up to hundreds of thousands
    stars = sorted((min(int(args.min_stars * rng.paretovariate(0.85)), 400_000) for _ in range(n)),
                   reverse=True)
    readme_cut = stars[max(int(n * args.readme_share) - 1, 0)]
    conn = connect(out)
    set_meta(conn, "min_stars", str(args.min_stars))
    set_meta(conn, "repo_stats_sparse", "1")
    now = f"{today.isoformat()}T06:00:00Z"
    batch_repos: list[tuple] = []
    batch_stats: list[tuple] = []

    def flush() -> None:
        conn.executemany(
            "INSERT INTO repos(ghr_id, node_id, full_name, url, language, description, topics, "
            "license, archived, is_fork, stars, forks, open_issues, stars_at, created_at, pushed_at, "
            "readme, first_seen, last_seen, enriched_at, enrich_status) "
            "VALUES (?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?,?,'ok')", batch_repos)
        conn.executemany("INSERT INTO repo_stats(ghr_id, day, stars, forks) VALUES (?,?,?,?)", batch_stats)
        conn.commit()
        batch_repos.clear()
        batch_stats.clear()

    for i, s in enumerate(stars, start=1):
        words = rng.sample(WORDS, 3)
        name = f"{rng.choice(FIRST)}{i % 997}/{words[0]}-{words[1]}-{i}"
        topics = rng.sample(TOPICS, rng.randint(0, 5))
        lang = rng.choices(LANGS, LANG_W)[0] if rng.random() > 0.04 else None
        forks = max(int(s * rng.uniform(0.03, 0.25)), 0)
        created = today - timedelta(days=rng.randint(30, 4000))
        pushed = today - timedelta(days=int(rng.expovariate(1 / 60)))
        desc = f"{words[0].title()} {words[1]} {words[2]} for {rng.choice(TOPICS)} workloads"
        readme = None
        if s >= readme_cut:
            readme = (f"# {name.split('/')[1]}\n\n{desc}.\n\n## Features\n\n"
                      + "\n".join(f"- {rng.choice(WORDS)} {rng.choice(WORDS)} {rng.choice(WORDS)} support"
                                  for _ in range(8))
                      + f"\n\n## Install\n\n```sh\npip install {words[0]}-{words[1]}\n```\n\n## Usage\n\n"
                      + " ".join(rng.choice(WORDS) for _ in range(120)) + "\n")
        batch_repos.append((
            i, f"N{i}", name, f"https://github.com/{name}", lang, desc, json.dumps(topics),
            rng.choices(LICENSES, LICENSE_W)[0] if rng.random() > 0.05 else None, s, forks,
            rng.randint(0, 200), now, created.isoformat(), pushed.isoformat(), readme,
            now, now, now))
        # Sparse history walked back from the current value: a row on the first day, whenever stars
        # or forks changed, and a checkpoint at 30 days since the last row.
        daily = max(s * 0.0006, 0.05)  # expected daily star gain
        vals, cur, curf = [], s, forks
        for d in range(args.days):  # d = days before today
            vals.append((today - timedelta(days=d), cur, curf))
            cur = max(cur - (rng.random() < min(daily, 0.9) and max(int(rng.expovariate(1 / max(daily, 1))), 1) or 0), 0)
            if rng.random() < 0.02 and curf:
                curf -= 1
        vals.reverse()
        last_row = None
        for day, st, fk in vals:
            if last_row is None or (st, fk) != last_row[1:] or (day - last_row[0]).days >= 30:
                batch_stats.append((i, day.isoformat(), st, fk))
                last_row = (day, st, fk)
        if i % 5000 == 0:
            flush()
            print(f"  {i:>9,} repos ({time.time() - t0:.0f}s)", file=sys.stderr)
    flush()
    # make sure today's newest day exists even if no repo changed (gains anchor on MAX(day))
    conn.execute("INSERT OR IGNORE INTO repo_stats SELECT ghr_id, ?, stars, forks FROM repos "
                 "WHERE ghr_id = 1", (today.isoformat(),))
    set_meta(conn, "last_sync", now)
    conn.commit()
    print(f"repos+stats written ({time.time() - t0:.0f}s); indexing chunks", file=sys.stderr)
    index_chunks(conn, readme_min_stars=readme_cut)
    finish(conn, full_rebuild=True)
    conn.execute("ANALYZE")
    conn.commit()
    ns = conn.execute("SELECT COUNT(*) FROM repo_stats").fetchone()[0]
    nr = conn.execute("SELECT COUNT(*) FROM repos WHERE readme IS NOT NULL").fetchone()[0]
    conn.close()
    mb = out.stat().st_size / 1e6
    print(f"{out}: {n:,} repos, {nr:,} READMEs, {ns:,} repo_stats rows "
          f"({ns / (n * args.days):.0%} of dense), {mb:,.0f} MB, {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
