import asyncio
import logging
import os
import random
import threading
from datetime import datetime
from pathlib import Path

from app.workers.celery_app import celery
from app.utils.telegram_peer import normalize_telethon_peer_identifier, resolve_poster_peer
from app.utils.telethon_session import (
    admin_session_stem,
    configure_telethon_sqlite_session,
    graceful_telethon_disconnect,
    poster_session_stem,
    prepare_session_sqlite_file,
    telethon_sessions_share_file,
)

logger = logging.getLogger(__name__)

_poster_client = None
# Each Celery task uses asyncio.run() → a new event loop. Never reuse _poster_client across tasks.
_poster_client_lock = threading.Lock()


def _begin_poster_async_task() -> None:
    """Drop any client tied to a previous task's closed event loop."""
    global _poster_client
    with _poster_client_lock:
        _poster_client = None


async def _poster_task_finally() -> None:
    await _reset_poster_client()


def _campaign_random_channel_enabled(leader) -> bool:
    return bool(getattr(leader, "campaign_random_channel", False))


def _pick_one_campaign_target(eligible: set[int]) -> set[int]:
    if not eligible:
        return set()
    return {random.choice(list(eligible))}


def _log_recurring_slot_slippage(post, stamped_at: datetime) -> None:
    from app.services.post_scheduler import recurring_slot_slippage_seconds

    slippage = recurring_slot_slippage_seconds(post, stamped_at)
    if slippage is not None and slippage > 0:
        logger.info(
            "scheduled_post %s slot_slippage_s=%.1f interval_min=%s",
            post.id,
            slippage,
            post.interval_minutes,
        )


def _stamp_recurring_last_posted(post, sent_at: datetime) -> None:
    """Success path: grid-aligned last_posted_at (Phase 3) with slippage telemetry."""
    from app.services.post_scheduler import next_slot_stamp

    _log_recurring_slot_slippage(post, sent_at)
    stamped = next_slot_stamp(post, sent_at)
    if stamped != sent_at:
        logger.info(
            "scheduled_post %s grid_stamp=%s (sent_at=%s)",
            post.id,
            stamped.isoformat(),
            sent_at.isoformat(),
        )
    post.last_posted_at = stamped


def _is_recurring_due_now(post, now_utc: datetime) -> bool:
    """Mirror scheduler logic so campaign retries only target currently due siblings."""
    interval = getattr(post, "interval_minutes", None)
    if interval is None:
        return False
    last_posted = getattr(post, "last_posted_at", None)
    if last_posted is None:
        return True
    return (now_utc - last_posted).total_seconds() / 60 >= float(interval)


def _auto_pause_streak_max() -> int:
    raw = (os.getenv("TBCC_SCHED_POST_AUTO_PAUSE_STREAK") or "5").strip()
    try:
        return max(0, int(raw))
    except ValueError:
        return 5


def _is_scheduled_post_auto_paused(p) -> bool:
    return getattr(p, "posting_auto_paused_at", None) is not None


def _clear_auto_pause_fields(p) -> None:
    p.send_failure_streak = 0
    p.posting_auto_paused_at = None
    p.posting_auto_pause_reason = None


def _note_send_failures_on_rows(posts: list, err: Exception | None) -> None:
    """Increment streak and optionally auto-pause rows (in-memory; caller commits)."""
    cap = _auto_pause_streak_max()
    if cap <= 0 or not posts:
        return
    msg = (str(err) if err else "send failed")[:512]
    now = datetime.utcnow()
    for p in posts:
        p.send_failure_streak = int(getattr(p, "send_failure_streak", None) or 0) + 1
        if int(p.send_failure_streak) >= cap:
            p.posting_auto_paused_at = now
            p.posting_auto_pause_reason = msg


