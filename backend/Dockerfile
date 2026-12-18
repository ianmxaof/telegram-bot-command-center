FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

# Runtime state (Telegram sessions, media, uploads) lives in /data, mounted as a volume.
RUN useradd --create-home --uid 10001 tbcc \
    && mkdir -p /data/sessions /data/media /data/media-cache /data/promo \
    && chown -R tbcc:tbcc /data /app
USER tbcc

EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
