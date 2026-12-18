"""TBCC bots. Run from backend/ (or with PYTHONPATH=backend): python -m bots.example_bot"""
from pathlib import Path

from dotenv import load_dotenv

# Repository-root .env; variables already set in the environment (e.g. by docker compose) win.
load_dotenv(Path(__file__).resolve().parents[2] / ".env", override=False)
