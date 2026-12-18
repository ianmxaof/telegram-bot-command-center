from sqlalchemy import create_engine

from app.database.url import normalize_database_url


def test_bare_postgres_urls_pin_psycopg3():
    assert normalize_database_url("postgresql://u:p@db:5432/tbcc") == "postgresql+psycopg://u:p@db:5432/tbcc"
    assert normalize_database_url("postgres://u:p@db/tbcc") == "postgresql+psycopg://u:p@db/tbcc"


def test_explicit_driver_and_sqlite_untouched():
    for url in ("postgresql+psycopg://u@db/x", "postgresql+psycopg2://u@db/x", "sqlite:///./tbcc.db"):
        assert normalize_database_url(url) == url


def test_installed_driver_matches_normalized_url():
    # Builds the dialect (imports the DBAPI) without connecting.
    engine = create_engine(normalize_database_url("postgresql://u:p@localhost:5432/tbcc"))
    assert engine.dialect.driver == "psycopg"
