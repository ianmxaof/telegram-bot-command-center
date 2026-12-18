"""Send scheduled posts (text, media, buttons) to Telegram channels."""
import asyncio
import io
import json
import logging
import os
import random
import re
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any

from telethon import TelegramClient
from telethon.errors.rpcerrorlist import ChatRestrictedError
from telethon.tl.types import (
    MessageMediaDocument,
    ReplyInlineMarkup,
    KeyboardButtonRow,
    KeyboardButtonUrl,
    DocumentAttributeImageSize,
    DocumentAttributeFilename,
)
from sqlalchemy.orm import Session

from app.models.media import Media
from app.models.scheduled_text_post import ScheduledTextPost
from app.models.content_pool import ContentPool
from app.models.channel import Channel
from app.services.send_outcome import ScheduledSendOutcome, build_scheduled_send_outcome
from app.services.promo_storage import promo_path_from_public_url
from app.utils.telegram_peer import normalize_telethon_peer_identifier, resolve_poster_peer
from app.services.telegram_custom_emoji import telethon_message_kwargs

logger = logging.getLogger(__name__)


def _apply_telethon_html_to_kwargs(kwargs: dict, html: str | None, *, field: str) -> None:
    """
    Merge telethon_message_kwargs into send_message/send_file kwargs.
    field: 'message' | 'caption'
    Captions are hard-clamped to Telegram's 1024 UTF-16 limit so long caption/footer
    stacks cannot hard-fail the post queue (no operator click to clear).
    """
    from app.services.telegram_custom_emoji import (
        TELEGRAM_CAPTION_UTF16_MAX,
        TELEGRAM_MESSAGE_UTF16_MAX,
    )

    empty = "(no content)" if field == "message" else ""
    max_utf16 = TELEGRAM_CAPTION_UTF16_MAX if field == "caption" else TELEGRAM_MESSAGE_UTF16_MAX
    mk = telethon_message_kwargs(html, empty_fallback=empty, max_utf16=max_utf16)
    text = mk.get("message", "")
    if field == "caption":
        if not text:
            return
        kwargs["caption"] = text
    else:
        kwargs[field] = text or empty
    if mk.get("formatting_entities"):
        kwargs["formatting_entities"] = mk["formatting_entities"]
        kwargs.pop("parse_mode", None)
    elif mk.get("parse_mode"):
        kwargs["parse_mode"] = mk["parse_mode"]


def _log_chat_restricted_help(channel_identifier: str) -> None:
    """Operator hint when Telegram returns ChatRestrictedError (common misconfiguration)."""
    logger.error(
        "ChatRestrictedError posting to %r — Telegram blocked this account from sending media to that chat "
        "(SendMultiMediaRequest). Fix: (1) In Telegram, open the channel/group → Administrators → ensure the account "
        "for this worker's Telethon session (admin_poster.session / TBCC_POSTER_TELEGRAM_SESSION) is an admin with "
        "permission to post messages and send media. (2) For private channels, set the dashboard channel "
        "Identifier to the stable numeric id -100… (not only a t.me/+ invite). (3) If the channel was converted or "
        "the account was demoted, re-add the account as admin.",
        channel_identifier,
    )


@dataclass
class CampaignSendResult:
    sent_post_ids: list[int]
    failed_post_ids: list[int]
    first_error: Exception | None = None
    outcomes: dict[int, ScheduledSendOutcome] = field(default_factory=dict)


def _promo_buffers_from_urls(urls: list[str]) -> list[io.BytesIO]:
    """Load dashboard promo files (/static/promo/…) for Telethon send_file."""
    out: list[io.BytesIO] = []
    for u in urls[:10]:
        p = promo_path_from_public_url(u)
        if not p:
            logger.warning("Promo attachment not on disk (URL=%s)", u)
            continue
        data = p.read_bytes()
        f = io.BytesIO(data)
        f.name = p.name or "image.jpg"
        f.seek(0)
        out.append(f)
    return out


def _peek_caption_slot_index(post: ScheduledTextPost) -> int:
    """Caption/album variant index for this send (before resolve_scheduled_caption advances)."""
    variations = post.get_content_variations()
    n = len(variations)
    if n >= 2:
        return (post.caption_rotation_index or 0) % n
    return 0


