"""Celery routing: every shipped task lands on the queue its worker listens to."""

from app.workers.celery_app import ALL_QUEUES, celery


def _queue_for(task_name: str) -> str:
    route = celery.amqp.router.route({}, task_name) or {}
    q = route.get("queue")
    if q is None:
        return celery.conf.task_default_queue or "celery"
    return getattr(q, "name", q)


def test_posting_lanes():
    assert _queue_for("app.workers.scheduler_worker.run_schedule") == "celery"
    assert _queue_for("app.workers.poster_worker.post_scheduled_text") == "post_scheduler"
    assert _queue_for("app.workers.poster_worker.drain_scheduled_post_queue") == "post_scheduler"
    assert _queue_for("app.workers.poster_worker.post_pool") == "post"


def test_telegram_session_lanes():
    assert _queue_for("app.workers.import_telegram_worker.process_import_job") == "telegram"
    assert _queue_for("app.workers.thumbnail_warm_worker.warm_media_thumbnails") == "telegram"
    assert _queue_for("app.workers.scraper_worker.run_scrape") == "scrape"
    assert _queue_for("app.workers.scrape_scheduler_worker.tick_scheduled_scrapes") == "celery"


def test_every_route_targets_a_served_queue():
    served = set(ALL_QUEUES.split(","))
    for pattern, route in celery.conf.task_routes.items():
        assert route["queue"] in served, pattern


def test_beat_tasks_are_registered():
    celery.loader.import_default_modules()
    for entry in celery.conf.beat_schedule.values():
        assert entry["task"] in celery.tasks, entry["task"]
