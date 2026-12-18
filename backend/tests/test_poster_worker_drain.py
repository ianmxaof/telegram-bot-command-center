"""drain_scheduled_post_queue must count no-op skips separately from real sends."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest


def _patched_drain(*, execute_result):
    """Run drain_scheduled_post_queue with one due post and a stubbed send outcome."""
    from app.workers import poster_worker as pw

    with patch("app.services.post_scheduler.pop_scheduled_post_due_queue", return_value=[124]), \
        patch("app.services.post_scheduler.release_post_drain_tick_lock"), \
        patch.object(pw, "_chain_scheduled_drain_if_needed"), \
        patch.object(pw, "_begin_poster_async_task"), \
        patch.object(pw, "_reset_poster_client", new=AsyncMock()), \
        patch.object(pw, "_acquire_poster_session_lock", new=AsyncMock(return_value="tok")), \
        patch.object(pw, "_release_poster_session_lock", new=AsyncMock()), \
        patch.object(pw, "_execute_post_scheduled_text", new=AsyncMock(return_value=execute_result)):
        return pw.drain_scheduled_post_queue()


def test_pool_only_skip_is_not_counted_as_sent():
    """A pool-only post with no sendable media/promo skips the send and must not
    be reported as sent — the schedule cannot advance, so the batch result should
    say so instead of masking it as a success."""
    result = _patched_drain(execute_result=False)
    assert result["sent"] == 0
    assert result["skipped"] == 1
    assert result["failed"] == 0


def test_real_send_is_counted_as_sent():
    result = _patched_drain(execute_result=True)
    assert result["sent"] == 1
    assert result["skipped"] == 0
    assert result["failed"] == 0
