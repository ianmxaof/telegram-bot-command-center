# TBCC — Telegram Bot Command Center

A self-hosted control room for running Telegram channels from one place: pull media in from channels, Saved Messages, URLs and uploads; dedupe, tag and review it once; then post it out on a schedule as albums, rotating captions and multi-channel campaigns. FastAPI + Celery + Telethon on the back end, a React dashboard on the front, one `docker compose up` to run it.

![TBCC architecture](docs/diagrams/architecture.svg)

> The diagrams are generated reference maps of how the parts connect, not a dump of any live deployment.

## What TBCC does

- **Multi-source intake.** Scrape public channels you follow, import from your Saved Messages or a storage chat, or drop in URLs, HLS streams and files. Everything lands in the same pipeline.
- **One library, many pools.** Media is deduplicated per pool, tagged by rules you control, optionally watermarked, and filed into content pools, each with its own posting rhythm.
- **Nothing posts unreviewed.** New items arrive as *pending*. You approve, reject, re-tag or move them in the dashboard before any scheduler can use them.
- **Scheduling.** Recurring or one-shot posts to channels and forum topics, rotating captions, albums built from pool picks or uploaded images, inline URL buttons, pin-after-send, silent sends, and campaigns across several channels.
- **Operational visibility.** Live scheduler countdowns, stall and auto-pause detection, import job progress, scrape-run history and a health endpoint for every moving part.
- **Extensible.** A small example bot shows how to build your own Telegram bots against the TBCC API.

## Architecture at a glance

| Layer | What lives there |
|---|---|
| **Dashboard** | React + Vite + Tailwind + TanStack Query, served by nginx; `/api` is proxied to the API and the internal key is added server-side |
| **API** | FastAPI + SQLAlchemy 2; Alembic migrations run by the `migrate` service before anything else starts |
| **State** | Postgres (everything durable), Redis (Celery broker, locks, scheduler heartbeat) |
| **Workers** | Celery `beat` (tick every 2 min), `worker` (scheduled sends + pool posts), `worker_telegram` (imports), `worker_scrape` (channel scrapes), each one task at a time |
| **Telegram** | Telethon user sessions for importing, scraping and posting; an optional Bot API token for inline buttons and your own bots |
| **Runtime data** | One `/data` volume: session files, media, thumbnails, uploaded images. Never committed, never baked into an image |

## Media pipeline

![TBCC media pipeline](docs/diagrams/pipeline.svg)

1. **Ingest.** A scrape, import or upload creates media rows. Telegram work runs on its own Celery queues, so the API stays responsive.
2. **Dedupe + tag.** Files already in the pool are skipped; rule-based tags are applied; an optional watermark is burned in.
3. **Review.** Items wait as *pending* until you approve them in **Media**.
4. **Schedule.** Scheduled posts pick approved media from a pool (or use explicit picks and uploads) and rotate captions per run.
5. **Post.** On each beat tick, due posts are queued and sent by the poster session. Repeated failures auto-pause a post instead of spamming errors.

## Core components

| Component | Path | Stack |
|---|---|---|
| **Backend API** | [`backend/app/`](backend/app) | FastAPI, SQLAlchemy, Alembic, Postgres (SQLite for local dev) |
| **Workers** | [`backend/app/workers/`](backend/app/workers) | Celery + Redis: scheduler, poster, scraper, Telegram import, thumbnail warm |
| **Bots** | [`backend/bots/`](backend/bots) | Telethon: channel scraper, plus `example_bot.py` as a template for your own |
| **Dashboard** | [`dashboard/`](dashboard) | React 18, Vite, Tailwind, TanStack Query, Recharts, Vitest |
| **Deploy** | [`docker-compose.yml`](docker-compose.yml) | Postgres, Redis, migrate, API, three workers, beat, dashboard, optional bot |

## Repo layout