def _resolve_variant_sources(post: ScheduledTextPost, slot: int) -> tuple[list[int], list[str], bool]:
    """
    Returns (media_ids, promo_urls, use_pool_if_still_empty).
    When album_variants_json is set (structured mode), empty variant slots do not fall back to legacy
    global media_ids — only the pool.
    """
    structured = False
    if post.album_variants_json:
        try:
            raw = json.loads(post.album_variants_json)
            structured = isinstance(raw, list) and len(raw) > 0
        except (json.JSONDecodeError, TypeError, ValueError):
            structured = False

    variants = post.get_album_variants()
    has_pinned_variants = bool(
        variants and any(v.get("media_ids") or v.get("attachment_urls") for v in variants)
    )
    if bool(getattr(post, "pool_only_mode", False)) and _post_uses_pool(post) and not has_pinned_variants:
        return [], [], True
    if not variants:
        mids = post.get_media_ids()
        promo = post._urls_from_attachment_urls_json_column()
        return mids, promo, True

    k = slot % len(variants)
    v = variants[k]
    mids = list(v.get("media_ids") or [])
    promo = list(v.get("attachment_urls") or [])

    if structured:
        if not mids and not promo:
            return [], [], _post_uses_pool(post)
        return mids, promo, _post_uses_pool(post) and not mids and not promo

    if not mids and not promo:
        mids = post.get_media_ids()
        promo = post._urls_from_attachment_urls_json_column()
        return mids, promo, True
    return mids, promo, _post_uses_pool(post) and not mids and not promo


def _effective_album_order_mode(post: ScheduledTextPost) -> str:
    m = (post.album_order_mode or "static").strip().lower()
    if m in ("shuffle", "carousel"):
        return m
    return "static"


def _album_order_mode_for_send(post: ScheduledTextPost, reshuffle_album: bool) -> str:
    """If reshuffle_album, randomize item order for this send only (overrides static/carousel)."""
    if reshuffle_album:
        return "shuffle"
    return _effective_album_order_mode(post)


def _apply_order_mode_to_sequence(items: list, mode: str, post: ScheduledTextPost) -> list:
    """Reorder Media rows or url strings (shuffle / carousel). Static = unchanged."""
    if len(items) < 2:
        return items
    if mode == "shuffle":
        out = list(items)
        random.shuffle(out)
        return out
    if mode == "carousel":
        L = len(items)
        k = (post.album_carousel_index or 0) % L
        post.album_carousel_index = (post.album_carousel_index or 0) + 1
        return items[k:] + items[:k]
    return items


def _post_uses_pool(post: ScheduledTextPost) -> bool:
    return bool(post.pool_id) or bool(getattr(post, "pool_collective_random", False))


def _pick_collective_pool_id(db: Session) -> int | None:
    """Random pool that has at least one approved media row."""
    rows = (
        db.query(ContentPool.id)
        .join(Media, Media.pool_id == ContentPool.id)
        .filter(Media.status == "approved")
        .distinct()
        .all()
    )
    ids = [int(r[0]) for r in rows]
    if not ids:
        return None
    return random.choice(ids)


def _resolve_effective_pool_id(post: ScheduledTextPost, db: Session) -> int | None:
    if bool(getattr(post, "pool_collective_random", False)):
        return _pick_collective_pool_id(db)
    return post.pool_id


def _select_pool_media_rows(
    post: ScheduledTextPost,
    db: Session,
    *,
    effective_pool_id: int,
    album_size: int,
    randomize: bool,
) -> list[Media]:
    from app.services.media_album_dedupe import (
        filter_media_older_than_schedule_min_age,
        select_unique_pool_media,
    )

    q = db.query(Media).filter(Media.pool_id == effective_pool_id, Media.status == "approved")
    candidate_cap = min(500, max(album_size * 20, album_size))
    if randomize:
        rows = filter_media_older_than_schedule_min_age(q.all())
        return select_unique_pool_media(rows, album_size, randomize=True)
    rows = filter_media_older_than_schedule_min_age(
        q.order_by(Media.id.asc()).limit(candidate_cap).all()
    )
    return select_unique_pool_media(rows, album_size, randomize=False)


