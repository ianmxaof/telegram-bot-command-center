"""TBCC API: media intake, pools, scheduling and Telegram posting."""
from __future__ import annotations

import logging
import os
from pathlib import Path

from dotenv import load_dotenv

# Repo-root .env (next to docker-compose.yml). Process env wins, so containers can override it.
load_dotenv(Path(__file__).resolve().parents[2] / ".env", override=False)

from fastapi import FastAPI  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from sqlalchemy import text  # noqa: E402
from starlette.staticfiles import StaticFiles  # noqa: E402

from app.api import (  # noqa: E402
    caption_snippets,
    channels,
    forum,
    import_,
    jobs,
    media,
    pools,
    scheduled_posts,
    sources,
    tags,
    uploads,
    watermark_settings,
)
from app.database.session import engine  # noqa: E402
from app.middleware.internal_api_auth import InternalApiKeyMiddleware  # noqa: E402
from app.services.promo_storage import ensure_promo_dir  # noqa: E402

logger = logging.getLogger(__name__)

app = FastAPI(title="TBCC: Telegram Bot Command Center")


@app.on_event("shutdown")
async def on_shutdown() -> None:
    from app.services.telegram_admin import disconnect_admin

    await disconnect_admin()


def _cors_origins() -> list[str]:
    raw = (os.getenv("TBCC_CORS_ORIGINS") or "http://localhost:5173,http://127.0.0.1:5173").strip()
    return [o.strip() for o in raw.split(",") if o.strip()]


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(InternalApiKeyMiddleware)

app.include_router(channels.router, prefix="/channels", tags=["channels"])
app.include_router(sources.router, prefix="/sources", tags=["sources"])
app.include_router(media.router, prefix="/media", tags=["media"])
app.include_router(tags.router, prefix="/tags", tags=["tags"])
app.include_router(pools.router, prefix="/pools", tags=["pools"])
app.include_router(jobs.router, prefix="/jobs", tags=["jobs"])
app.include_router(import_.router, prefix="/import", tags=["import"])
app.include_router(scheduled_posts.router, prefix="/scheduled-posts", tags=["scheduled-posts"])
app.include_router(caption_snippets.router, prefix="/caption-snippets", tags=["caption-snippets"])
app.include_router(watermark_settings.router, prefix="/watermark-settings", tags=["watermark-settings"])
app.include_router(uploads.router, prefix="/uploads", tags=["uploads"])
app.include_router(forum.router, prefix="/forum", tags=["forum"])


@app.get("/")
def root() -> dict:
    return {"service": "TBCC API", "health": "/health", "docs": "/docs"}


@app.get("/health")
def health() -> JSONResponse:
    return JSONResponse(content={"status": "ok"}, headers={"Cache-Control": "no-store"})


@app.get("/health/db")
def health_db() -> JSONResponse:
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return JSONResponse(content={"status": "ok", "database": "reachable"})
    except Exception:
        logger.exception("database health check failed")
        return JSONResponse(status_code=503, content={"status": "error", "database": "unreachable"})


@app.get("/health/scheduling")
def health_scheduling() -> JSONResponse:
    """Beat heartbeat + which posting queues have a live worker (about 1s worst case)."""
    from app.services.scheduling_health import scheduling_snapshot

    return JSONResponse(content=scheduling_snapshot(), headers={"Cache-Control": "no-store"})


@app.get("/health/telegram")
async def health_telegram() -> JSONResponse:
    """Telethon admin session used for imports and posting. Needs API_ID, API_HASH and a logged-in session."""
    if not os.environ.get("API_ID") or not os.environ.get("API_HASH"):
        return JSONResponse(status_code=503, content={"ok": False, "error": "API_ID/API_HASH not set"})
    from app.services.telegram_admin import check_admin_telegram_session

    body = await check_admin_telegram_session()
    return JSONResponse(content=body, status_code=200 if body.get("ok") else 503)


# Uploaded images that scheduled posts can reference (/static/promo/<file>).
app.mount("/static/promo", StaticFiles(directory=str(ensure_promo_dir())), name="promo_uploads")
