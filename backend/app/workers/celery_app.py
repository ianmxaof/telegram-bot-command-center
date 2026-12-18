"""Celery app: one broker (Redis), five queues, one Beat schedule."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[3] / ".env", override=False)

from celery import Celery  # noqa: E402
from celery.schedules import crontab  # noqa: E402

_REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")

celery = Celery("tbcc", broker=_REDIS_URL, backend=_REDIS_URL)

celery.conf.include = [
    "app.workers.poster_worker",
    "app.workers.scheduler_worker",
    "app.workers.scraper_worker",
    "app.workers.scrape_scheduler_worker",
    "app.workers.import_telegram_worker",
    "app.workers.thumbnail_warm_worker",
]

# Queues: celery (scheduler ticks), post_scheduler (scheduled sends), post (pool albums),
# scrape (channel scraping), telegram (imports; serialized Telethon work).
celery.conf.task_routes = {
    "app.workers.poster_worker.post_scheduled_text": {"queue": "post_scheduler"},
    "app.workers.poster_worker.drain_scheduled_post_queue": {"queue": "post_scheduler"},
    "app.workers.poster_worker.*": {"queue": "post"},
    "app.workers.scraper_worker.*": {"queue": "scrape"},
    "app.workers.scrape_scheduler_worker.*": {"queue": "celery"},
    "app.workers.import_telegram_worker.*": {"queue": "telegram"},
    "app.workers.thumbnail_warm_worker.*": {"queue": "telegram"},
    "app.workers.scheduler_worker.*": {"queue": "celery"},
}

ALL_QUEUES = "celery,post_scheduler,post,scrape,telegram"

if os.name == "nt":
    # Prefork is unreliable on Windows with Telethon's asyncio loops.
    celery.conf.worker_pool = "solo"
    celery.conf.worker_concurrency = 1


def _env_flag(name: str, default: str = "0") -> bool:
    raw = (os.getenv(name) or default).strip().lower()
    return raw in ("1", "true", "yes", "on")


def _beat_schedule_minutes() -> str:
    raw = (os.getenv("TBCC_BEAT_SCHEDULE_MINUTES") or "2").strip()
    try:
        n = max(1, min(59, int(raw)))
    except ValueError:
        n = 2
    return f"*/{n}"


celery.conf.beat_schedule = {
    "schedule-posts": {
        "task": "app.workers.scheduler_worker.run_schedule",
        "schedule": crontab(minute=_beat_schedule_minutes()),
    },
}

if _env_flag("TBCC_SCRAPE_SCHEDULER_ENABLED", "1"):
    celery.conf.beat_schedule["scrape-scheduler-tick"] = {
        "task": "app.workers.scrape_scheduler_worker.tick_scheduled_scrapes",
        "schedule": crontab(minute="*/5"),
        "options": {"expires": 240},
    }