def _load_pool_media_items(
    post: ScheduledTextPost,
    db: Session,
    album_order_mode: str,
) -> list[Media]:
    effective_pool_id = _resolve_effective_pool_id(post, db)
    if not effective_pool_id:
        return []
    pool = db.query(ContentPool).filter(ContentPool.id == effective_pool_id).first()
    default_album = min(10, max(1, int(pool.album_size) if pool and pool.album_size else 5))
    if bool(getattr(post, "pool_collective_random", False)):
        default_album = min(10, max(1, int(post.album_size) if post.album_size is not None else 5))
    album_size = (
        min(10, max(1, int(post.album_size)))
        if post.album_size is not None
        else default_album
    )
    if post.pool_randomize is not None:
        randomize = bool(post.pool_randomize)
    elif bool(getattr(post, "pool_collective_random", False)):
        randomize = True
    else:
        randomize = bool(pool and getattr(pool, "randomize_queue", False))
    return _select_pool_media_rows(
        post,
        db,
        effective_pool_id=int(effective_pool_id),
        album_size=album_size,
        randomize=randomize,
    )


def _gather_media_items_for_send(
    post: ScheduledTextPost,
    db: Session,
    variant_mids: list[int],
    use_pool_fallback: bool,
    album_order_mode: str,
) -> list[Media]:
    media_items: list[Media] = []
    for mid_i in variant_mids:
        m = db.query(Media).filter(Media.id == int(mid_i)).first()
        if m:
            media_items.append(m)
    if _post_uses_pool(post) and not media_items and use_pool_fallback:
        media_items = _load_pool_media_items(post, db, album_order_mode)
    from app.services.media_album_dedupe import dedupe_media_for_album

    media_items = dedupe_media_for_album(media_items)
    return _apply_order_mode_to_sequence(media_items, album_order_mode, post)


def _is_image_data(data: bytes) -> bool:
    """Check if bytes look like image data (magic bytes)."""
    if len(data) < 12:
        return False
    if data[:3] == b"\xff\xd8\xff":
        return True
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return True
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return True
    if data[:4] == b"RIFF" and len(data) >= 12 and data[8:12] == b"WEBP":
        return True
    return False


def _detect_image_ext(data: bytes) -> str:
    """Detect image format from magic bytes. Defaults to jpg."""
    if len(data) < 12:
        return "jpg"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return "jpg"


def _is_forward_restricted_send_error(err: BaseException) -> bool:
    """True when Telethon tried to forward/copy media from a noforwards/protected source."""
    from app.services.outbound_send_errors import classify_outbound_send_error

    return classify_outbound_send_error(err) == "protected_forward"


def _is_rematerialize_retryable_send_error(err: BaseException) -> bool:
    """Protected / expired / invalid media — worth one forced download+reupload retry."""
    from app.services.outbound_send_errors import is_rematerialize_retryable

    return is_rematerialize_retryable(err)


def quarantine_unsendable_pool_media(db_media: Media, *, reason: str) -> None:
    """Mark pool media rejected so schedulers stop looping on a dead hub pointer."""
    try:
        mid = int(getattr(db_media, "id", 0) or 0)
        if mid <= 0:
            return
        tag = f"send_fail:{reason[:40]}"
        prev = (getattr(db_media, "tags", None) or "").strip()
        if tag not in prev:
            db_media.tags = f"{prev},{tag}".strip(",") if prev else tag
        db_media.status = "rejected"
        logger.warning(
            "quarantined unsendable pool media_id=%s reason=%s",
            mid,
            reason[:120],
        )
        # Persist even if the outer send transaction rolls back on raise.
        try:
            from app.database.session import SessionLocal

            db = SessionLocal()
            try:
                row = db.query(Media).filter(Media.id == mid).first()
                if row is not None:
                    row.status = "rejected"
                    rtags = (row.tags or "").strip()
                    if tag not in rtags:
                        row.tags = f"{rtags},{tag}".strip(",") if rtags else tag
                    db.commit()
            finally:
                db.close()
        except Exception:
            # Was logger.debug — a DB hiccup here means the "quarantined" warning above
            # already fired but the tag/status never persisted, invisible at Celery's
            # default -l info level. Kept as a defensive observability fix (2026-09-05)
            # even though the real root cause for event 16703 turned out to be upstream:
            # see classify_outbound_send_error's type-name matching.
            logger.warning("quarantine persist failed media_id=%s", mid, exc_info=True)
    except Exception:
        logger.warning("quarantine_unsendable_pool_media failed", exc_info=True)


