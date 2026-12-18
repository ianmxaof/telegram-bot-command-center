"""Tests for scheduler_category labels."""

from types import SimpleNamespace

from app.services.scheduler_category import apply_scheduler_category, infer_scheduler_category


def test_default_bucket_when_no_category():
    assert infer_scheduler_category("Morning announcements") == "manual"
    assert infer_scheduler_category(None) == "manual"


def test_explicit_category_is_normalized():
    assert infer_scheduler_category("anything", "  Promos ") == "promos"
    assert len(infer_scheduler_category("x", "a" * 80)) == 32


def test_apply_keeps_existing_category():
    post = SimpleNamespace(name="Weekly digest", scheduler_category="digest")
    assert apply_scheduler_category(post) == "digest"
    assert post.scheduler_category == "digest"
