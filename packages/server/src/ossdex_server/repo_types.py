"""Rule-based repository type classifier for prompt tailoring and artifact classification.

Stateless and database-free so both `brief_tools` and `repo_query.public_detail` can use it
without circular imports. Pre-compiled regexes and bounded README slices keep per-repo runtime
under ~1 ms even on huge awesome-list READMEs.

Evidence strings are static rule labels and public GitHub topic slugs only — raw README body or
heading text is never echoed.
"""

from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

RepoTypeId = Literal[
    "learning",
    "knowledge",
    "library",
    "app_service",
    "end_user_app",
    "ai_dev_tool",
    "research",
    "dataset",
    "game",
    "browser_extension",
    "general",
]

REPO_TYPE_LABELS: dict[RepoTypeId, str] = {
    "research": "Research code",
    "dataset": "Dataset",
    "game": "Game",
    "browser_extension": "Browser extension",
    "learning": "Learning",
    "knowledge": "Knowledge & lists",
    "ai_dev_tool": "AI agents & dev tools",
    "end_user_app": "End-user app",
    "app_service": "Self-hosted app / service",
    "library": "Library / framework",
    "general": "General",
}

# Tie-break order when two types achieve the exact same score.
TYPE_PRIORITY: tuple[RepoTypeId, ...] = (
    "research",
    "dataset",
    "game",
    "browser_extension",
    "learning",
    "knowledge",
    "ai_dev_tool",
    "end_user_app",
    "app_service",
    "library",
)

MIN_SCORE = 3.0
MAX_README_BODY_CHARS = 8000
MAX_README_HEADINGS_CHARS = 12000
MAX_EVIDENCE = 5
MAX_EVIDENCE_CHARS = 80

_HEADING_RE = re.compile(r"^\s{0,3}#{1,3}\s+(.+?)\s*$", re.MULTILINE)


def _norm_lower(text: str) -> str:
    if text.isascii():
        return text.lower()
    return unicodedata.normalize("NFKC", text).lower()


@dataclass(frozen=True)
class _Rule:
    weight: float
    label: str
    pattern: re.Pattern[str]


def _rx(expr: str) -> re.Pattern[str]:
    return re.compile(expr, re.IGNORECASE)


def _cjk_rx(terms: tuple[str, ...]) -> re.Pattern[str]:
    """Match CJK/Japanese/Korean terms as plain substrings (no \\b word boundaries)."""
    return re.compile("|".join(re.escape(t) for t in terms))


def _topics_set(raw: Any) -> set[str]:
    if not raw:
        return set()
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return set()
    if not isinstance(raw, (list, tuple, set)):
        return set()
    return {str(t).strip().lower() for t in raw if isinstance(t, str) and t.strip()}


def _clip_evidence(label: str) -> str:
    return label[:MAX_EVIDENCE_CHARS]


# ---------------------------------------------------------------------------
# Topic & keyword signal tables
# ---------------------------------------------------------------------------

_RESEARCH_STRONG_TOPICS = frozenset({
    "cvpr", "eccv", "iccv", "neurips", "nips", "iclr", "icml", "acl", "emnlp",
    "aaai", "siggraph", "wacv", "ijcai", "arxiv", "paper-implementation",
})
_RESEARCH_SUPPORT_TOPICS = frozenset({
    "diffusion", "diffusion-models", "computer-vision", "deep-learning",
    "generative-model", "generative-models", "speech-synthesis", "image-inpainting",
})
_RESEARCH_CONF_RX = _rx(
    r"\b(?:cvpr|eccv|iccv|neurips|nips|iclr|icml|acl|emnlp|aaai|siggraph|wacv|ijcai|naacl|coling)"
    r"[\s'/-]*(?:20\d{2}|\d{2})\b"
)
_RESEARCH_IMPL_RX = _rx(
    r"\b(?:official (?:pytorch |jax |tensorflow |keras |)?(?:code |)?implementation|"
    r"(?:a )?(?:pytorch|torch|tensorflow|jax|keras) implementation of|"
    r"implementation of (?:the )?(?:paper|our paper)|project page)\b"
)
_RESEARCH_ARXIV_DESC_RX = _rx(r"arxiv\.org/(?:abs|pdf)/")
_RESEARCH_BIBTEX_RX = _rx(r"@(?:inproceedings|article|misc)\s*\{")
_RESEARCH_HEADING_RX = _rx(r"\b(?:citation|bibtex|cite us|paper)\b")
_RESEARCH_NEG_RX = _rx(r"\b(?:awesome list|curated list|reading list|survey of|paper list|tutorial|course)\b")