async def _materialize_pool_media_for_send(client: TelegramClient, raw, db_media: Media):
    """
    Download hub/Saved Messages media so scheduled sends upload bytes instead of forwarding.

    Passing MessageMedia from get_messages() makes SendMediaRequest act like a forward;
    protected/noforwards source chats reject that with ChatForwardsRestrictedError.

    Videos return PreparedSendFile (custom poster thumb) or a skip marker when no usable
    poster can be extracted. Photos/documents remain BytesIO.

    Never returns raw TL MessageMedia on empty download — that path produces
    "media object is invalid" on SendMediaRequest.
    """
    from app.services.video_poster import PreparedSendFile, prepare_video_send_file

    if isinstance(raw, PreparedSendFile):
        return raw
    if isinstance(raw, io.BytesIO):
        raw.seek(0)
        return raw

    data = await client.download_media(raw, bytes)
    mid = int(getattr(db_media, "id", 0) or 0) or None
    if not data:
        quarantine_unsendable_pool_media(db_media, reason="empty_download")
        raise RuntimeError(
            f"media download empty for media_id={mid} — refused raw TL fallback "
            "(would cause invalid media object on send)"
        )

    media_type = (db_media.media_type or "document").lower()
    if media_type == "photo" or _is_image_data(data):
        ext = _detect_image_ext(data)
        f = io.BytesIO(data)
        f.name = f"image.{ext}"
        logger.info(
            "Re-uploading pool media as photo: media_id=%s size=%s",
            mid,
            len(data),
        )
        return f
    if media_type in ("video", "gif"):
        prepared = prepare_video_send_file(data, media_id=mid, filename="video.mp4")
        if prepared.skip:
            logger.warning(
                "scheduled send: skip video media_id=%s reason=%s",
                mid,
                prepared.skip_reason,
            )
        else:
            logger.info(
                "Re-uploading pool media as video: media_id=%s size=%s thumb=%s",
                mid,
                len(data),
                bool(prepared.thumb),
            )
        return prepared
    f = io.BytesIO(data)
    f.name = "media.bin"
    logger.info(
        "Re-uploading pool media as document: media_id=%s size=%s",
        mid,
        len(data),
    )
    return f


def _send_file_kwargs_for_prepared(prepared, base_kw: dict) -> tuple[Any, dict]:
    """Unpack PreparedSendFile / BytesIO into (file, kwargs) for client.send_file."""
    from app.services.video_poster import PreparedSendFile

    kw = dict(base_kw)
    if isinstance(prepared, PreparedSendFile):
        f = prepared.file
        if hasattr(f, "seek"):
            f.seek(0)
        if prepared.thumb is not None:
            prepared.thumb.seek(0)
            kw["thumb"] = prepared.thumb
        if prepared.attributes:
            kw["attributes"] = list(prepared.attributes)
        if prepared.supports_streaming:
            kw["supports_streaming"] = True
        if prepared.mime_type:
            kw["mime_type"] = prepared.mime_type
        return f, kw
    if hasattr(prepared, "seek"):
        prepared.seek(0)
    return prepared, kw


def _filter_sendable_medias(prepared_list: list) -> list:
    """Drop videos marked skip (no usable poster)."""
    from app.services.video_poster import PreparedSendFile

    out = []
    for item in prepared_list:
        if isinstance(item, PreparedSendFile) and item.skip:
            continue
        out.append(item)
    return out


