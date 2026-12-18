"""Scheduled pool media materialization — protected-chat forward guard."""

import asyncio
import io
from unittest.mock import AsyncMock, MagicMock

from app.services.scheduled_post_service import (
    _is_forward_restricted_send_error,
    _materialize_pool_media_for_send,
)


def test_forward_restricted_error_detection():
    assert _is_forward_restricted_send_error(
        Exception("You can't forward messages from a protected chat (caused by SendMediaRequest)")
    )
    assert not _is_forward_restricted_send_error(Exception("database is locked"))


def test_materialize_downloads_tl_media_to_bytesio():
    async def _run():
        client = AsyncMock()
        client.download_media = AsyncMock(return_value=b"\xff\xd8\xfffakejpeg")
        raw = MagicMock(name="MessageMediaDocument")
        db_media = MagicMock(id=42, media_type="photo")

        out = await _materialize_pool_media_for_send(client, raw, db_media)

        assert isinstance(out, io.BytesIO)
        assert out.name == "image.jpg"
        client.download_media.assert_awaited_once_with(raw, bytes)

    asyncio.run(_run())


def test_materialize_passes_through_bytesio():
    async def _run():
        client = AsyncMock()
        buf = io.BytesIO(b"already-local")
        buf.name = "local.jpg"
        db_media = MagicMock(id=1, media_type="photo")

        out = await _materialize_pool_media_for_send(client, buf, db_media)

        assert out is buf
        client.download_media.assert_not_called()

    asyncio.run(_run())


def test_materialize_empty_download_refuses_raw_fallback(monkeypatch):
    async def _run():
        client = AsyncMock()
        client.download_media = AsyncMock(return_value=None)
        raw = MagicMock(name="MessageMediaDocument")
        db_media = MagicMock(id=7, media_type="photo", tags="")
        monkeypatch.setattr(
            "app.services.scheduled_post_service.quarantine_unsendable_pool_media",
            lambda *_a, **_k: None,
        )
        try:
            await _materialize_pool_media_for_send(client, raw, db_media)
            raise AssertionError("expected RuntimeError")
        except RuntimeError as e:
            assert "empty" in str(e).lower()
            assert "raw TL" in str(e) or "invalid" in str(e).lower()

    asyncio.run(_run())


def test_rematerialize_retryable_covers_invalid_media():
    from app.services.scheduled_post_service import _is_rematerialize_retryable_send_error

    assert _is_rematerialize_retryable_send_error(
        Exception("The provided media object is invalid or the current account may not be able to send it")
    )
    assert not _is_rematerialize_retryable_send_error(Exception("database is locked"))


def test_rematerialize_retryable_covers_real_telethon_media_invalid_error():
    """
    Root cause of a real production event silent-loop: a real
    telethon.errors.rpcerrorlist.MediaInvalidError stringifies to the terse
    "Media invalid (caused by NoneType)" - it does NOT contain "media object is
    invalid" or "media_invalid" (underscore), so classify_outbound_send_error
    fell through to "unknown" and the line-889 gate in
    _execute_telegram_scheduled_send re-raised immediately with zero
    quarantine calls. Fixed by also matching the stable Telethon exception
    class name, not just the message text.
    """
    from telethon.errors.rpcerrorlist import MediaEmptyError, MediaInvalidError

    from app.services.scheduled_post_service import _is_rematerialize_retryable_send_error

    invalid = MediaInvalidError(request=None)
    assert str(invalid) == "Media invalid (caused by NoneType)"
    assert _is_rematerialize_retryable_send_error(invalid)

    empty = MediaEmptyError(request=None)
    assert _is_rematerialize_retryable_send_error(empty)