_DATASET_STRONG_TOPICS = frozenset({
    "dataset", "datasets", "open-data", "opendata", "corpus", "benchmark",
    "benchmarks", "evaluation-benchmark",
})
_DATASET_DESC_RX = _rx(r"\b(?:dataset|datasets|corpus|corpora|benchmark suite|training data|open data)\b")
_DATASET_OPEN_ACCESS_RX = _rx(r"\bopen access\b")
_DATASET_FORMAT_RX = _rx(r"\b(?:csv|parquet|jsonl|cc0|public domain|collection data)\b")
_DATASET_HF_RX = _rx(r"huggingface\.co/datasets/|kaggle\.com/datasets/")
_DATASET_CJK_RX = _cjk_rx(("数据集", "语料库", "基准测试", "データセット", "데이터셋"))

_GAME_STRONG_TOPICS = frozenset({
    "game", "games", "gamedev", "game-dev", "game-engine", "rpg", "voxel",
    "godot", "emulator", "emulators", "mod", "minecraft", "roguelike",
    "pygame", "bevy", "sdl2", "2d-game", "3d-game", "chess-engine",
})
_GAME_DESC_RX = _rx(
    r"\b(?:open[- ]source (?:3d |2d )?(?:video )?game|game engine|role[- ]playing game|"
    r"action rpg|voxel (?:rpg|game)|video game|multiplayer game|strategy game|"
    r"platformer game|puzzle game|emulator for|minecraft mod)\b"
)
_GAME_SHORT_DESC_RX = _rx(r"\b(?:rpg|roguelike|emulator|arcade game|chess engine)\b")
_GAME_LIB_NEG_RX = _rx(
    r"\b(?:ui|shader|shaders|component|components|library|sdk|plugin|package|wrapper|bindings)\b"
)
_GAME_LIB_NEG_TOPICS = frozenset({"ui", "shader", "shaders", "hlsl", "cg", "shaderlab", "library", "sdk", "plugin"})
_GAME_CJK_RX = _cjk_rx(("游戏", "模拟器", "ゲーム", "게임"))

_EXT_STRONG_TOPICS = frozenset({
    "chrome-extension", "firefox-addon", "firefox-extension", "browser-extension",
    "userscript", "tampermonkey", "violentmonkey", "webextension", "safari-extension",
})
_EXT_DESC_RX = _rx(
    r"\b(?:chrome extension|firefox (?:add-?on|extension)|browser extension|"
    r"safari extension|for google chrome|for firefox|user ?script|tampermonkey script)\b"
)
_EXT_STORE_RX = _rx(
    r"(?:chrome\.google\.com/webstore|chromewebstore\.google\.com|addons\.mozilla\.org|greasyfork\.org)"
)
_EXT_CJK_RX = _cjk_rx(("浏览器插件", "浏览器扩展", "油猴", "拡張機能", "확장 프로그램"))

_LEARNING_STRONG_TOPICS = frozenset({
    "course", "courses", "tutorial", "tutorials", "learn-to-code", "education",
    "educational", "roadmap", "interview", "interview-preparation", "interview-questions",
    "study-notes", "book", "ebook", "source-code-study", "learning-resources",
    "design-patterns", "design-pattern", "examples", "samples", "cookbook",
    "jupyter-notebook", "notebooks", "algorithms", "data-structures",
})
_LEARNING_NAME_RX = _rx(
    r"(?:^|[-_])(?:tutorial|course|roadmap|interview|study|notes|learn|handbook|textbook|under-the-hood|from-scratch|examples|samples)(?:$|[-_])|_books$"
)
_LEARNING_DESC_RX = _rx(
    r"\b(?:course|tutorial|study notes|learning (?:path|resources|hub)|roadmap|"
    r"from scratch|under the hood|interview (?:questions|prep|preparation)|"
    r"step[- ]by[- ]step guide|free (?:programming )?(?:e-?book|books)|textbook|workbook|"
    r"sample code|(?:code|configuration) (?:examples|samples)|examples? for|design patterns|"
    r"collection of documentation|exploration of|notebooks? for)\b"
)
_LEARNING_HEADING_RX = _rx(r"\b(?:curriculum|syllabus|chapters?|lessons?|table of contents|study guide)\b")
_LEARNING_CJK_RX = _cjk_rx((
    "教程", "笔记", "学习", "实战", "面试", "路线", "课程", "电子书", "书籍", "开源书", "教科书", "入门", "源码解析",
    "チュートリアル", "入門", "学習",
    "튜토리얼", "강의", "학습", "면접", "로드맵",
))

