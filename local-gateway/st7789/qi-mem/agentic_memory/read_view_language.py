"""创新点 3：从融合成员的历史用户轮次确定 Read View 语言。"""

from __future__ import annotations

import re
from typing import Any, Mapping

from .atomic_ingestion import source_turn_text_for


_TURN = re.compile(r"\[turn=(\d+) role=(user|assistant|system|tool)\]")


def dominant_read_view_language(text: str) -> str:
    """创新点 3：保守地区分英文、中文与混合/未知，不把专名当成整句语言。"""

    latin = sum(char.isascii() and char.isalpha() for char in text)
    han = sum("\u3400" <= char <= "\u9fff" for char in text)
    other = sum(char.isalpha() and not char.isascii() and not ("\u3400" <= char <= "\u9fff")
                for char in text)
    english_markers = {"the", "a", "an", "user", "i", "my", "was", "were", "is", "are",
                       "with", "and", "from", "had", "has", "have", "this", "that",
                       "their", "they", "in", "on", "for", "to", "of", "about"}
    marker_count = sum(token.lower() in english_markers for token in re.findall(r"[A-Za-z]+", text))
    if other >= 4:
        return "mixed_or_unknown"
    if latin >= 16 and han >= 6 and marker_count >= 2 and latin < han * 4:
        return "mixed_or_unknown"
    if latin >= 16 and latin >= han * 4 and marker_count >= 2:
        return "english"
    if han >= 6 and han * 2 >= latin:
        return "chinese"
    return "mixed_or_unknown"


def _user_context(note: Any, episodes: Mapping[str, Mapping[str, Any]]) -> str | None:
    """创新点 1：助手事实只借用同一 Episode 中先前用户轮次的语言。"""

    episode = episodes.get(str(getattr(note, "source_episode_id", "") or ""))
    index = getattr(note, "source_turn_index", None)
    role = getattr(note, "source_turn_role", "unknown")
    if not episode or type(index) is not int or index < 0:
        return None
    source = episode.get("content")
    if not isinstance(source, str):
        return None
    if role == "user":
        return source_turn_text_for(source, index, "user")
    if role != "assistant":
        return None
    prior_users = [int(match.group(1)) for match in _TURN.finditer(source)
                   if match.group(2) == "user" and int(match.group(1)) < index]
    return source_turn_text_for(source, max(prior_users), "user") if prior_users else None


def fusion_target_language(
    notes: list[Any], memories: Mapping[str, Any], episodes: Mapping[str, Mapping[str, Any]],
) -> tuple[str, dict[str, Any]]:
    """创新点 3：全部来源用户轮次同语且可核验时才给融合设定目标语言。"""

    current = {str(note.id): note for note in notes}
    sources: dict[tuple[str, int | None, str], str] = {}
    missing = 0
    for note in notes:
        for member_id in getattr(note, "fused_member_ids", None) or [note.id]:
            member = current.get(str(member_id)) or memories.get(str(member_id))
            if member is None:
                missing += 1
                continue
            key = (str(getattr(member, "source_episode_id", "") or ""),
                   getattr(member, "source_turn_index", None),
                   str(getattr(member, "source_turn_role", "unknown")))
            if key in sources:
                continue
            source = _user_context(member, episodes)
            if not source:
                missing += 1
                continue
            sources[key] = dominant_read_view_language(source)
    languages = set(sources.values())
    target = next(iter(languages)) if not missing and len(languages) == 1 else "mixed_or_unknown"
    if target not in {"english", "chinese"}:
        target = "mixed_or_unknown"
    return target, {"source_turn_count": len(sources), "missing_source_count": missing,
                    "source_languages": sorted(languages)}


def fusion_language_status(text: str, target: str) -> str:
    """创新点 3：只将明确的中英语言相反判为不匹配。"""

    if target not in {"english", "chinese"}:
        return "target_unknown"
    actual = dominant_read_view_language(text)
    return "matched" if actual == target else "unverifiable" if actual == "mixed_or_unknown" else "mismatch"
