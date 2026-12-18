"""DATABASE_URL handling shared by the API, workers and Alembic."""

import os

DEFAULT_DATABASE_URL = "sqlite:///./tbcc.db"


def normalize_database_url(url: str) -> str:
    """Pin the Postgres driver to psycopg 3.

    A bare ``postgresql://`` (or Heroku-style ``postgres://``) URL picks a
    different driver depending on the SQLAlchemy version: psycopg2 on 2.0,
    psycopg 3 on 2.1. Only psycopg 3 is installed, so make it explicit.
    """
    for prefix in ("postgresql://", "postgres://"):
        if url.startswith(prefix):
            return "postgresql+psycopg://" + url[len(prefix) :]
    return url


def get_database_url() -> str:
    return normalize_database_url(os.getenv("DATABASE_URL", DEFAULT_DATABASE_URL))