async def _send_prepared_medias(client: TelegramClient, peer, prepared_list: list, base_kw: dict):
    """
    Send one or many prepared medias with per-video thumbs.

    Multi-item albums cannot share one Telethon thumb= — videos with custom posters
    are uploaded as InputMediaUploadedDocument so each keeps its own thumb.
    """
    from telethon.tl.types import InputMediaUploadedDocument

    from app.services.video_poster import PreparedSendFile

    items = _filter_sendable_medias(prepared_list)
    if not items:
        return None

    async def _as_input_media(prep: PreparedSendFile):
        prep.file.seek(0)
        uploaded = await client.upload_file(prep.file)
        thumb_up = None
        if prep.thumb is not None:
            prep.thumb.seek(0)
            thumb_up = await client.upload_file(prep.thumb)
        return InputMediaUploadedDocument(
            file=uploaded,
            mime_type=prep.mime_type or "video/mp4",
            attributes=list(prep.attributes or []),
            thumb=thumb_up,
            force_file=False,
        )

    if len(items) == 1:
        item = items[0]
        if isinstance(item, PreparedSendFile):
            if item.thumb is not None:
                media = await _as_input_media(item)
                return await client.send_file(peer, media, **base_kw)
            f, kw = _send_file_kwargs_for_prepared(item, base_kw)
            return await client.send_file(peer, f, **kw)
        f, kw = _send_file_kwargs_for_prepared(item, base_kw)
        return await client.send_file(peer, f, **kw)

    # Album / multi: promote any PreparedSendFile with thumb to InputMedia so posters stick.
    send_list: list[Any] = []
    for item in items:
        if isinstance(item, PreparedSendFile) and item.thumb is not None:
            send_list.append(await _as_input_media(item))
        elif isinstance(item, PreparedSendFile):
            f, _ = _send_file_kwargs_for_prepared(item, {})
            send_list.append(f)
        else:
            if hasattr(item, "seek"):
                item.seek(0)
            send_list.append(item)
    return await client.send_file(peer, send_list, **base_kw)


def _is_image_document(media) -> bool:
    """Check if MessageMediaDocument is an image (should display as photo, not file)."""
    if not isinstance(media, MessageMediaDocument):
        return False
    mime = (media.document.mime_type or "").lower()
    if "image" in mime or mime in ("image/jpeg", "image/png", "image/webp", "image/gif"):
        return True
    for attr in getattr(media.document, "attributes", []) or []:
        if isinstance(attr, DocumentAttributeImageSize):
            return True
    # Check filename extension
    for attr in getattr(media.document, "attributes", []) or []:
        if isinstance(attr, DocumentAttributeFilename):
            fn = (getattr(attr, "file_name", "") or "").lower()
            if fn.endswith((".jpg", ".jpeg", ".png", ".webp", ".gif")):
                return True
    return False


def _build_reply_markup(buttons_data: list):
    """Build ReplyInlineMarkup from [{text,url},...] or [[{text,url},...],...]. Returns None if no valid buttons."""
    if not buttons_data:
        return None
    rows = []
    for row in buttons_data:
        if isinstance(row, dict):
            row = [row]
        btns = []
        for btn in row if isinstance(row, list) else [row]:
            if isinstance(btn, dict):
                text = str(btn.get("text", "")).strip()
                url = str(btn.get("url", "")).strip()
                if text and url and url.startswith(("http://", "https://", "tg://")):
                    btns.append(KeyboardButtonUrl(text=text, url=url))
        if btns:
            rows.append(KeyboardButtonRow(buttons=btns))
    if not rows:
        return None
    return ReplyInlineMarkup(rows=rows)


def _send_options(post: ScheduledTextPost) -> dict:
    """Telethon kwargs shared by every send of this post."""
    return {"silent": True} if bool(getattr(post, "send_silent", False)) else {}


async def _resolve_channel_peer(
    client: TelegramClient,
    channel_identifier: str,
    *,
    invite_fallback: str | None = None,
):
    """See app.utils.telegram_peer.resolve_poster_peer."""
    return await resolve_poster_peer(
        client, channel_identifier, invite_fallback=invite_fallback
    )


def _primary_message_from_send(result):
    if result is None:
        return None
    if isinstance(result, list):
        return result[0] if result else None
    return result


