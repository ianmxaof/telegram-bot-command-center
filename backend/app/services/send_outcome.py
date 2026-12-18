"""What a scheduled send produced: message ids, caption slot, media ids."""
from __future__ import annotations

from dataclasses import dataclass

from app.models.scheduled_text_post import ScheduledTextPost


@dataclass
class ScheduledSendOutcome:
    scheduled_post_id: int
    channel_id: int
    caption_slot_index: int
    caption_variation_count: int
    telegram_message_id: int | None
    telegram_message_ids: list[int]
    scheduler_name: str | None = None
    media_ids: list[int] | None = None


def message_ids_from_send(result) -> list[int]:
    """Telethon returns one Message or a list (albums); normalize to ids."""
    if result is None:
        return []
    if isinstance(result, list):
        return [int(m.id) for m in result if m and getattr(m, "id", None)]
    if getattr(result, "id", None):
        return [int(result.id)]
    return []


def build_scheduled_send_outcome(
    post: ScheduledTextPost,
    sent_result,
    *,
    slot_index: int,
    media_ids: list[int] | None = None,
    **_ignored,
) -> ScheduledSendOutcome:
    variations = post.get_content_variations()
    msg_ids = message_ids_from_send(sent_result)
    post_id = getattr(post, "id", None)
    ch_id = getattr(post, "channel_id", None)
    return ScheduledSendOutcome(
        scheduled_post_id=int(post_id) if post_id is not None else 0,
        channel_id=int(ch_id) if ch_id is not None else 0,
        caption_slot_index=int(slot_index),
        caption_variation_count=max(1, len(variations)) if variations else 1,
        telegram_message_id=msg_ids[0] if msg_ids else None,
        telegram_message_ids=msg_ids,
        scheduler_name=(post.name or "").strip() or None,
        media_ids=media_ids,
    )
