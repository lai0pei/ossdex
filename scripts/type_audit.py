"""Read-only audit of `classify_repo_type` over 3,000 random repos (seed 7) and real examples.

Usage:
    uv run python scripts/type_audit.py
"""

from __future__ import annotations

import json
import random
import sqlite3
import time
from collections import Counter

from ossdex_core.config import load_settings
from ossdex_server import repo_query as rq
from ossdex_server.db import VISIBLE, ReadDb
from ossdex_server.repo_types import REPO_TYPE_LABELS, classify_repo_type

GOLDEN_EXAMPLES: list[tuple[str, str]] = [
    ("veloren/veloren", "game"),
    ("signalapp/Signal-iOS", "end_user_app"),
    ("TencentARC/BrushNet", "research"),
    ("igrigorik/videospeed", "browser_extension"),
    ("metmuseum/openaccess", "dataset"),
    ("olekukonko/tablewriter", "library"),
    ("golang-design/under-the-hood", "learning"),
    ("kirevdokimov/Unity-UI-Rounded-Corners", "library"),
    ("fengdu78/deeplearning_ai_books", "learning"),
    ("pytube/pytube", "library"),
    ("CombineCommunity/rxswift-to-combine-cheatsheet", "knowledge"),
]


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, round((pct / 100.0) * (len(sorted_vals) - 1)))
    return sorted_vals[idx]


def main() -> None:
    db_path = load_settings().db_path
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    all_ids = [r[0] for r in conn.execute(f"SELECT ghr_id FROM repos WHERE {VISIBLE} ORDER BY ghr_id")]
    rng = random.Random(7)
    sample_ids = rng.sample(all_ids, min(3000, len(all_ids)))

    papers_map: dict[int, int] = {}
    for i in range(0, len(sample_ids), 500):
        part = sample_ids[i:i + 500]
        marks = ",".join("?" * len(part))
        for r in conn.execute(
            f"SELECT ghr_id, COUNT(*) AS n FROM repo_papers WHERE ghr_id IN ({marks}) GROUP BY ghr_id",
            part,
        ):
            papers_map[r["ghr_id"]] = r["n"]

    counts: Counter[str] = Counter()
    lib_evidence_counts: Counter[str] = Counter()
    lib_zero_evidence: list[str] = []
    general_samples: list[tuple[str, str, str]] = []
    latencies_ms: list[float] = []

    for i in range(0, len(sample_ids), 500):
        part = sample_ids[i:i + 500]
        marks = ",".join("?" * len(part))
        rows = conn.execute(
            f"SELECT ghr_id, full_name, description, topics, language, readme "
            f"FROM repos WHERE ghr_id IN ({marks})",
            part,
        ).fetchall()
        for r in rows:
            repo = {
                "full_name": r["full_name"],
                "description": r["description"],
                "topics": json.loads(r["topics"] or "[]"),
                "language": r["language"],
                "readme": r["readme"],
                "papers_count": papers_map.get(r["ghr_id"], 0),
            }
            t0 = time.perf_counter()
            res = classify_repo_type(repo)
            latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            tid = res["id"]
            counts[tid] += 1
            if tid == "library":
                if res["evidence"]:
                    lib_evidence_counts[res["evidence"][0]] += 1
                else:
                    lib_zero_evidence.append(r["full_name"])
            elif tid == "general" and len(general_samples) < 25:
                general_samples.append((r["full_name"], r["language"] or "-", (r["description"] or "")[:70]))

    total = len(sample_ids)
    latencies_ms.sort()
    print(f"=== Repo Type Audit ({total} random repos, seed=7) ===")
    print(
        f"Latency: p50={_percentile(latencies_ms, 50):.3f}ms  "
        f"p95={_percentile(latencies_ms, 95):.3f}ms  "
        f"max={latencies_ms[-1]:.3f}ms"
    )
    print("\nDistribution:")
    for tid, n in counts.most_common():
        print(f"  {tid:18s} ({REPO_TYPE_LABELS[tid]:24s}): {n:4d} ({n / total * 100:5.1f}%)")

    print(f"\nLibrary without positive evidence: {len(lib_zero_evidence)}")
    print("Top library evidence rules:")
    for ev, n in lib_evidence_counts.most_common(12):
        print(f"  {n:4d}  {ev}")

    print("\nSample 'general' fallbacks (up to 25):")
    for fn, lang, desc in general_samples:
        print(f"  {fn:36s} [{lang:10s}] {desc}")

    # Check the golden examples against the type the API reports
    rdb = ReadDb(db_path)
    try:
        print("\n=== Golden Examples ===")
        hits = 0
        for full_name, expected in GOLDEN_EXAMPLES:
            detail = rq.repo_detail(rdb, full_name)
            if detail is None:
                print(f"  [SKIP] {full_name}: not in the database")
                continue
            art = rq.public_detail(detail)["repo_type"]
            got = art["id"]
            ok = got == expected
            hits += int(ok)
            mark = "OK  " if ok else "MISS"
            print(
                f"  [{mark}] {full_name:44s} expected={expected:17s} got={got:17s} "
                f"(ev={art['evidence'][:2]})"
            )
        print(f"\nGolden accuracy: {hits}/{len(GOLDEN_EXAMPLES)} ({hits / len(GOLDEN_EXAMPLES) * 100:.1f}%)")
    finally:
        rdb.close()
        conn.close()


if __name__ == "__main__":
    main()
