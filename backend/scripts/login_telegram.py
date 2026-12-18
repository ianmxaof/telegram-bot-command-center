"""Interactive one-time Telegram login for TBCC.

Creates the admin Telethon session (phone number -> login code -> optional 2FA password),
then copies it to the poster / import / album session paths, which share the admin
account's auth key by design. With --scraper it also logs in the scraper account, which
can be a different Telegram account (you can do that from the dashboard instead:
Sources -> Scraper login).

Docker:
    docker compose run --rm api python scripts/login_telegram.py
Local:
    cd backend && python scripts/login_telegram.py

Needs API_ID and API_HASH (https://my.telegram.org -> API development tools).
Only one host may run TBCC against these sessions at a time.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import shutil
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(BACKEND.parent / ".env", override=False)

from telethon import TelegramClient  # noqa: E402

from app.services.scraper_telethon_auth import scraper_session_stem  # noqa: E402
from app.utils.telethon_session import (  # noqa: E402
    admin_session_stem,
    album_composer_session_stem,
    import_session_stem,
    poster_session_stem,
)


def _creds() -> tuple[int, str]:
    api_id = (os.getenv("API_ID") or "").strip()
    api_hash = (os.getenv("API_HASH") or "").strip()
    if not api_id or not api_hash:
        sys.exit("API_ID and API_HASH must be set (in .env or the environment).")
    try:
        return int(api_id), api_hash
    except ValueError:
        sys.exit("API_ID must be a number.")


async def _login(stem: str, label: str) -> None:
    Path(stem).parent.mkdir(parents=True, exist_ok=True)
    api_id, api_hash = _creds()
    client = TelegramClient(stem, api_id, api_hash)
    print(f"\n== {label} session: {stem}.session")
    await client.start()  # prompts for phone, code and 2FA password when needed
    me = await client.get_me()
    print(f"   logged in as {me.first_name or ''} (@{me.username or 'no username'}, id {me.id})")
    await client.disconnect()


def _copy_admin_to(stems: list[tuple[str, str]], force: bool) -> None:
    src = Path(admin_session_stem() + ".session")
    for stem, label in stems:
        dst = Path(stem + ".session")
        if dst.resolve() == src.resolve():
            continue
        if dst.exists() and not force:
            print(f"   {label}: {dst} already exists (use --force to overwrite)")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        print(f"   {label}: copied admin session -> {dst}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scraper", action="store_true", help="also log in the scraper account")
    ap.add_argument("--force", action="store_true", help="overwrite existing poster/import/album session files")
    args = ap.parse_args()

    # Interactive login is the one place allowed to open the session without the Redis lock.
    os.environ["TBCC_REQUIRE_TELETHON_SESSION_LOCK"] = "0"

    asyncio.run(_login(admin_session_stem(), "admin"))
    _copy_admin_to(
        [
            (poster_session_stem(), "poster"),
            (import_session_stem(), "import"),
            (album_composer_session_stem(), "album"),
        ],
        force=args.force,
    )
    if args.scraper:
        asyncio.run(_login(scraper_session_stem(), "scraper"))
    print("\nDone. Restart the api and worker containers so they pick up the sessions.")


if __name__ == "__main__":
    main()
