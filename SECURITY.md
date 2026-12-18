# Security

## What is sensitive in a TBCC deployment

| Item | Where it lives | Why it matters |
|---|---|---|
| Telethon session files (`*.session`) | `/data/sessions` volume | A session file is a logged-in Telegram account. Anyone who copies it can act as that account. |
| `API_ID` / `API_HASH` | `.env` | Your Telegram application credentials. |
| `BOT_TOKEN` | `.env` | Full control of the bot. |
| `TBCC_INTERNAL_API_KEY` | `.env` | Grants write access to the API. |
| `POSTGRES_PASSWORD` | `.env` | Database access. |

`.env`, `*.session*`, databases and uploads are in `.gitignore` and `.dockerignore`, so they are never committed and never copied into an image. Keep it that way.

## Defaults

- Postgres and Redis are not published on the host.
- The API and dashboard bind to `127.0.0.1`. Expose them only through a reverse proxy with TLS and authentication.
- With `TBCC_API_REQUIRE_INTERNAL=1`, every API call except `/health*`, `/docs` and media file GETs needs `X-TBCC-Internal-Key`. The dashboard's nginx adds it server-side, so the key never reaches the browser.
- Backend containers (API, workers, beat, bots) run as an unprivileged user.
- CI runs with a read-only token and publishes nothing.

## Operating safely

- Run the stack on one host per Telegram account. Two hosts opening the same session makes Telegram revoke it; set `TBCC_TELETHON_DISABLED=1` anywhere that must not connect.
- Back up the `/data` volume and Postgres the way you would back up passwords: encrypted, access-controlled.
- If a session file or `.env` leaks: terminate the session in Telegram (Settings → Devices), revoke the bot token with @BotFather, rotate `TBCC_INTERNAL_API_KEY` and `POSTGRES_PASSWORD`, then log in again with `scripts/login_telegram.py`.
- Only scrape and repost content you have the right to use, and follow Telegram's Terms of Service.

## Reporting a vulnerability

Please report security issues privately through GitHub's **Report a vulnerability** button on this repository (Security tab → Advisories), not in public issues. Include steps to reproduce and the affected version or commit. You will get an acknowledgement within a few days.