def _try_bootstrap_poster_from_admin() -> bool:
    """
    Copy Telethon auth from admin.session into the poster session file (SQLite backup).
    Opt-in via TBCC_POSTER_AUTO_COPY_ADMIN_SESSION=1 so local dev does not require a manual copy.
    """
    flag = os.getenv("TBCC_POSTER_AUTO_COPY_ADMIN_SESSION", "").strip().lower()
    if flag not in {"1", "true", "yes", "on"}:
        return False
    admin_stem = admin_session_stem()
    poster_stem = poster_session_stem()
    if os.path.normcase(os.path.normpath(admin_stem)) == os.path.normcase(os.path.normpath(poster_stem)):
        return False
    admin_path = admin_stem + ".session"
    poster_path = poster_stem + ".session"
    if not os.path.isfile(admin_path):
        logger.warning(
            "TBCC_POSTER_AUTO_COPY_ADMIN_SESSION is set but admin.session not found (%s)",
            admin_path,
        )
        return False
    try:
        import sqlite3

        src = sqlite3.connect(admin_path)
        dst = sqlite3.connect(poster_path)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        logger.info(
            "Bootstrapped poster Telethon session from %s -> %s (TBCC_POSTER_AUTO_COPY_ADMIN_SESSION)",
            admin_path,
            poster_path,
        )
        return True
    except Exception:
        logger.exception("Failed to bootstrap poster session from admin.session")
        return False


def _is_retryable_telegram_error(err: Exception) -> bool:
    msg = str(err).lower()
    if "database is locked" in msg:
        return True
    if "connection to telegram failed" in msg or "timeouterror" in msg:
        return True
    if "event loop must not change" in msg:
        return True
    return isinstance(err, (ConnectionError, TimeoutError, OSError))


async def _ensure_poster_authorized(client) -> None:
    """
    Connect without Telethon interactive login (never call start() in Celery — it prompts for phone on stdin).
    """
    if not client.is_connected():
        max_connect_attempts = max(1, int(os.getenv("TBCC_POSTER_CONNECT_ATTEMPTS", "5")))
        connect_delay = float(os.getenv("TBCC_POSTER_CONNECT_RETRY_S", "1.0"))
        last_err: Exception | None = None
        for attempt in range(max_connect_attempts):
            try:
                await client.connect()
                configure_telethon_sqlite_session(client)
                last_err = None
                break
            except Exception as e:
                last_err = e
                if "database is locked" not in str(e).lower() or attempt >= max_connect_attempts - 1:
                    raise
                prepare_session_sqlite_file(poster_session_stem())
                await graceful_telethon_disconnect(client, pause_s=0)
                await asyncio.sleep(connect_delay * (attempt + 1))
        if last_err is not None:
            raise last_err
    if not await client.is_user_authorized():
        if _try_bootstrap_poster_from_admin():
            await client.disconnect()
            await client.connect()
        if await client.is_user_authorized():
            return
        stem = poster_session_stem()
        admin_stem = admin_session_stem()
        raise RuntimeError(
            f"Telegram poster session is not logged in ({stem}.session). Celery cannot prompt for a phone number. "
            f"Fix: ensure a logged-in admin session exists at {admin_stem}.session (same API_ID/API_HASH), then either "
            f"copy it to {stem}.session, set TBCC_POSTER_AUTO_COPY_ADMIN_SESSION=1 to copy on first use, or run a "
            f"one-time interactive Telethon login with session stem {Path(stem).name!r} under backend."
        )


async def _get_poster_client():
    """One Telethon client per Celery task (same asyncio.run); never carry over to the next task."""
    from telethon import TelegramClient

    global _poster_client
    if not os.environ.get("API_ID") or not os.environ.get("API_HASH"):
        raise RuntimeError("Telegram API not configured (API_ID/API_HASH missing)")
    if telethon_sessions_share_file():
        logger.warning(
            "Poster and admin Telethon sessions share %s.session — set TBCC_POSTER_TELEGRAM_SESSION=admin_poster "
            "and TBCC_POSTER_AUTO_COPY_ADMIN_SESSION=1 in .env",
            Path(poster_session_stem()).name,
        )
    with _poster_client_lock:
        if _poster_client is not None:
            return _poster_client
        from app.services.telethon_session_lock import assert_safe_to_open_telethon_session

        assert_safe_to_open_telethon_session("poster")
        stem = poster_session_stem()
        prepare_session_sqlite_file(stem)
        c = TelegramClient(
            stem,
            int(os.environ["API_ID"]),
            os.environ["API_HASH"],
        )
        try:
            await _ensure_poster_authorized(c)
        except Exception:
            await graceful_telethon_disconnect(c)
            raise
        _poster_client = c
        return _poster_client


