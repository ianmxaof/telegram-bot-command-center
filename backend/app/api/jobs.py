from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database.session import get_db
from app.models.source import Source
from app.services.scrape_run_service import (
    cancel_scrape_run,
    create_scrape_run,
    scrape_transport_overview,
    skip_active_scrape,
)
from app.workers.scraper_worker import run_scrape

router = APIRouter()


class SkipScrapeBody(BaseModel):
    queue_next: bool = Field(True, description="After cancel, enqueue next scheduled/active source")


@router.get("/")
def list_jobs(db: Session = Depends(get_db)):
    return []


@router.get("/scrape/transport")
def scrape_transport(db: Session = Depends(get_db)):
    """Ingest transport overview: per-source phase + active runs + lock holder."""
    return scrape_transport_overview(db)


@router.post("/scrape/skip")
def scrape_skip(body: SkipScrapeBody | None = None, db: Session = Depends(get_db)):
    """Cancel current active scrape and optionally fast-forward to the next source."""
    opts = body or SkipScrapeBody()
    return skip_active_scrape(db, queue_next=bool(opts.queue_next))


@router.post("/scrape-runs/{run_id}/cancel")
def scrape_run_cancel(run_id: int, db: Session = Depends(get_db)):
    try:
        return cancel_scrape_run(db, run_id, code="user_cancelled")
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e


@router.post("/scrape/{source_id}")
def trigger_scrape(source_id: int, db: Session = Depends(get_db)):
    src = db.query(Source).filter(Source.id == source_id).first()
    if not src:
        raise HTTPException(status_code=404, detail="Source not found")
    if not src.active:
        raise HTTPException(status_code=400, detail="Source is inactive — enable Active in Sources before scraping.")
    if (src.source_type or "").strip().lower() != "telegram_channel":
        raise HTTPException(
            status_code=400,
            detail=f"Scrape only supports telegram_channel sources (this source is {src.source_type!r}).",
        )
    run = create_scrape_run(db, src, trigger="manual")
    async_result = run_scrape.delay(source_id, "manual", run.id)
    run.celery_task_id = async_result.id
    db.commit()
    return {
        "status": "scheduled",
        "source_id": source_id,
        "run_id": run.id,
        "celery_task_id": async_result.id,
    }