_KNOWLEDGE_STRONG_TOPICS = frozenset({
    "awesome", "awesome-list", "awesome-lists", "cheatsheet", "cheat-sheet",
    "curated-list", "resources", "collection",
})
_KNOWLEDGE_NAME_RX = _rx(
    r"(?:^awesome[-_]|[-_]awesome$|^awesome$|(?:^|[-_])(?:cheatsheet|cheat-sheet)(?:$|[-_]))"
)
_KNOWLEDGE_DESC_RX = _rx(
    r"\b(?:curated list of|awesome list|cheat ?sheet|list of (?:useful|best|top|awesome|free)|"
    r"collection of (?:resources|links|papers|tools)|reading list|resource list)\b"
)
_KNOWLEDGE_CJK_RX = _cjk_rx((
    "合集", "资料", "清单", "速查", "导航", "汇总", "精选",
    "まとめ", "チートシート",
    "정리",
))

_AI_DEV_STRONG_TOPICS = frozenset({
    "claude-code", "mcp-server", "coding-agent", "coding-assistant", "cursor",
    "codex", "copilot", "neovim", "neovim-plugin", "vscode-extension",
    "cli", "cli-tool", "command-line", "command-line-tool", "terminal", "terminal-app",
    "zsh", "tmux", "vim-plugin", "linter", "static-analysis", "pre-commit-hook",
    "decompiler", "disassembler", "compiler", "static-site-generator", "provisioning",
})
_AI_DEV_SUPPORT_TOPICS = frozenset({"mcp", "ai-agent", "ai-agents", "agent", "agents", "llm", "developer-tools", "devtools"})
_AI_DEV_NAME_RX = _rx(r"(?:^mcp[-_]|[-_]mcp$|[-_](?:cli|plugin|extension|adapter|agent|lint)(?:$|[-_]))")
_AI_DEV_DESC_RX = _rx(
    r"\b(?:mcp server|model context protocol server|coding agent|ai coding assistant|"
    r"command[- ]line|cli tool|cli utility|curses[- ]based|terminal (?:ui|utility|tool|client)|"
    r"(?:static (?:source )?code )?analysis tool|linter|code formatter|formatter for|static site generator|"
    r"provisioning tool|disassembler|decompiler|distributed compiler|protocol buffer compiler|"
    r"(?:package|version|environment|dotfile) manager|launcher for|"
    r"plugin for (?:neovim|vim|vscode|cursor|obsidian|raycast)|extension for (?:vscode|raycast))\b"
)
_AI_DEV_README_RX = _rx(
    r"\b(?:is a (?:command[- ]line|cli|terminal|linter|compiler|code analysis|static analysis|provisioning) "
    r"(?:tool|utility|program|linter|compiler|client)|command[- ]line (?:tool|utility|interface))\b"
)
_AI_DEV_INSTALL_RX = _rx(
    r"(?:npm\s+(?:i|install)\s+(?:-g|--global)\b|pipx\s+install\b|"
    r"cargo\s+install\b|brew\s+install\s+(?!--cask\b)[a-z0-9_@/-]+|"
    r"\bapt(?:-get)?\s+install\b)"
)
_AI_DEV_LIB_NEG_RX = _rx(r"\b(?:python library|js library|sdk for|framework for building agents)\b")

_END_USER_STRONG_TOPICS = frozenset({
    "android", "ios", "macos", "windows", "linux-desktop", "desktop", "desktop-app",
    "electron", "electron-app", "tauri", "gui", "swiftui", "tray", "menubar",
})
_END_USER_DESC_RX = _rx(
    r"\b(?:desktop (?:app|application|client)|mobile app|android app|ios app|"
    r"macos app|menubar app|(?:messenger|client|player|reader|editor|viewer|launcher|manager) "
    r"for (?:ios|android|macos|windows|linux|desktop)|for (?:ios|android|macos|windows))\b"
)
_END_USER_STORE_RX = _rx(
    r"(?:apps\.apple\.com/|play\.google\.com/store/apps|f-droid\.org/|flathub\.org/|"
    r"brew\s+install\s+--cask\b|winget\s+install\b|"
    r"\.(?:dmg|exe|msi|apk|appimage)\b)"
)
_END_USER_HEADING_RX = _rx(r"\b(?:download|app store|google play|desktop app)\b")
_END_USER_LIB_NEG_RX = _rx(r"\b(?:library|sdk|framework|ui kit|ui-kit|component|pod '|spm|package)\b")

