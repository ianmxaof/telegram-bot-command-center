"""Caption snippets, watermark settings and scheduling health — the small routers the dashboard needs."""

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database.session import get_db
from app.main import app
from app.models import Base
from app.services import scheduling_health


def _client():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)

    def _db():
        db = Session()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _db
    return TestClient(app)


def test_caption_snippet_crud():
    c = _client()
    try:
        r = c.post("/caption-snippets/", json={"title": "Hello", "body": "First caption"})
        assert r.status_code == 200
        sid = r.json()["id"]
        assert c.get("/caption-snippets/").json()[0]["body"] == "First caption"
        assert c.patch(f"/caption-snippets/{sid}", json={"body": "Edited"}).json()["body"] == "Edited"
        assert c.post("/caption-snippets/bulk", json={"items": [{"body": "a"}, {"body": "b"}]}).json() == {
            "created": 2
        }
        assert c.delete(f"/caption-snippets/{sid}").json() == {"deleted": True, "id": sid}
        assert c.delete(f"/caption-snippets/{sid}").status_code == 404
    finally:
        app.dependency_overrides.clear()


def test_watermark_settings_roundtrip():
    c = _client()
    try:
        r = c.get("/watermark-settings")
        assert r.status_code == 200
        assert "effective" in r.json()
        r = c.patch("/watermark-settings", json={"text_primary": "  t.me/example  ", "opacity": 0.5})
        assert r.status_code == 200
        assert r.json()["overrides"]["text_primary"] == "telegram.me/example"
    finally:
        app.dependency_overrides.clear()


def test_scheduling_health_without_redis(monkeypatch):
    monkeypatch.setattr(scheduling_health, "_heartbeat_age_s", lambda: (False, None))
    body = TestClient(app).get("/health/scheduling").json()
    assert body["redis_up"] is False
    assert body["beat_up"] is False
    assert body["celery_post_up"] is False


def test_scheduling_health_fresh_heartbeat(monkeypatch):
    monkeypatch.setattr(scheduling_health, "_heartbeat_age_s", lambda: (True, 10.0))
    monkeypatch.setattr(scheduling_health, "_served_queues", lambda timeout_s=1.0: {"post_scheduler", "post"})
    body = TestClient(app).get("/health/scheduling").json()
    assert body["beat_up"] is True
    assert body["celery_post_up"] is True
    assert body["celery_pool_post_up"] is True


def test_promo_image_upload(tmp_path, monkeypatch):
    import io

    from PIL import Image

    monkeypatch.setenv("TBCC_PROMO_DIR", str(tmp_path))
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), (200, 30, 30)).save(buf, format="PNG")
    r = TestClient(app).post("/uploads/promo-image", files={"file": ("a.png", buf.getvalue(), "image/png")})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["url"].startswith("/static/promo/")
    assert (tmp_path / body["filename"]).is_file()


def test_promo_image_upload_rejects_garbage(tmp_path, monkeypatch):
    monkeypatch.setenv("TBCC_PROMO_DIR", str(tmp_path))
    r = TestClient(app).post("/uploads/promo-image", files={"file": ("a.png", b"not an image", "image/png")})
    assert r.status_code == 400