async def _reset_poster_client() -> None:
    """Drop client for this task's event loop before asyncio.run() returns."""
    global _poster_client
    with _poster_client_lock:
        c = _poster_client
        _poster_client = None
    if c is not None:
        await graceful_telethon_disconnect(c)


async def _acquire_poster_session_lock(timeout_s: float | None = None) -> str:
    from app.services.telethon_session_lock import acquire_poster_session_lock_async

    return await acquire_poster_session_lock_async(timeout_s)


def _poster_drain_lock_timeout_s() -> float:
    raw = (os.getenv("TBCC_POSTER_DRAIN_LOCK_TIMEOUT_S") or "45").strip()
    try:
        return max(10.0, min(300.0, float(raw)))
    except ValueError:
        return 45.0


def _relay_poster_lock_timeout_s() -> float:
    """Bounded wait for relay posts — fail fast so schedulers keep the poster session."""
    raw = (os.getenv("TBCC_RELAY_POSTER_LOCK_TIMEOUT_S") or "8").strip()
    try:
        return max(1.0, min(60.0, float(raw)))
    except ValueError:
        return 8.0


async def _release_poster_session_lock(token: str) -> None:
    if not token:
        return
    from app.services.telethon_session_lock import release_poster_session_lock_async

    await release_poster_session_lock_async(token)


def _release_scheduled_enqueue_lock(post_id: int, *, manual_trigger: bool) -> None:
    if manual_trigger:
        return
    from app.services.post_scheduler import release_post_enqueue_lock

    release_post_enqueue_lock(int(post_id))


