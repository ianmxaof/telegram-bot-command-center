"""example_bot formatting, with the TBCC API mocked (no Telegram connection)."""

from bots import example_bot


def test_status_text(monkeypatch):
    monkeypatch.setattr(
        example_bot,
        "_api_get",
        lambda path: {"beat_up": True, "celery_post_up": False, "celery_pool_post_up": True},
    )
    text = example_bot.build_status_text()
    assert "beat: up" in text
    assert "scheduled-post worker: down" in text


def test_pools_text(monkeypatch):
    monkeypatch.setattr(example_bot, "_api_get", lambda path: [{"name": "Travel", "approved_count": 4}])
    assert "- Travel: 4 approved item(s)" in example_bot.build_pools_text()
    monkeypatch.setattr(example_bot, "_api_get", lambda path: [])
    assert "No content pools" in example_bot.build_pools_text()


def test_allowed_ids(monkeypatch):
    monkeypatch.setenv("TBCC_EXAMPLE_BOT_ADMIN_IDS", "123, 456,abc")
    assert example_bot._allowed_ids() == {123, 456}