def test_pool_only_scheduled_send_quarantines_on_double_invalid_media(monkeypatch):
    """
    Reproduces a real production event shape: a pool-only
    (media_ids=[]) scheduled post whose SendMultiMediaRequest fails with
    "media object is invalid" on both the first attempt and the forced-
    rematerialize retry (a genuinely dead source, not a transient blip).
    quarantine_unsendable_pool_media must fire for every item in play
    before the exception is re-raised - this is the exact path that,
    per the reverse report, left no send_fail trace for that live event.
    """
    import app.services.scheduled_post_service as sps

    invalid_media_err = Exception(
        "The provided media object is invalid or the current account may not be "
        "able to send it (such as games as users) (caused by SendMultiMediaRequest)"
    )

    quarantined: list[int] = []
    monkeypatch.setattr(
        sps,
        "quarantine_unsendable_pool_media",
        lambda db_media, *, reason: quarantined.append(db_media.id),
    )

    async def fake_fetch_album_medias(client, items):
        return [MagicMock(name=f"raw{i}") for i in range(len(items))]

    monkeypatch.setattr(
        "app.services.media_message_resolve.fetch_album_medias",
        fake_fetch_album_medias,
    )

    async def fake_materialize(client, raw, db_media):
        buf = io.BytesIO(b"fake-bytes")
        buf.name = "x.jpg"
        return buf

    monkeypatch.setattr(sps, "_materialize_pool_media_for_send", fake_materialize)

    send_calls = {"n": 0}

    async def fake_send_prepared_medias(client, channel_identifier, send_medias, file_kw):
        send_calls["n"] += 1
        raise invalid_media_err

    monkeypatch.setattr(sps, "_send_prepared_medias", fake_send_prepared_medias)
    monkeypatch.setattr(sps, "_apply_telethon_html_to_kwargs", lambda kw, text, field: None)

    db_media_items = [MagicMock(id=100 + i, media_type="photo") for i in range(3)]

    async def _run():
        client = AsyncMock()
        raised = None
        try:
            await sps._execute_telegram_scheduled_send(
                client,
                "-1001111111111",
                caption="Weekly album",
                media_items=db_media_items,
                promo_ordered=[],
                reply_markup=None,
                silent_kw={},
                reply_to=None,
                allow_text_without_media=False,
            )
        except Exception as e:  # noqa: BLE001 - asserting the exact re-raise below
            raised = e
        return raised

    raised = asyncio.run(_run())

    assert send_calls["n"] == 2, "expected exactly one retry after the first invalid_media failure"
    assert raised is invalid_media_err, "the retry's failure must propagate so the caller records it"
    assert sorted(quarantined) == [100, 101, 102], (
        "every pool item in this attempt must be quarantined before the exception "
        "propagates - this is the exact step missing for the live 2026-09-05 event"
    )


def test_pool_only_scheduled_send_quarantines_on_real_media_invalid_error(monkeypatch):
    """
    Same shape as test_pool_only_scheduled_send_quarantines_on_double_invalid_media
    but with the actual telethon.errors.rpcerrorlist.MediaInvalidError object
    instead of a hand-written string. Before the classify_outbound_send_error
    fix this would fail: line 889's
    `if not _is_rematerialize_retryable_send_error(send_err): raise` gate
    classified the real exception as "unknown" (its str() doesn't contain
    "media object is invalid" or "media_invalid"), so it re-raised on the
    FIRST attempt with zero retry and zero quarantine calls - exactly the
    silent-loop shape of a real production event.
    """
    from telethon.errors.rpcerrorlist import MediaInvalidError

    import app.services.scheduled_post_service as sps

    real_err = MediaInvalidError(request=None)

    quarantined: list[int] = []
    monkeypatch.setattr(
        sps,
        "quarantine_unsendable_pool_media",
        lambda db_media, *, reason: quarantined.append(db_media.id),
    )

    async def fake_fetch_album_medias(client, items):
        return [MagicMock(name=f"raw{i}") for i in range(len(items))]

    monkeypatch.setattr(
        "app.services.media_message_resolve.fetch_album_medias",
        fake_fetch_album_medias,
    )

    async def fake_materialize(client, raw, db_media):
        buf = io.BytesIO(b"fake-bytes")
        buf.name = "x.jpg"
        return buf

    monkeypatch.setattr(sps, "_materialize_pool_media_for_send", fake_materialize)

    send_calls = {"n": 0}

    async def fake_send_prepared_medias(client, channel_identifier, send_medias, file_kw):
        send_calls["n"] += 1
        raise real_err

    monkeypatch.setattr(sps, "_send_prepared_medias", fake_send_prepared_medias)
    monkeypatch.setattr(sps, "_apply_telethon_html_to_kwargs", lambda kw, text, field: None)

    db_media_items = [MagicMock(id=200 + i, media_type="photo") for i in range(3)]

    async def _run():
        client = AsyncMock()
        raised = None
        try:
            await sps._execute_telegram_scheduled_send(
                client,
                "-1001111111111",
                caption="Weekly album",
                media_items=db_media_items,
                promo_ordered=[],
                reply_markup=None,
                silent_kw={},
                reply_to=None,
                allow_text_without_media=False,
            )
        except Exception as e:  # noqa: BLE001 - asserting the exact re-raise below
            raised = e
        return raised

    raised = asyncio.run(_run())

    assert send_calls["n"] == 2, "real MediaInvalidError must trigger the rematerialize retry"
    assert raised is real_err
    assert sorted(quarantined) == [200, 201, 202], (
        "real MediaInvalidError must reach quarantine, not fall through classify_outbound_send_error "
        "as 'unknown' and skip straight to an unquarantined raise"
    )