async def _maybe_pin_after_send(
    client: TelegramClient,
    channel_identifier: str,
    post: ScheduledTextPost,
    sent_result,
) -> None:
    if not bool(getattr(post, "pin_after_send", False)):
        return
    msg = _primary_message_from_send(sent_result)
    if msg is None:
        logger.warning("pin_after_send: no message returned from Telegram for scheduled post id=%s", post.id)
        return
    try:
        await client.pin_message(channel_identifier, msg, notify=True)
    except Exception as e:
        logger.warning(
            "pin_after_send failed for scheduled post id=%s: %s",
            getattr(post, "id", None),
            e,
        )
        return

    delete_after = getattr(post, "delete_after_pin_seconds", None)
    if delete_after is not None and int(delete_after) > 0:
        delay = int(delete_after)

        async def _delete_later() -> None:
            await asyncio.sleep(delay)
            try:
                await client.delete_messages(channel_identifier, msg)
            except Exception as e:
                logger.warning(
                    "delete_after_pin failed for scheduled post id=%s: %s",
                    getattr(post, "id", None),
                    e,
                )

        asyncio.create_task(_delete_later())


def resolve_scheduled_caption(post: ScheduledTextPost) -> str:
    """Caption for this send: rotates when content_variations has 2+ strings (1→2→1…)."""
    variations = post.get_content_variations()
    n = len(variations)
    if n >= 2:
        idx = (post.caption_rotation_index or 0) % n
        caption = variations[idx]
        post.caption_rotation_index = (idx + 1) % n
        return caption
    if n == 1:
        return variations[0]
    return post.content or ""


async def _execute_telegram_scheduled_send(
    client: TelegramClient,
    channel_identifier: str,
    *,
    caption: str,
    media_items: list[Media],
    promo_ordered: list[str],
    reply_markup,
    silent_kw: dict,
    reply_to: int | None,
    allow_text_without_media: bool = True,
):
    """
    Low-level Telegram send using pre-resolved caption, media list, and promo URLs.
    promo_ordered is used only when media_items is empty.

    When ``allow_text_without_media`` is False (pool-only library feeds), unresolved
    or empty media returns None instead of posting a text-only flag caption.
    """
    sent_result = None

    if media_items:
        by_type = defaultdict(list)
        for m in media_items:
            t = (m.media_type or "document").lower()
            if t not in ("photo", "video", "document", "gif"):
                t = "document"
            by_type[t].append(m)
        first_type = (media_items[0].media_type or "document").lower()
        if first_type not in ("photo", "video", "document", "gif"):
            first_type = "document"
        items = by_type.get(first_type, media_items[:1])
        from app.services.media_message_resolve import fetch_album_medias

        raw_medias = await fetch_album_medias(client, items)
        if not raw_medias or len(raw_medias) != len(items):
            raw_medias = []
        if raw_medias:
            send_medias = []
            for i, raw in enumerate(raw_medias):
                db_media = items[i]
                send_medias.append(
                    await _materialize_pool_media_for_send(client, raw, db_media)
                )
            file_kw: dict = {
                "buttons": reply_markup,
                "reply_to": reply_to,
                "force_document": False,
                **silent_kw,
            }
            _apply_telethon_html_to_kwargs(file_kw, caption, field="caption")
            try:
                sent_result = await _send_prepared_medias(
                    client, channel_identifier, send_medias, file_kw
                )
                if sent_result is None and send_medias:
                    logger.warning(
                        "scheduled send: all videos skipped (no usable poster) media_ids=%s",
                        [int(getattr(m, "id", 0) or 0) for m in items],
                    )
                    if not allow_text_without_media:
                        return None
            except Exception as send_err:
                if not _is_rematerialize_retryable_send_error(send_err):
                    raise
                logger.warning(
                    "scheduled send media rejected by Telegram — retrying with forced download: %s",
                    send_err,
                )
                send_medias = []
                for i, raw in enumerate(raw_medias):
                    db_media = items[i]
                    try:
                        send_medias.append(
                            await _materialize_pool_media_for_send(client, raw, db_media)
                        )
                    except Exception as mat_err:
                        from app.services.outbound_send_errors import classify_outbound_send_error

                        quarantine_unsendable_pool_media(
                            db_media,
                            reason=classify_outbound_send_error(mat_err),
                        )
                        raise
                try:
                    sent_result = await _send_prepared_medias(
                        client, channel_identifier, send_medias, file_kw
                    )
                except Exception as retry_err:
                    from app.services.outbound_send_errors import classify_outbound_send_error

                    code = classify_outbound_send_error(retry_err)
                    for db_media in items:
                        quarantine_unsendable_pool_media(db_media, reason=code)
                    raise
                if sent_result is None and send_medias and not allow_text_without_media:
                    return None
        else:
            ids = [int(getattr(m, "id", 0) or 0) for m in media_items]
            logger.error(
                "Scheduled post media unresolved — skip text fallback=%s (media_ids=%s). "
                "Check storage chat message ids / uploads/media-files.",
                not allow_text_without_media,
                ids,
            )
            if not allow_text_without_media:
                return None
            msg_kw: dict = {
                "buttons": reply_markup,
                "reply_to": reply_to,
                **silent_kw,
            }
            _apply_telethon_html_to_kwargs(msg_kw, caption, field="message")
            sent_result = await client.send_message(channel_identifier, **msg_kw)
    else:
        send_bufs = _promo_buffers_from_urls(promo_ordered)
        if send_bufs:
            promo_kw: dict = {
                "buttons": reply_markup,
                "reply_to": reply_to,
                "force_document": False,
                **silent_kw,
            }
            _apply_telethon_html_to_kwargs(promo_kw, caption, field="caption")
            if len(send_bufs) == 1:
                f = send_bufs[0]
                f.seek(0)
                uploaded = await client.upload_file(f)
                sent_result = await client.send_file(channel_identifier, uploaded, **promo_kw)
            else:
                for b in send_bufs:
                    b.seek(0)
                sent_result = await client.send_file(channel_identifier, send_bufs, **promo_kw)
        else:
            if not allow_text_without_media:
                logger.warning(
                    "pool-only scheduled send has no media/promo — skipping text-only caption"
                )
                return None
            msg_kw2: dict = {
                "buttons": reply_markup,
                "reply_to": reply_to,
                **silent_kw,
            }
            _apply_telethon_html_to_kwargs(msg_kw2, caption, field="message")
            sent_result = await client.send_message(channel_identifier, **msg_kw2)

    return sent_result


