"""Golden-query check for search ranking: recall@10 and MRR against a real database.

    uv run python scripts/golden_search.py [path/to/ossdex.db]

Edit GOLDEN to add queries: each maps to the repos (owner/name, lowercase) we expect near the top.
Run before and after a ranking change and compare the two numbers."""

from __future__ import annotations

import sys
import time
from pathlib import Path

from ossdex_server.db import open_db
from ossdex_server.search import search

GOLDEN: dict[str, list[str]] = {
    # exact names
    "react": ["react/react"],
    "ollama": ["ollama/ollama"],
    "kubernetes": ["kubernetes/kubernetes"],
    "vue": ["vuejs/vue", "vuejs/core"],
    "django": ["django/django"],
    "langchain": ["langchain-ai/langchain"],
    "pytorch": ["pytorch/pytorch"],
    "tensorflow": ["tensorflow/tensorflow"],
    "deno": ["denoland/deno"],
    "bun": ["oven-sh/bun"],
    "hugo": ["gohugoio/hugo"],
    "fastapi": ["fastapi/fastapi"],
    "flask": ["pallets/flask"],
    "n8n": ["n8n-io/n8n"],
    "dify": ["langgenius/dify"],
    "llama.cpp": ["ggml-org/llama.cpp"],
    "neovim": ["neovim/neovim"],
    "grafana": ["grafana/grafana"],
    # concepts
    "rust web framework": ["tokio-rs/axum", "actix/actix-web"],
    "vector database": ["milvus-io/milvus", "qdrant/qdrant"],
    "static site generator": ["gohugoio/hugo", "jekyll/jekyll"],
    "terminal emulator": ["alacritty/alacritty", "wezterm/wezterm", "kovidgoyal/kitty"],
    "python orm": ["sqlalchemy/sqlalchemy"],
    "python http client": ["psf/requests", "encode/httpx"],
    "javascript http client": ["axios/axios"],
    "headless browser automation": ["puppeteer/puppeteer", "microsoft/playwright"],
    "web scraping framework": ["scrapy/scrapy"],
    "search engine": ["meilisearch/meilisearch", "elastic/elasticsearch"],
    "llm inference engine": ["vllm-project/vllm", "ggml-org/llama.cpp"],
    "rag engine": ["infiniflow/ragflow", "langgenius/dify"],
    "workflow automation": ["n8n-io/n8n"],
    "infrastructure as code": ["hashicorp/terraform", "opentofu/opentofu"],
    "postgres gui": ["dbeaver/dbeaver", "beekeeper-studio/beekeeper-studio"],
    "whiteboard": ["excalidraw/excalidraw"],
    # aliases
    "k8s": ["kubernetes/kubernetes"],
    "js testing": ["jestjs/jest", "vitest-dev/vitest"],
    "postgres": ["postgres/postgres"],
    # CJK
    "向量数据库": ["milvus-io/milvus", "qdrant/qdrant"],
    "大模型": ["huggingface/transformers", "ggml-org/llama.cpp"],
    "爬虫": ["scrapy/scrapy"],
}


def main(path: str) -> None:
    db = open_db(Path(path))
    rr, found, total = 0.0, 0, 0
    for q, want in GOLDEN.items():
        t = time.perf_counter()
        got = [h["full_name"].lower() for h in search(db, q, limit=10)]
        ms = (time.perf_counter() - t) * 1000
        ranks = [got.index(w) + 1 for w in want if w in got]
        rr += 1 / min(ranks) if ranks else 0
        found += len(ranks)
        total += len(want)
        print(f"{ms:6.0f} ms  best rank {min(ranks) if ranks else '-':>2}  {q}")
    print(f"recall@10 {found / total:.2f}   MRR {rr / len(GOLDEN):.2f}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "data/ossdex.db")
