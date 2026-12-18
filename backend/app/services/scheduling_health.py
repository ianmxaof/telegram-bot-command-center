"""Cheap scheduling-stack probe for the dashboard: beat heartbeat + which Celery queues have a worker."""

from __future__ import annotations

import os
import time
from typing import Any

SCHEDULER_HEARTBEAT_KEY = "tbcc:scheduler:heartbeat"


def _beat_interval_s() -> int:
    raw = (os.getenv("TBCC_BEAT_SCHEDULE_MINUTES") or "2").strip()
    try:
        return max(1, int(raw)) * 60
    except ValueError:
        return 120


def _heartbeat_age_s() -> tuple[bool, float | None]:
    """(redis_reachable, seconds since last scheduler tick or None)."""
    try:
        import redis

        url = os.getenv("REDIS_URL", "redis://localhost:6379/0")
        r = redis.from_url(url, socket_connect_timeout=1.0, socket_timeout=1.0)
        raw = r.get(SCHEDULER_HEARTBEAT_KEY)
    except Exception:
        return False, None
    if raw is None:
        return True, None
    try:
        return True, max(0.0, time.time() - float(raw))
    except (TypeError, ValueError):
        return True, None


def _served_queues(timeout_s: float = 1.0) -> set[str] | None:
    """Queue names consumed by at least one live worker; None when the broker is unreachable."""
    try:
        from app.workers.celery_app import celery

        replies = celery.control.inspect(timeout=timeout_s).active_queues() or {}
    except Exception:
        return None
    served: set[str] = set()
    for queues in replies.values():
        for q in queues or []:
            name = q.get("name") if isinstance(q, dict) else None
            if name:
                served.add(str(name))
    return served


def scheduling_snapshot() -> dict[str, Any]:
    redis_up, age = _heartbeat_age_s()
    queues = _served_queues() if redis_up else None
    beat_up = age is not None and age <= 3 * _beat_interval_s()
    return {
        "redis_up": redis_up,
        "beat_up": beat_up,
        "beat_last_tick_age_s": round(age, 1) if age is not None else None,
        "celery_post_up": bool(queues and "post_scheduler" in queues),
        "celery_pool_post_up": bool(queues and "post" in queues),
        "served_queues": sorted(queues) if queues else [],
    }
