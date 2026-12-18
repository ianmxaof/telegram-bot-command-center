"""Tests for media message peer resolution."""

from types import SimpleNamespace

from app.services.media_message_resolve import media_fetch_peer_label


def test_media_fetch_peer_label_storage_chat(monkeypatch):
    monkeypatch.setenv("TBCC_STORAGE_CHAT_ID", "-1001234567890")
    row = SimpleNamespace(source_channel="telegram:-1001234567890#topic:5", telegram_message_id=12345)
    assert media_fetch_peer_label(row) == "hub"


def test_media_fetch_peer_label_without_storage_chat(monkeypatch):
    monkeypatch.delenv("TBCC_STORAGE_CHAT_ID", raising=False)
    row = SimpleNamespace(source_channel="telegram:-1001234567890#topic:5", telegram_message_id=12345)
    assert media_fetch_peer_label(row) == "me"


def test_media_fetch_peer_label_saved_messages(monkeypatch):
    monkeypatch.setenv("TBCC_STORAGE_CHAT_ID", "-1001234567890")
    row = SimpleNamespace(source_channel="some-scrape-channel", telegram_message_id=99)
    assert media_fetch_peer_label(row) == "me"