async def send_scheduled_post(
    client: TelegramClient,
    channel_identifier: str,
    post: ScheduledTextPost,
    db: Session,
    *,
    reshuffle_album: bool = False,
    invite_fallback: str | None = None,
) -> ScheduledSendOutcome | None:
    """Send a scheduled post (text, optional media, optional buttons). None = skipped, nothing sent."""
    peer = await _resolve_channel_peer(client, channel_identifier, invite_fallback=invite_fallback)
    slot = _peek_caption_slot_index(post)
    album_order_mode = _album_order_mode_for_send(post, reshuffle_album)

    caption = resolve_scheduled_caption(post)
    post.last_sent_caption_html = caption
    mids, promo_urls, use_pool = _resolve_variant_sources(post, slot)
    media_items = _gather_media_items_for_send(post, db, mids, use_pool, album_order_mode)
    promo_ordered: list[str] = []
    if not media_items:
        promo_ordered = _apply_order_mode_to_sequence(promo_urls, album_order_mode, post)

    reply_markup = _build_reply_markup(post.get_buttons())
    silent_kw = _send_options(post)
    reply_to = getattr(post, "message_thread_id", None)
    # Pool-only feeds must never post a bare caption when media cannot be resolved.
    allow_text_without_media = not bool(getattr(post, "pool_only_mode", False))

    try:
        from app.services.telegram_content_protection import telethon_protect_context

        async with telethon_protect_context(client):
            sent_result = await _execute_telegram_scheduled_send(
                client,
                peer,
                caption=caption,
                media_items=media_items,
                promo_ordered=promo_ordered,
                reply_markup=reply_markup,
                silent_kw=silent_kw,
                reply_to=reply_to,
                allow_text_without_media=allow_text_without_media,
            )
    except ChatRestrictedError:
        _log_chat_restricted_help(str(channel_identifier))
        raise

    if not sent_result:
        logger.warning(
            "scheduled post %s skipped (no Telegram send) pool_only=%s media=%s",
            getattr(post, "id", None),
            not allow_text_without_media,
            [int(getattr(m, "id", 0) or 0) for m in media_items],
        )
        return None

    if media_items:
        from app.services.media_album_dedupe import mark_media_rows_posted

        mark_media_rows_posted(db, media_items)

    await _maybe_pin_after_send(client, peer, post, sent_result)
    return build_scheduled_send_outcome(
        post,
        sent_result,
        slot_index=slot,
        media_ids=[int(m.id) for m in media_items] if media_items else None,
    )


