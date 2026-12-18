"""Classify Telegram outbound send failures into plain-language operator copy."""

from __future__ import annotations

from typing import Any


def _blob(err: Any) -> str:
    if err is None:
        return ""
    if isinstance(err, BaseException):
        return str(err)
    return str(err)


def _type_name(err: Any) -> str:
    return type(err).__name__ if err is not None else ""


# Telethon's real RPC error classes stringify to terse, version-dependent text
# (e.g. MediaInvalidError -> "Media invalid (caused by NoneType)") that doesn't
# contain the friendlier phrases below. Matching on the stable class name too
# means the real exception object classifies the same as the human-readable
# string a caller might log instead of the object.
_INVALID_MEDIA_TYPE_NAMES = {"MediaInvalidError", "MediaEmptyError", "FilePartsInvalidError"}
_EXPIRED_FILE_REF_TYPE_NAMES = {"FileReferenceExpiredError"}
_PROTECTED_FORWARD_TYPE_NAMES = {"ChatForwardsRestrictedError"}


def classify_outbound_send_error(err: Any) -> str:
    """
    Stable machine code for retries / analytics.

    Codes:
      protected_forward | expired_file_ref | invalid_media | session_locked |
      flood_wait | peer_invalid | unknown
    """
    t = _blob(err).lower()
    type_name = _type_name(err)
    if not t and not type_name:
        return "unknown"
    if (
        "can't forward" in t
        or "cannot forward" in t
        or "protected chat" in t
        or "chatforwardsrestricted" in t
        or type_name in _PROTECTED_FORWARD_TYPE_NAMES
    ):
        return "protected_forward"
    if (
        "file reference has expired" in t
        or "file_reference_expired" in t
        or "self-destructing" in t
        or type_name in _EXPIRED_FILE_REF_TYPE_NAMES
    ):
        return "expired_file_ref"
    if (
        "media object is invalid" in t
        or "media_invalid" in t
        or "media_empty" in t
        or "media invalid" in t
        or type_name in _INVALID_MEDIA_TYPE_NAMES
    ):
        return "invalid_media"
    if "database is locked" in t or "sqlite" in t and "lock" in t:
        return "session_locked"
    if "flood" in t and "wait" in t:
        return "flood_wait"
    if "peer" in t and ("invalid" in t or "not found" in t):
        return "peer_invalid"
    if "chat_write_forbidden" in t or "you're banned" in t or "chat_admin_required" in t:
        return "peer_invalid"
    return "unknown"


def is_rematerialize_retryable(err: Any) -> bool:
    """True when re-downloading bytes and re-uploading may clear the failure."""
    return classify_outbound_send_error(err) in {
        "protected_forward",
        "expired_file_ref",
        "invalid_media",
    }


def humanize_outbound_send_error(err: Any) -> dict[str, str]:
    """
    Operator-facing explanation for Secretary / inbox.

    Always returns ``plain`` (what happened) and ``action`` (what to do).
    ``raw`` is a short non-HTML snippet of the original Telegram/Telethon text.
    """
    raw_full = _blob(err).strip() or "unknown error"
    # Telethon often appends "(caused by SendMediaRequest)" — keep a readable stub.
    raw = raw_full
    if len(raw) > 220:
        raw = raw[:217] + "…"
    code = classify_outbound_send_error(raw_full)

    if code == "protected_forward":
        return {
            "code": code,
            "plain": (
                "Telegram blocked a forward/reuse of this media — the source chat has "
                "content protection on. TBCC must download the file and re-upload it as new media."
            ),
            "action": (
                "Usually auto-retried with a re-upload. If it keeps failing, open the pool item, "
                "re-import from the storage chat, or mark that media rejected so the scheduler skips it."
            ),
            "raw": raw,
        }
    if code == "expired_file_ref":
        return {
            "code": code,
            "plain": (
                "The Telegram file handle went stale (expired reference or self-destructing media). "
                "The old pointer cannot be resent."
            ),
            "action": (
                "Re-resolve from the storage chat / Saved Messages, or replace the pool item with a "
                "fresh import. Stale handles should be quarantined so they stop looping."
            ),
            "raw": raw,
        }
    if code == "invalid_media":
        return {
            "code": code,
            "plain": (
                "Telegram rejected the media object as invalid — often a dead hub pointer, "
                "empty download, or trying to send a message media handle instead of real file bytes."
            ),
            "action": (
                "Check that pool media still exists in the storage chat, prefer local re-upload, "
                "and reject broken items so schedulers stop retrying the same bad file."
            ),
            "raw": raw,
        }
    if code == "session_locked":
        return {
            "code": code,
            "plain": "The Telegram poster session file is locked by another TBCC process.",
            "action": "Dashboard health → Trim duplicate workers, then restart Celery-Post only.",
            "raw": raw,
        }
    if code == "flood_wait":
        return {
            "code": code,
            "plain": "Telegram rate-limited this account (flood wait).",
            "action": "Slow the scheduler interval; wait out the flood timer before forcing sends.",
            "raw": raw,
        }
    if code == "peer_invalid":
        return {
            "code": code,
            "plain": "TBCC cannot post to that channel (missing rights, banned, or bad channel id).",
            "action": "Confirm the poster account is still admin/member of the channel and the channel id is correct.",
            "raw": raw,
        }
    return {
        "code": code,
        "plain": f"Post send failed: {raw}",
        "action": "Open Celery-Post logs for this job id, then fix or reject the media and retry once.",
        "raw": raw,
    }
