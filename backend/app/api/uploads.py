"""Image uploads for scheduled-post album slots, served back from /static/promo/<file>."""

from __future__ import annotations

import os
import uuid

from fastapi import APIRouter, File, HTTPException, UploadFile

from app.services.promo_image_convert import normalize_promo_image_bytes
from app.services.promo_storage import MAX_PROMO_IMAGE_BYTES, ensure_promo_dir

router = APIRouter()


def _public_base_url() -> str:
    """Optional absolute prefix (e.g. https://tbcc.example.com). Empty = same-origin relative URL.

    Scheduled sends read the file from disk, so a relative URL is enough for posting.
    """
    return (os.getenv("TBCC_PUBLIC_BASE_URL") or "").strip().rstrip("/")


@router.post("/promo-image")
async def upload_promo_image(file: UploadFile = File(...)):
    """Normalize one image (JPEG/PNG, oriented, resized if huge) and store it under the promo dir."""
    raw = await file.read()
    if len(raw) > MAX_PROMO_IMAGE_BYTES:
        raise HTTPException(
            status_code=400, detail=f"Image too large (max {MAX_PROMO_IMAGE_BYTES // (1024 * 1024)} MB)"
        )
    try:
        raw_out, ext = normalize_promo_image_bytes(raw)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"Could not read or convert image: {e}") from e
    name = f"{uuid.uuid4().hex}{ext}"
    try:
        (ensure_promo_dir() / name).write_bytes(raw_out)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"Could not write upload ({e!s}); check TBCC_PROMO_DIR") from e
    return {"ok": True, "filename": name, "url": f"{_public_base_url()}/static/promo/{name}"}
