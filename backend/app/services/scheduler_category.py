"""Dashboard grouping label for scheduled_text_posts rows."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.models.scheduled_text_post import ScheduledTextPost

DEFAULT_CATEGORY = "manual"


def infer_scheduler_category(name: str | None, category: str | None = None) -> str:
    """Explicit category wins (lowercased, max 32 chars); otherwise the default bucket."""
    cat = (category or "").strip().lower()[:32]
    return cat or DEFAULT_CATEGORY


def apply_scheduler_category(post: ScheduledTextPost, category: str | None = None) -> str:
    """Set scheduler_category from an explicit value, keeping any existing one."""
    value = infer_scheduler_category(post.name, category or getattr(post, "scheduler_category", None))
    post.scheduler_category = value
    return value