async def _execute_post_scheduled_text(
    post_id: int,
    *,
    reshuffle_album: bool = False,
    manual_trigger: bool = False,
) -> bool:
    """Send logic for one scheduled post (caller holds poster session lock when batching).

    Returns True only when a Telegram send actually happened; False for any
    skip (not found, already sent, auto-paused, not due, no sendable content).
    """
    from app.database.session import SessionLocal
    from app.models.channel import Channel
    from app.models.scheduled_text_post import ScheduledTextPost
    from app.services.scheduled_post_service import send_scheduled_campaign, send_scheduled_post

    db = SessionLocal()
    post_label = f"post_id={post_id}"
    try:
        post = db.query(ScheduledTextPost).filter(ScheduledTextPost.id == post_id).first()
        if not post:
            logger.warning("Scheduled text post %s not found", post_id)
            _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
            return False
        post_label = (post.name or "").strip() or post_label
        is_recurring = post.interval_minutes is not None
        if not is_recurring and post.sent_at and not reshuffle_album:
            logger.info("Scheduled text post %s already sent (one-time)", post_id)
            _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
            return False

        campaign_group_id = getattr(post, "campaign_group_id", None)
        siblings: list = []
        if campaign_group_id:
            siblings = (
                db.query(ScheduledTextPost)
                .filter(ScheduledTextPost.campaign_group_id == campaign_group_id)
                .order_by(ScheduledTextPost.id)
                .all()
            )
            if not siblings:
                _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
                return False
            for p in siblings:
                ch = db.query(Channel).filter(Channel.id == p.channel_id).first()
                if not ch:
                    logger.warning("Channel %s for scheduled post %s not found", p.channel_id, p.id)
                    _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
                    return False
        else:
            channel = db.query(Channel).filter(Channel.id == post.channel_id).first()
            if not channel:
                logger.warning("Channel %s for scheduled post %s not found", post.channel_id, post_id)
                _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
                return False
            if _is_scheduled_post_auto_paused(post) and not reshuffle_album:
                logger.info("Scheduled post %s skipped (auto-paused)", post_id)
                _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
                return False
            if (
                not manual_trigger
                and is_recurring
                and not _is_recurring_due_now(post, datetime.utcnow())
            ):
                logger.info(
                    "Scheduled post %s skipped (not due yet; stale queue task)",
                    post_id,
                )
                _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
                return False

        max_attempts = max(1, int(os.getenv("TBCC_POSTER_MAX_ATTEMPTS", "3")))
        attempt = 0
        did_send = False
        while True:
            attempt += 1
            try:
                client = await _get_poster_client()
                if campaign_group_id:
                    leader = siblings[0]
                    now = datetime.utcnow()
                    if manual_trigger:
                        due_targets = {
                            int(p.id)
                            for p in siblings
                            if not _is_scheduled_post_auto_paused(p) or reshuffle_album
                        }
                    else:
                        due_targets = {
                            int(p.id)
                            for p in siblings
                            if (not _is_scheduled_post_auto_paused(p) or reshuffle_album)
                            and (
                                _is_recurring_due_now(p, now)
                                or (not p.interval_minutes and not p.sent_at)
                            )
                        }
                    if not due_targets:
                        logger.info(
                            "Campaign %s: nothing due to send (interval or auto-pause); skipping",
                            campaign_group_id,
                        )
                        _release_scheduled_enqueue_lock(post_id, manual_trigger=manual_trigger)
                        return False
                    random_channel = _campaign_random_channel_enabled(leader)
                    if random_channel:
                        due_targets = _pick_one_campaign_target(due_targets)
                    campaign_result = await send_scheduled_campaign(
                        client,
                        leader,
                        siblings,
                        db,
                        target_post_ids=due_targets or None,
                        reshuffle_album=reshuffle_album,
                    )
                    now = datetime.utcnow()
                    sent_ids = set(campaign_result.sent_post_ids)
                    failed_ids = set(campaign_result.failed_post_ids)
                    did_send = bool(sent_ids)
                    for p in siblings:
                        p.caption_rotation_index = leader.caption_rotation_index
                        p.album_carousel_index = leader.album_carousel_index
                        if random_channel and is_recurring:
                            _stamp_recurring_last_posted(p, now)
                        elif int(p.id) in sent_ids and is_recurring:
                            _stamp_recurring_last_posted(p, now)
                        elif int(p.id) in sent_ids:
                            p.sent_at = now
                    if not (random_channel and is_recurring):
                        for p in siblings:
                            if int(p.id) in failed_ids and p.interval_minutes:
                                p.last_posted_at = now
                    for p in siblings:
                        if int(p.id) in sent_ids:
                            _clear_auto_pause_fields(p)
                    _note_send_failures_on_rows(
                        [p for p in siblings if int(p.id) in failed_ids],
                        campaign_result.first_error,
                    )
                    db.commit()
                    from app.services.post_scheduler import release_post_enqueue_lock

                    release_post_enqueue_lock(int(leader.id))
                    logger.info(
                        "Campaign %s sent=%s failed=%s%s%s",
                        campaign_group_id,
                        len(sent_ids),
                        len(failed_ids),
                        " (reshuffle)" if reshuffle_album else "",
                        " (random channel)" if random_channel else "",
                    )
                    if failed_ids and campaign_result.first_error is not None:
                        logger.warning(
                            "Campaign %s had channel failures (first error): %s",
                            campaign_group_id,
                            campaign_result.first_error,
                        )
                else:
                    channel = db.query(Channel).filter(Channel.id == post.channel_id).first()
                    outcome = await send_scheduled_post(
                        client,
                        channel.identifier,
                        post,
                        db,
                        reshuffle_album=reshuffle_album,
                        invite_fallback=getattr(channel, "invite_link", None),
                    )
                    if outcome is None:
                        # Pool-only skip (unresolved media) — do not advance last_posted.
                        db.rollback()
                        from app.services.post_scheduler import release_post_enqueue_lock

                        release_post_enqueue_lock(int(post_id))
                        logger.warning(
                            "scheduled post %s skipped (no send) — last_posted not advanced",
                            post_id,
                        )
                        return False
                    did_send = True
                    now = datetime.utcnow()
                    if is_recurring:
                        _stamp_recurring_last_posted(post, now)
                    else:
                        post.sent_at = now
                    _clear_auto_pause_fields(post)
                    db.commit()
                    from app.services.post_scheduler import release_post_enqueue_lock

                    release_post_enqueue_lock(int(post_id))
                    logger.info(
                        "Sent scheduled post %s to %s%s",
                        post_id,
                        channel.identifier,
                        " (reshuffle)" if reshuffle_album else "",
                    )
                break
            except Exception as send_err:
                if attempt >= max_attempts or not _is_retryable_telegram_error(send_err):
                    raise
                logger.warning(
                    "post_scheduled_text retry %s/%s for %s due to: %s",
                    attempt,
                    max_attempts,
                    post_label,
                    send_err,
                )
                await _reset_poster_client()
                delay = min(30, 3 * attempt)
                if "database is locked" in str(send_err).lower():
                    delay = max(delay, 8)
                await asyncio.sleep(delay)
        return did_send
    except Exception as e:
        logger.exception("Post scheduled text failed for %s: %s", post_label, e)
        try:
            db_throttle = SessionLocal()
            try:
                p3 = db_throttle.query(ScheduledTextPost).filter(ScheduledTextPost.id == post_id).first()
                if p3:
                    if p3.interval_minutes:
                        p3.last_posted_at = datetime.utcnow()
                    if _auto_pause_streak_max() > 0:
                        _note_send_failures_on_rows([p3], e)
                    db_throttle.commit()
            finally:
                db_throttle.close()
        except Exception:
            logger.debug("recurring failure throttle / streak update skipped", exc_info=True)
        try:
            from app.services.post_scheduler import release_post_enqueue_lock

            release_post_enqueue_lock(int(post_id))
        except Exception:
            logger.debug("enqueue lock release on failure skipped", exc_info=True)
        raise
    finally:
        db.close()