async def send_scheduled_campaign(
    client: TelegramClient,
    leader: ScheduledTextPost,
    siblings: list[ScheduledTextPost],
    db: Session,
    *,
    target_post_ids: set[int] | None = None,
    reshuffle_album: bool = False,
) -> CampaignSendResult:
    """
    Send one prepared payload to every sibling channel (shared caption rotation, pool batch, promos).
    siblings must include leader; all rows share one campaign_group_id. A sibling with its own
    caption/media/buttons uses them; otherwise it falls back to the leader's payload.
    """
    slot = _peek_caption_slot_index(leader)
    album_order_mode = _album_order_mode_for_send(leader, reshuffle_album)
    caption = resolve_scheduled_caption(leader)
    reply_markup_leader = _build_reply_markup(leader.get_buttons())
    mids, promo_urls, use_pool = _resolve_variant_sources(leader, slot)
    media_items = _gather_media_items_for_send(leader, db, mids, use_pool, album_order_mode)
    promo_ordered: list[str] = []
    if not media_items:
        promo_ordered = _apply_order_mode_to_sequence(promo_urls, album_order_mode, leader)

    sent_post_ids: list[int] = []
    failed_post_ids: list[int] = []
    outcomes: dict[int, ScheduledSendOutcome] = {}
    first_error: Exception | None = None
    for p in sorted(siblings, key=lambda x: x.id):
        if target_post_ids is not None and int(p.id) not in target_post_ids:
            continue
        channel = db.query(Channel).filter(Channel.id == p.channel_id).first()
        if not channel:
            logger.warning("Campaign skip: channel %s missing for scheduled post %s", p.channel_id, p.id)
            failed_post_ids.append(int(p.id))
            continue
        peer_raw = normalize_telethon_peer_identifier(channel.identifier)
        p_slot = _peek_caption_slot_index(p)
        caption_p = resolve_scheduled_caption(p) if int(p.id) != int(leader.id) else caption
        mids_p, promo_urls_p, use_pool_p = _resolve_variant_sources(p, p_slot)
        media_items_p = _gather_media_items_for_send(p, db, mids_p, use_pool_p, album_order_mode)
        promo_p: list[str] = []
        if not media_items_p:
            promo_p = _apply_order_mode_to_sequence(promo_urls_p, album_order_mode, p)
        reply_markup_p = _build_reply_markup(p.get_buttons() or leader.get_buttons())
        if not media_items_p and not promo_p:
            media_items_p = media_items
            promo_p = promo_ordered
            reply_markup_p = reply_markup_leader
            caption_p = caption_p or caption
        peer = peer_raw
        try:
            peer = await _resolve_channel_peer(
                client,
                peer_raw,
                invite_fallback=getattr(channel, "invite_link", None),
            )
            from app.services.telegram_content_protection import telethon_protect_context

            async with telethon_protect_context(client):
                sent_result = await _execute_telegram_scheduled_send(
                    client,
                    peer,
                    caption=caption_p,
                    media_items=media_items_p,
                    promo_ordered=promo_p,
                    reply_markup=reply_markup_p,
                    silent_kw=_send_options(p),
                    reply_to=getattr(p, "message_thread_id", None),
                )
            await _maybe_pin_after_send(client, peer, p, sent_result)
            if sent_result and media_items_p:
                from app.services.media_album_dedupe import mark_media_rows_posted

                mark_media_rows_posted(db, media_items_p)
            sent_post_ids.append(int(p.id))
            outcomes[int(p.id)] = build_scheduled_send_outcome(p, sent_result, slot_index=p_slot)
        except ChatRestrictedError as e:
            _log_chat_restricted_help(peer_raw)
            failed_post_ids.append(int(p.id))
            if first_error is None:
                first_error = e
        except Exception as e:
            logger.exception(
                "Campaign send failed for scheduled post %s channel=%s: %s",
                p.id,
                peer,
                e,
            )
            failed_post_ids.append(int(p.id))
            if first_error is None:
                first_error = e
    return CampaignSendResult(
        sent_post_ids=sent_post_ids,
        failed_post_ids=failed_post_ids,
        first_error=first_error,
        outcomes=outcomes,
    )
