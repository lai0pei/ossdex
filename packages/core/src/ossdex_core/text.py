"""Shared Unicode script detection for collector chunk indexing and server search."""

from __future__ import annotations

import re

# Scripts without word spaces (plus Hangul for agglutinative particle suffixes):
# CJK Unified Ideographs, Hiragana, Katakana, Hangul, Thai, Lao, Khmer, Myanmar.
UNSPACED_CLASS = (
    r"\u3040-\u30ff\u31f0-\u31ff"
    r"\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
    r"\U00020000-\U0002fa1f"
    r"\uac00-\ud7af\u1100-\u11ff\u3130-\u318f"
    r"\u0e00-\u0e7f\u0e80-\u0eff\u1780-\u17ff\u1000-\u109f"
)
UNSPACED_RE = re.compile(f"[{UNSPACED_CLASS}]")


def has_unspaced(text: str | None) -> bool:
    """Return True if `text` contains any unspaced-script character (CJK, Kana, Hangul, Thai, ...)."""
    return bool(text and UNSPACED_RE.search(text))