```
.
├── backend/
│   ├── app/            # FastAPI app: api/, models/, services/, workers/
│   ├── alembic/        # database migrations
│   ├── bots/           # scraper + example bot
│   ├── scripts/        # login_telegram.py (one-time Telegram login)
│   └── tests/          # pytest
├── dashboard/          # React ops dashboard (+ nginx config for Docker)
├── docs/diagrams/      # the diagrams in this README
├── docker-compose.yml
└── .env.example
```

## Getting started

You need Docker with Compose v2.24 or newer, and Telegram API credentials from [my.telegram.org](https://my.telegram.org) (API development tools).

```bash
git clone <this repo> tbcc && cd tbcc
cp .env.example .env
# edit .env: POSTGRES_PASSWORD and TBCC_INTERNAL_API_KEY (openssl rand -hex 24), API_ID, API_HASH

docker compose up -d --build
docker compose run --rm api python scripts/login_telegram.py   # phone -> code -> 2FA, once
docker compose restart api worker worker_telegram worker_scrape

open http://localhost:8080
```

Then, in the dashboard:

1. **Sources**: log in the scraper account (or pass `--scraper` to the login script) and add a channel to scrape.
2. **Pools**: create a content pool and point it at a channel.
3. **Media**: import, then approve what should be postable.
4. **Scheduler**: create a recurring post that draws from the pool.

Check the stack at any time:

```bash
curl -s localhost:8000/health/db          # database
curl -s localhost:8000/health/scheduling  # beat heartbeat + which posting queues have a worker
curl -s localhost:8000/health/telegram    # admin session logged in
```

The API and dashboard bind to `127.0.0.1` only. To reach them from elsewhere, put a reverse proxy with TLS and authentication in front (Caddy, nginx, Cloudflare Tunnel, Tailscale), and keep `TBCC_API_REQUIRE_INTERNAL=1`.

The optional example bot: set `BOT_TOKEN` in `.env`, then `docker compose --profile bot up -d example_bot`.

### Local development (without Docker)

```bash
# backend (Python 3.12)
cd backend
pip install -r requirements-dev.txt
alembic upgrade head            # SQLite at backend/tbcc.db by default
uvicorn app.main:app --reload   # http://127.0.0.1:8000/docs
python -m pytest -q

# dashboard (Node 22)
cd dashboard
npm ci
npm run dev                     # http://127.0.0.1:5173, proxies /api to :8000
npm test
```

Celery workers need Redis: `celery -A app.workers.celery_app worker -Q celery,post_scheduler,post,scrape,telegram -P solo`.

## Configuration

All settings are environment variables; [`.env.example`](.env.example) lists the ones you are likely to touch, with defaults. The few that matter most:

| Variable | Purpose |
|---|---|
| `POSTGRES_PASSWORD` | Required. Password for the bundled Postgres; generate with `openssl rand -hex 24` |
| `API_ID`, `API_HASH` | Telegram API credentials (imports, scraping, posting) |
| `TBCC_API_REQUIRE_INTERNAL`, `TBCC_INTERNAL_API_KEY` | Require a shared key on every API call except health, docs and media files; the dashboard proxy adds it |
| `BOT_TOKEN` | Bot API token for inline buttons and the example bot |
| `TBCC_STORAGE_CHAT_ID` | Optional chat used as media storage |
| `TBCC_TELETHON_DISABLED` | Set to `1` on any host that must never open the Telegram sessions |

One Telegram session can only be live on one host at a time. Running two copies of TBCC against the same session files makes Telegram revoke them.

## Documentation index

| Topic | Where |
|---|---|
| API reference | `http://localhost:8000/docs` (OpenAPI, generated) |
| Security model and reporting | [`SECURITY.md`](SECURITY.md) |
| Configuration | [`.env.example`](.env.example) |
| Migrations | [`backend/alembic/`](backend/alembic) |
| CI (tests, migrations, build, secret scan, compose smoke test) | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) |

## Status

Early public edition, extracted from a larger private codebase that runs in production. Every push runs backend tests, migrations against Postgres, the dashboard build and tests, a gitleaks secret scan, and a from-scratch `docker compose up` smoke test that checks the API, the dashboard proxy and every worker queue.

License: [MIT](LICENSE).