@celery.task(name="app.workers.poster_worker.post_scheduled_text")
def post_scheduled_text(post_id: int, reshuffle_album: bool = False, manual_trigger: bool = False):
    """Send a scheduled post (text, media, buttons) to its channel.

    reshuffle_album: when True, randomize promo + picked media order for this send only (does not
    change saved album_order_mode). Also allows one-time posts that already have sent_at to send again.
    manual_trigger: dashboard Post now — force send + run Buffer mirror in-process when enabled.
    """

    async def run():
        _begin_poster_async_task()
        lock_token = ""
        try:
            await _reset_poster_client()
            lock_token = await _acquire_poster_session_lock()
            await _execute_post_scheduled_text(
                post_id,
                reshuffle_album=reshuffle_album,
                manual_trigger=manual_trigger,
            )
        finally:
            await _reset_poster_client()
            await _release_poster_session_lock(lock_token)

    asyncio.run(run())


def _chain_scheduled_drain_if_needed() -> None:
    try:
        from app.services.post_scheduler import ensure_scheduled_drain_running

        ensure_scheduled_drain_running()
    except Exception:
        logger.debug("chain scheduled drain skipped", exc_info=True)


@celery.task(name="app.workers.poster_worker.drain_scheduled_post_queue")
def drain_scheduled_post_queue():
    """
    Process Beat-enqueued scheduled posts in one Celery job (one poster session lock).
    Manual dashboard triggers still use post_scheduled_text directly.
    """
    from app.services.post_scheduler import pop_scheduled_post_due_queue, release_post_drain_tick_lock

    ids = pop_scheduled_post_due_queue()
    if not ids:
        release_post_drain_tick_lock()
        _chain_scheduled_drain_if_needed()
        return {"ok": True, "count": 0}

    seen: set[int] = set()
    ordered: list[int] = []
    for pid in ids:
        if pid in seen:
            continue
        seen.add(pid)
        ordered.append(pid)

    async def run():
        _begin_poster_async_task()
        lock_token = ""
        sent = 0
        skipped = 0
        failed = 0
        try:
            await _reset_poster_client()
            lock_token = await _acquire_poster_session_lock(timeout_s=_poster_drain_lock_timeout_s())
            for post_id in ordered:
                try:
                    if await _execute_post_scheduled_text(int(post_id)):
                        sent += 1
                    else:
                        skipped += 1
                except Exception:
                    failed += 1
                    logger.exception("drain_scheduled_post_queue: post_id=%s failed", post_id)
        finally:
            await _reset_poster_client()
            await _release_poster_session_lock(lock_token)
            release_post_drain_tick_lock()
        return {"ok": True, "count": len(ordered), "sent": sent, "skipped": skipped, "failed": failed}

    try:
        result = asyncio.run(run())
    except TimeoutError as e:
        release_post_drain_tick_lock()
        logger.warning("drain_scheduled_post_queue: poster lock timeout — %s", e)
        _chain_scheduled_drain_if_needed()
        return {"ok": False, "error": "poster_lock_timeout", "count": len(ordered)}
    _chain_scheduled_drain_if_needed()
    return result