_APP_SERVICE_STRONG_TOPICS = frozenset({
    "self-hosted", "selfhosted", "self-hostable", "web-app", "webapp", "dashboard", "admin-dashboard",
    "template", "starter", "starter-template", "boilerplate", "saas",
    "cms", "blog", "wiki", "forum", "service", "ecommerce", "web-application",
})
_APP_SERVICE_NAME_RX = _rx(r"(?:[-_](?:starter|template|boilerplate)$)")
_APP_SERVICE_DESC_RX = _rx(
    r"\b(?:self[- ]host(?:ed|able)|(?:open[- ]source|free) alternative to|web[- ]based|"
    r"web (?:interface|ui|app|application|platform|service|server)|open[- ]source back[- ]?end|"
    r"(?:blogging|survey|publishing|monitoring|analytics|e-?commerce|ticketing) platform|"
    r"blog software|content management|cms|(?:ticket shop|web|chat|collaboration) application|"
    r"dashboard|repository viewer|workflow automation|"
    r"admin dashboard|starter kit|boilerplate|project template)\b"
)
_APP_SERVICE_README_RX = _rx(
    r"\b(?:is an? (?:open[- ]source )?(?:web[- ]based|self[- ]hosted|web (?:app|application)|"
    r"(?:blogging|cms|survey|monitoring) (?:platform|software|system))|"
    r"self[- ]hosted deployment)\b"
)
_APP_SERVICE_DEPLOY_RX = _rx(
    r"(?:docker[\s-]+compose|docker\s+run\b|docker\s+pull\b|helm\s+install\b|"
    r"localhost:(?:3000|8000|8080|8501|7860)\b)"
)
_APP_SERVICE_TEMPLATE_HINT_RX = _rx(r"\b(?:template|starter|boilerplate|skeleton)\b")

