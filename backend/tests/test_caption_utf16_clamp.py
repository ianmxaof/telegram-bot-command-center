"""Caption hard-clamp prevents Telegram 'caption is too long' post failures."""

from __future__ import annotations

from app.services.telegram_custom_emoji import (
    TELEGRAM_CAPTION_UTF16_MAX,
    clamp_telegram_utf16,
    telethon_message_kwargs,
)


def test_clamp_telegram_utf16_short_unchanged():
    assert clamp_telegram_utf16("hello", 10) == "hello"


def test_clamp_telegram_utf16_truncates():
    long = "x" * 50
    out = clamp_telegram_utf16(long, 10)
    assert out.endswith("…")
    assert len(out) == 10


def test_telethon_message_kwargs_clamps_caption_budget():
    html = "<b>" + ("A" * 2000) + "</b>"
    mk = telethon_message_kwargs(html, max_utf16=TELEGRAM_CAPTION_UTF16_MAX)
    text = mk.get("message") or ""
    assert len(text) <= TELEGRAM_CAPTION_UTF16_MAX
    assert text.endswith("…")