@celery.task(name="app.workers.poster_worker.post_pool")
def post_pool(pool_id: int, channel_identifier: str):
    """Post one full album from a pool to its channel (pool interval auto-post / "Post now")."""
    from app.database.session import SessionLocal
    from app.models.channel import Channel
    from app.models.content_pool import ContentPool
    from app.services.album_service import post_pool_albums
    from app.services.post_scheduler import schedulers_stall_summary

    async def run():
        _begin_poster_async_task()
        lock_token = ""
        pool_label = f"pool_id={pool_id}"
        plan_db = SessionLocal()
        try:
            pool = plan_db.query(ContentPool).filter(ContentPool.id == pool_id).first()
            if pool and (pool.name or "").strip():
                pool_label = (pool.name or "").strip()
            album_size = pool.album_size if pool else 5
            randomize = bool(pool and getattr(pool, "randomize_queue", False))
            ch = (
                plan_db.query(Channel).filter(Channel.id == pool.channel_id).first()
                if pool and pool.channel_id
                else None
            )
            invite_fb = getattr(ch, "invite_link", None) if ch else None
            logger.info(
                "Posting pool %s to %s (album_size=%s randomize=%s)",
                pool_id,
                channel_identifier,
                album_size,
                randomize,
            )
        finally:
            plan_db.close()

        # Scheduled posts outrank pool auto-post: if any scheduler is overdue, retry later.
        if int(schedulers_stall_summary().get("count") or 0) > 0:
            defer_s = max(30, int(os.getenv("TBCC_POOL_DEFER_WHEN_SCHEDULERS_OVERDUE_S", "90")))
            post_pool.apply_async(args=(pool_id, channel_identifier), countdown=defer_s)
            logger.info("post_pool deferred %ss: schedulers overdue (pool=%s)", defer_s, pool_id)
            return

        try:
            await _reset_poster_client()
            lock_token = await _acquire_poster_session_lock()
            db = SessionLocal()
            try:
                max_attempts = max(1, int(os.getenv("TBCC_POSTER_MAX_ATTEMPTS", "3")))
                attempt = 0
                while True:
                    attempt += 1
                    try:
                        client = await _get_poster_client()
                        peer = await resolve_poster_peer(
                            client, channel_identifier, invite_fallback=invite_fb
                        )
                        send_result = await post_pool_albums(
                            client,
                            peer,
                            pool_id,
                            db,
                            album_size=album_size,
                            randomize=randomize,
                        )
                        break
                    except Exception as send_err:
                        if attempt >= max_attempts or not _is_retryable_telegram_error(send_err):
                            raise
                        logger.warning(
                            "post_pool retry %s/%s for %s due to: %s",
                            attempt,
                            max_attempts,
                            pool_label,
                            send_err,
                        )
                        await _reset_poster_client()
                        delay = min(30, 3 * attempt)
                        if "database is locked" in str(send_err).lower():
                            delay = max(delay, 8)
                        await asyncio.sleep(delay)

                pool = db.query(ContentPool).filter(ContentPool.id == pool_id).first()
                if pool and (send_result or {}).get("ok"):
                    pool.last_posted = datetime.utcnow()
                db.commit()
            except Exception as e:
                logger.exception("Post pool failed for %s: %s", pool_label, e)
                raise
            finally:
                db.close()
        finally:
            await _reset_poster_client()
            await _release_poster_session_lock(lock_token)

    asyncio.run(run())