_LIBRARY_STRONG_TOPICS = frozenset({
    "library", "sdk", "framework", "web-framework", "package", "crate", "pypi",
    "npm-package", "bindings", "orm", "middleware", "component-library",
    "component", "components", "jquery-plugin", "php-extension",
    "ui", "shader", "shaders", "shaderlab",
})
_LIBRARY_NAME_RX = _rx(r"(?:[-_](?:sdk|lib|js|py|rs|go|core)$|^lib[a-z0-9]+|\.jl$)")
_LIBRARY_DESC_RX = _rx(
    r"\b(?:library|sdk|framework|micro[- ]?framework|toolkit|client library|"
    r"official sdk|api client|graphql client|bindings? for|components? and shaders|schema validation|"
    r"(?:jquery|react|vue|angular|svelte|rails|django|flask|fastapi|wordpress|webpack|vite|babel|postcss) (?:plugin|component|extension|addon|hook|library)|"
    r"php extension|ui component|ui library|rich text editor for web|cross[- ]platform (?:c\+\+ )?(?:gui|application framework)|"
    r"(?:package|library|module|plugin|utility|client) (?:to|for) (?:call|convert|parse|format|render|validate|implementing|building|react|vue|angular|svelte|node\.?js|python|rust|go|golang|typescript|javascript|c\+\+|java|swift|ruby|php)|"
    r"(?:python|rust|go|golang|typescript|javascript|c\+\+|java|swift|ruby|php|julia|scala) "
    r"(?:package|module|library|crate|gem|wrapper|parser|driver|extension|plugin))\b"
)
_LIBRARY_README_RX = _rx(
    r"\b(?:is a (?:[a-z0-9._+-]+ ){0,3}(?:library|framework|sdk|schema builder|validation library|parser|orm|package|toolkit)|"
    r"choose a different library|npm version)\b"
)
_LIBRARY_IMPORT_RX = _rx(r"(?:^|\n)\s*(?:import\s+[a-zA-Z0-9_*{}]|from\s+[a-zA-Z0-9_.']+\s+import\s+|require\s*\(['\"][^'\"]+['\"]\)|use\s+[a-z0-9_]+::)")
_LIBRARY_HEADING_RX = _rx(r"\b(?:api reference|public api|usage example|quick start|installation|usage)\b")
# Library-focused package installs and registry badges ONLY
# (excludes `docker pull`, `brew install`, `pipx`, `npm i -g`, `cargo install`)
_LIBRARY_INSTALL_RULES: tuple[_Rule, ...] = (
    _Rule(3.0, "README has npm/yarn/pnpm install", _rx(r"\b(?:npm\s+(?:i|install)\s+(?!-g\b|--global\b)[@a-z0-9_.-]+|(?:yarn|pnpm|bun)\s+add\s+[@a-z0-9_.-]+)")),
    _Rule(3.0, "README has pip/uv/poetry install", _rx(r"\b(?:pip3?\s+install\s+(?:-U\s+)?[a-z0-9_.-]+|(?:uv|poetry)\s+add\s+[a-z0-9_.-]+)")),
    _Rule(3.0, "README has cargo add / Cargo.toml dependency", _rx(r"(?:\bcargo\s+add\s+[a-z0-9_.-]+|\[dependencies\]\s*\n\s*[a-z0-9_-]+\s*=)")),
    _Rule(3.0, "README has go get", _rx(r"\bgo\s+get\s+[a-z0-9_.-]+/[a-z0-9_.-]+")),
    _Rule(3.0, "README has composer require", _rx(r"\bcomposer\s+require\s+[a-z0-9_.-]+/[a-z0-9_.-]+")),
    _Rule(3.0, "README has Maven/Gradle dependency", _rx(r"(?:<dependency>|implementation\s+['\"][a-z0-9_.-]+:|maven-central|index\.scala-lang\.org/)")),
    _Rule(3.0, "README has SwiftPM/CocoaPods dependency", _rx(r"(?:\.package\s*\(\s*url:|^\s*pod\s+['\"][a-z0-9_.-]+['\"])")),
    _Rule(3.0, "README has NuGet/dotnet package", _rx(r"\bdotnet\s+add\s+package\s+[a-z0-9_.-]+")),
    _Rule(3.0, "README has Ruby gem dependency", _rx(r"(?:\bbundle\s+add\s+[a-z0-9_-]+|^\s*gem\s+['\"][a-z0-9_-]+['\"])")),
    _Rule(3.0, "README has Dart/Flutter pub add", _rx(r"\b(?:flutter|dart)\s+pub\s+add\s+[a-z0-9_]+")),
    _Rule(3.0, "README has Julia Pkg.add", _rx(r"\bPkg\.add\s*\(")),
    _Rule(3.0, "README has C/C++ package install", _rx(r"\b(?:vcpkg\s+install|conan\s+install|header[- ]only)\b")),
    _Rule(3.0, "README links to package registry/CDN", _rx(r"(?:img\.shields\.io/(?:npm|pypi|crates|gem|packagist|nuget|hexpm|pub)/|(?:npmjs\.(?:com|org)/package|pypi\.(?:org|python\.org)/project|crates\.io/crates|rubygems\.org/gems|packagist\.org/packages|pkg\.go\.dev|pub\.dev/packages|nuget\.org/packages|cdn\.jsdelivr\.net|unpkg\.com)/)")),
)


def _add(
    scores: dict[RepoTypeId, float],
    evidences: dict[RepoTypeId, list[tuple[float, str]]],
    type_id: RepoTypeId,
    weight: float,
    label: str,
) -> None:
    scores[type_id] += weight
    if weight > 0:
        evidences[type_id].append((weight, _clip_evidence(label)))


