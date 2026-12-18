"""Minimal example bot: a starting point for your own TBCC bots.

Talks to the TBCC API over HTTP (it never opens the admin Telethon session) and answers:
  /start   short help
  /status  scheduler health (beat + posting workers)
  /pools   content pools and their approved-item counts

Run with Docker:  docker compose --profile bot up -d example_bot
Needs BOT_TOKEN (from @BotFather), API_ID, API_HASH; optional TBCC_EXAMPLE_BOT_ADMIN_IDS
(comma-separated Telegram user ids allowed to use it; empty = anyone).
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

import httpx
from telethon import TelegramClient, events

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("example_bot")

API_URL = (os.getenv("TBCC_API_URL") or "http://127.0.0.1:8000").rstrip("/")
INTERNAL_KEY = (os.getenv("TBCC_INTERNAL_API_KEY") or "").strip()
SESSION = os.getenv("TBCC_EXAMPLE_BOT_SESSION") or str(Path(__file__).resolve().parents[1] / "example_bot")


def _allowed_ids() -> set[int]:
    raw = os.getenv("TBCC_EXAMPLE_BOT_ADMIN_IDS") or ""
    return {int(x) for x in raw.replace(" ", "").split(",") if x.strip().lstrip("-").isdigit()}


def _api_get(path: str):
    headers = {"X-TBCC-Internal-Key": INTERNAL_KEY} if INTERNAL_KEY else {}
    r = httpx.get(f"{API_URL}{path}", headers=headers, timeout=15)
    r.raise_for_status()
    return r.json()


def build_status_text() -> str:
    h = _api_get("/health/scheduling")
    yes = lambda v: "up" if v else "down"  # noqa: E731
    return (
        "TBCC scheduler\n"
        f"- beat: {yes(h.get('beat_up'))}\n"
        f"- scheduled-post worker: {yes(h.get('celery_post_up'))}\n"
        f"- pool-post worker: {yes(h.get('celery_pool_post_up'))}"
    )


def build_pools_text() -> str:
    pools = _api_get("/pools/")
    if not pools:
        return "No content pools yet. Create one in the dashboard (Pools)."
    lines = [f"- {p.get('name', '?')}: {p.get('approved_count', 0)} approved item(s)" for p in pools[:30]]
    return "Content pools\n" + "\n".join(lines)


def main() -> None:
    token = (os.getenv("BOT_TOKEN") or "").strip()
    api_id = (os.getenv("API_ID") or "").strip()
    api_hash = (os.getenv("API_HASH") or "").strip()
    if not (token and api_id and api_hash):
        raise SystemExit("BOT_TOKEN, API_ID and API_HASH must be set.")
    allowed = _allowed_ids()
    client = TelegramClient(SESSION, int(api_id), api_hash)

    def _ok(event) -> bool:
        return not allowed or event.sender_id in allowed

    @client.on(events.NewMessage(pattern=r"^/start\b"))
    async def start(event):
        if _ok(event):
            await event.reply("TBCC example bot.\n/status - scheduler health\n/pools - content pools")

    @client.on(events.NewMessage(pattern=r"^/status\b"))
    async def status(event):
        if _ok(event):
            try:
                await event.reply(build_status_text())
            except Exception as e:  # API down, auth, ...
                await event.reply(f"Could not reach TBCC: {e}")

    @client.on(events.NewMessage(pattern=r"^/pools\b"))
    async def pools(event):
        if _ok(event):
            try:
                await event.reply(build_pools_text())
            except Exception as e:
                await event.reply(f"Could not reach TBCC: {e}")

    client.start(bot_token=token)
    log.info("example bot running against %s", API_URL)
    client.run_until_disconnected()


if __name__ == "__main__":
    main()