def classify_repo_type(repo: Mapping[str, Any]) -> dict[str, Any]:
    """Classify a repository dict/row into `{id, label, confidence, evidence}`.

    Expected optional keys: `full_name`, `description`, `topics`, `language`, `readme`,
    `papers`, `papers_count`. Safe to call on partial dicts (missing keys lower confidence).
    """
    full_name = str(repo.get("full_name") or "")
    repo_part = full_name.split("/", 1)[-1].lower()
    topics = _topics_set(repo.get("topics"))
    desc = _norm_lower(str(repo.get("description") or ""))
    readme_raw = str(repo.get("readme") or "")
    readme_body = _norm_lower(readme_raw[:MAX_README_BODY_CHARS])
    headings_text = _norm_lower(
        "\n".join(m.group(1) for m in _HEADING_RE.finditer(readme_raw[:MAX_README_HEADINGS_CHARS]))
    )
    lang = str(repo.get("language") or "").lower()
    papers = repo.get("papers") or []
    papers_count = repo.get("papers_count")
    if papers_count is None:
        papers_count = len(papers) if isinstance(papers, list) else 0

    scores: dict[RepoTypeId, float] = {t: 0.0 for t in TYPE_PRIORITY}
    evidences: dict[RepoTypeId, list[tuple[float, str]]] = {t: [] for t in TYPE_PRIORITY}

    # Pre-check cross-cutting flags needed for disambiguation
    has_lib_install = False
    for rule in _LIBRARY_INSTALL_RULES:
        if rule.pattern.search(readme_body):
            has_lib_install = True
            _add(scores, evidences, "library", rule.weight, rule.label)
            break

    # --- 1. research ---
    for t in sorted(topics & _RESEARCH_STRONG_TOPICS):
        _add(scores, evidences, "research", 3.0, f"topic: {t}")
        break
    if not (topics & _RESEARCH_STRONG_TOPICS) and (topics & _RESEARCH_SUPPORT_TOPICS):
        t = next(iter(sorted(topics & _RESEARCH_SUPPORT_TOPICS)))
        _add(scores, evidences, "research", 1.2, f"topic: {t}")
    if _RESEARCH_CONF_RX.search(desc) or _RESEARCH_CONF_RX.search(readme_body[:1500]):
        _add(scores, evidences, "research", 3.0, "conference paper tag")
    if _RESEARCH_IMPL_RX.search(desc) or _RESEARCH_IMPL_RX.search(readme_body[:2000]) or _RESEARCH_ARXIV_DESC_RX.search(desc):
        _add(scores, evidences, "research", 3.0, "paper implementation")
    if _RESEARCH_BIBTEX_RX.search(readme_body) or _RESEARCH_HEADING_RX.search(headings_text):
        _add(scores, evidences, "research", 2.0, "README has citation / BibTeX section")
    if 1 <= papers_count <= 3:
        _add(scores, evidences, "research", 1.5, "linked arXiv paper")
    elif papers_count >= 5:
        scores["research"] -= 2.5  # survey / paper collection
    if _RESEARCH_NEG_RX.search(desc) or _LEARNING_CJK_RX.search(desc):
        scores["research"] -= 2.5

    # --- 2. dataset ---
    for t in sorted(topics & _DATASET_STRONG_TOPICS):
        _add(scores, evidences, "dataset", 3.5, f"topic: {t}")
        break
    if _DATASET_DESC_RX.search(desc) or _DATASET_CJK_RX.search(desc):
        _add(scores, evidences, "dataset", 3.0, "description mentions dataset/benchmark")
    elif _DATASET_OPEN_ACCESS_RX.search(desc) and (
        _DATASET_FORMAT_RX.search(desc) or _DATASET_FORMAT_RX.search(readme_body) or "openaccess" in repo_part
    ):
        _add(scores, evidences, "dataset", 3.2, "open-access data collection")
    if _DATASET_HF_RX.search(readme_body):
        _add(scores, evidences, "dataset", 3.0, "README links to hosted dataset")

    # --- 3. game ---
    for t in sorted(topics & _GAME_STRONG_TOPICS):
        _add(scores, evidences, "game", 3.0, f"topic: {t}")
        break
    if _GAME_DESC_RX.search(desc) or _GAME_CJK_RX.search(desc):
        _add(scores, evidences, "game", 3.0, "description identifies a game/engine")
    elif _GAME_SHORT_DESC_RX.search(desc):
        _add(scores, evidences, "game", 2.5, "description mentions RPG/emulator")
    if _GAME_LIB_NEG_RX.search(desc) or (topics & _GAME_LIB_NEG_TOPICS):
        scores["game"] -= 2.5

    # --- 4. browser_extension ---
    for t in sorted(topics & _EXT_STRONG_TOPICS):
        _add(scores, evidences, "browser_extension", 3.5, f"topic: {t}")
        break
    if _EXT_DESC_RX.search(desc) or _EXT_CJK_RX.search(desc):
        _add(scores, evidences, "browser_extension", 3.2, "description identifies browser extension")
    if _EXT_STORE_RX.search(readme_body):
        _add(scores, evidences, "browser_extension", 3.2, "README links to browser extension store")

    # --- 5. learning ---
    for t in sorted(topics & _LEARNING_STRONG_TOPICS):
        _add(scores, evidences, "learning", 3.0, f"topic: {t}")
        break
    if _LEARNING_NAME_RX.search(repo_part):
        _add(scores, evidences, "learning", 2.5, "repo name indicates course/notes")
    if _LEARNING_DESC_RX.search(desc) or _LEARNING_CJK_RX.search(desc):
        _add(scores, evidences, "learning", 3.0, "description indicates course/tutorial/book")
    if _LEARNING_HEADING_RX.search(headings_text):
        _add(scores, evidences, "learning", 1.5, "README structured as chapters/curriculum")
    if has_lib_install and not (topics & _LEARNING_STRONG_TOPICS) and not _LEARNING_DESC_RX.search(desc):
        scores["learning"] -= 1.5

    # --- 6. knowledge ---
    for t in sorted(topics & _KNOWLEDGE_STRONG_TOPICS):
        _add(scores, evidences, "knowledge", 3.5, f"topic: {t}")
        break
    if _KNOWLEDGE_NAME_RX.search(repo_part):
        _add(scores, evidences, "knowledge", 3.2, "repo name indicates curated list/cheatsheet")
    if _KNOWLEDGE_DESC_RX.search(desc) or _KNOWLEDGE_CJK_RX.search(desc):
        _add(scores, evidences, "knowledge", 3.2, "description indicates curated list/cheatsheet")
    if papers_count >= 5 and ("awesome" in repo_part or _KNOWLEDGE_DESC_RX.search(desc)):
        _add(scores, evidences, "knowledge", 1.5, "curated paper collection")

    # --- 7. ai_dev_tool ---
    for t in sorted(topics & _AI_DEV_STRONG_TOPICS):
        _add(scores, evidences, "ai_dev_tool", 3.0, f"topic: {t}")
        break
    if not (topics & _AI_DEV_STRONG_TOPICS) and (topics & _AI_DEV_SUPPORT_TOPICS):
        t = next(iter(sorted(topics & _AI_DEV_SUPPORT_TOPICS)))
        _add(scores, evidences, "ai_dev_tool", 1.0, f"topic: {t}")
    if _AI_DEV_NAME_RX.search(repo_part):
        _add(scores, evidences, "ai_dev_tool", 2.5, "repo name indicates CLI/plugin/MCP")
    if _AI_DEV_DESC_RX.search(desc):
        _add(scores, evidences, "ai_dev_tool", 3.0, "description identifies CLI/agent/plugin")
    elif _AI_DEV_README_RX.search(readme_body[:1500]):
        _add(scores, evidences, "ai_dev_tool", 3.0, "README identifies CLI/dev tool")
    if _AI_DEV_INSTALL_RX.search(readme_body):
        _add(scores, evidences, "ai_dev_tool", 2.5, "README shows global/CLI install")
    if _AI_DEV_LIB_NEG_RX.search(desc):
        scores["ai_dev_tool"] -= 2.0

    # --- 8. end_user_app ---
    for t in sorted(topics & _END_USER_STRONG_TOPICS):
        _add(scores, evidences, "end_user_app", 3.0, f"topic: {t}")
        break
    if _END_USER_DESC_RX.search(desc):
        _add(scores, evidences, "end_user_app", 3.2, "description identifies desktop/mobile app")
    if _END_USER_STORE_RX.search(readme_body):
        _add(scores, evidences, "end_user_app", 3.2, "README links to app store / binary release")
    if _END_USER_HEADING_RX.search(headings_text) and not has_lib_install:
        _add(scores, evidences, "end_user_app", 1.2, "README has Download section")
    if lang in ("swift", "kotlin", "dart") and not has_lib_install and not _LIBRARY_DESC_RX.search(desc):
        _add(scores, evidences, "end_user_app", 1.0, f"language: {lang}")
    if has_lib_install or _END_USER_LIB_NEG_RX.search(desc):
        scores["end_user_app"] -= 2.5

    # --- 9. app_service ---
    for t in sorted(topics & _APP_SERVICE_STRONG_TOPICS):
        _add(scores, evidences, "app_service", 3.0, f"topic: {t}")
        break
    if _APP_SERVICE_NAME_RX.search(repo_part):
        _add(scores, evidences, "app_service", 2.5, "repo name indicates starter/template")
    if _APP_SERVICE_DESC_RX.search(desc):
        _add(scores, evidences, "app_service", 3.2, "description identifies self-hosted/web app")
    elif _APP_SERVICE_README_RX.search(readme_body[:1500]):
        _add(scores, evidences, "app_service", 3.0, "README identifies web app/platform")
    if _APP_SERVICE_DEPLOY_RX.search(readme_body):
        _add(scores, evidences, "app_service", 2.5, "README includes Docker/self-host commands")
    if _LIBRARY_DESC_RX.search(desc) and not (topics & _APP_SERVICE_STRONG_TOPICS) and not _APP_SERVICE_DESC_RX.search(desc):
        scores["app_service"] -= 2.0

    # --- 10. library ---
    for t in sorted(topics & _LIBRARY_STRONG_TOPICS):
        _add(scores, evidences, "library", 2.5, f"topic: {t}")
        break
    if _LIBRARY_NAME_RX.search(repo_part):
        _add(scores, evidences, "library", 1.5, "repo name indicates SDK/library")
    if _LIBRARY_DESC_RX.search(desc):
        _add(scores, evidences, "library", 3.0, "description identifies library/SDK/framework")
    elif _LIBRARY_README_RX.search(readme_body[:1500]):
        _add(scores, evidences, "library", 3.0, "README identifies library/package")
    if _LIBRARY_HEADING_RX.search(headings_text):
        _add(scores, evidences, "library", 1.5, "README has API/usage section")
    if not has_lib_install and _LIBRARY_IMPORT_RX.search(readme_body) and not (topics & (_LEARNING_STRONG_TOPICS | _APP_SERVICE_STRONG_TOPICS)):
        _add(scores, evidences, "library", 1.5, "README shows library import")
    if (
        lang == "go"
        and "golang" in desc
        and "app" not in desc
        and "cli" not in desc
        and "server" not in desc
        and not (topics & (_LEARNING_STRONG_TOPICS | _KNOWLEDGE_STRONG_TOPICS))
    ):
        _add(scores, evidences, "library", 1.5, "Go package description")
    if _APP_SERVICE_DESC_RX.search(desc) or _KNOWLEDGE_DESC_RX.search(desc):
        scores["library"] -= 2.0

    # Rank candidate types by (score desc, fixed priority order)
    ranked = sorted(
        TYPE_PRIORITY,
        key=lambda tid: (-scores[tid], TYPE_PRIORITY.index(tid)),
    )
    winner = ranked[0]
    top_score = scores[winner]
    second_score = max(0.0, scores[ranked[1]])

    if top_score < MIN_SCORE:
        return {
            "id": "general",
            "label": REPO_TYPE_LABELS["general"],
            "confidence": 0.3,
            "evidence": [],
        }

    confidence = min(0.98, round(0.55 + 0.06 * top_score + 0.04 * (top_score - second_score), 2))
    ev_sorted = sorted(evidences[winner], key=lambda item: -item[0])
    seen_ev: list[str] = []
    for _, lbl in ev_sorted:
        if lbl not in seen_ev:
            seen_ev.append(lbl)
            if len(seen_ev) >= MAX_EVIDENCE:
                break

    return {
        "id": winner,
        "label": REPO_TYPE_LABELS[winner],
        "confidence": confidence,
        "evidence": seen_ev,
    }


def is_template_repo(repo: Mapping[str, Any]) -> bool:
    """True when `repo` looks like a starter template/boilerplate rather than a runtime service."""
    full_name = str(repo.get("full_name") or "").lower()
    topics = _topics_set(repo.get("topics"))
    desc = unicodedata.normalize("NFKC", str(repo.get("description") or "")).lower()
    return bool(
        topics & {"template", "starter", "starter-template", "boilerplate", "skeleton"}
        or _APP_SERVICE_NAME_RX.search(full_name.split("/", 1)[-1])
        or _APP_SERVICE_TEMPLATE_HINT_RX.search(desc)
    )


__all__ = [
    "MIN_SCORE",
    "REPO_TYPE_LABELS",
    "TYPE_PRIORITY",
    "RepoTypeId",
    "classify_repo_type",
    "is_template_repo",
]
