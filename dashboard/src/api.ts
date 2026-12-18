import { getApiBase } from "./apiConfig";
import type { SchedulingStackHealth } from "./utils/schedulerIntervalCountdown";

/**
 * Requests go to `/api` (proxied by Vite in dev and by nginx in Docker) — see apiConfig.ts.
 * For static hosting without a proxy, set `VITE_API_BASE=https://tbcc.example.com` at build time.
 */
export { getApiBase } from "./apiConfig";

function parseSchedulingHealth(
  data: { scheduling?: Record<string, unknown> } & Record<string, unknown>
): SchedulingStackHealth & {
  focusProfile?: string;
} {
  // /health/system nests fields under scheduling; /health/scheduling/fast is flat (beat_up…).
  const s = (data.scheduling && typeof data.scheduling === "object" ? data.scheduling : data) as Record<
    string,
    unknown
  >;
  const beatRunning = Boolean(s.beat_running ?? s.beat_up);
  const celeryPostRunning = Boolean(
    s.celery_post_worker_running ?? s.celery_pool_post_up ?? s.celery_post_up
  );
  const celeryPostSchedulerRunning = Boolean(
    s.celery_post_scheduler_worker_running ?? s.celery_post_up ?? s.celery_post_worker_running
  );
  return {
    beatRunning,
    celeryPostRunning,
    celeryPostSchedulerRunning,
    schedulingPaused: Boolean(s.scheduling_paused_by_focus),
    focusProfile:
      typeof s.focus_profile === "string"
        ? s.focus_profile
        : typeof data.focus === "string"
          ? data.focus
          : undefined,
  };
}

/** Avoid infinite “Loading…” if the backend or DB never responds (default fetch has no timeout). */
const FETCH_TIMEOUT_MS = 60_000;
/** Media list can wait behind SQLite writes + many parallel thumbnail reads on the same API host. */
const MEDIA_LIST_TIMEOUT_MS = 90_000;
/** Bulk writes can wait behind SQLite + many parallel thumbnail reads — allow longer per chunk. */
const BULK_PATCH_TIMEOUT_MS = 300_000;
const BULK_MEDIA_CHUNK_SIZE = 15;
/** Status-only PATCH /media/bulk is a single fast UPDATE — large chunks reduce SQLite lock churn vs thumbnails. */
const BULK_STATUS_CHUNK_SIZE = 200;
/** Move-pool does heavier server-side work but one optimized UPDATE per chunk — larger chunks than 15 for reliability. */
const BULK_MOVE_POOL_CHUNK_SIZE = 120;
/** Yield between chunks so thumbnail / other API traffic can finish and release SQLite locks. */
const BULK_CHUNK_GAP_MS = 200;
/** Channel/topic imports run on Celery — poll until done (50–200 items can take many minutes). */
const CHANNEL_IMPORT_POLL_INTERVAL_MS = 2500;
const CHANNEL_IMPORT_MAX_WAIT_MS = 3_600_000;

export type ImportJobPollResult = {
  job_id?: string;
  job_kind?: string;
  status?: string;
  stage?: string;
  pool_id?: number;
  error?: string | null;
  poll_url?: string;
  async?: boolean;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  /** Forum-topic imports echo the topic they ran against. */
  topic_title?: string;
  message_thread_id?: number;
};

const IMPORT_JOB_TERMINAL = new Set(["done", "failed", "skipped", "cancelled"]);

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTimedOutFetchError(e: unknown): boolean {
  if (e instanceof DOMException && (e.name === "AbortError" || e.name === "TimeoutError")) return true;
  if (e instanceof Error && e.name === "TimeoutError") return true;
  return false;
}

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

type ApiFetchOptions = RequestInit & { timeoutMs?: number };

/** FastAPI returns `{ "detail": "..." }` or validation arrays — avoid raw JSON in UI. */
function parseFastApiErrorBody(text: string): string {
  const raw = text.trim();
  if (!raw) return "Request failed";
  try {
    const j = JSON.parse(raw) as {
      detail?: string | Array<{ msg?: string } | string>;
    };
    if (typeof j.detail === "string") return j.detail;
    if (Array.isArray(j.detail)) {
      const parts = j.detail
        .map((x) => (typeof x === "object" && x && "msg" in x ? String((x as { msg: string }).msg) : String(x)))
        .filter(Boolean);
      if (parts.length) return parts.join("; ");
    }
  } catch {
    /* not JSON */
  }
  return raw.length > 500 ? raw.slice(0, 500) + "…" : raw;
}

async function fetchApi<T>(path: string, options?: ApiFetchOptions): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const { timeoutMs: _omit, ...fetchInit } = options ?? {};
  const isFormDataBody = typeof FormData !== "undefined" && fetchInit.body instanceof FormData;
  const mergedHeaders = isFormDataBody
    ? { ...(fetchInit.headers ?? {}) }
    : { "Content-Type": "application/json", ...(fetchInit.headers ?? {}) };
  let res: Response;
  try {
    res = await fetch(`${getApiBase()}${path}`, {
      ...fetchInit,
      signal: fetchInit.signal ?? timeoutSignal(timeoutMs),
      headers: mergedHeaders,
    });
  } catch (e) {
    const msg = isTimedOutFetchError(e)
      ? `Request timed out after ${timeoutMs / 1000}s. Is the API up (port 8000) and the database reachable? If you bulk-approved many items, try again once thumbnails finish loading, or approve in smaller groups.`
      : e instanceof TypeError && e.message === "Failed to fetch"
        ? "Cannot reach backend. Start the API (port 8000) and use `npm run dev`, or set VITE_API_BASE for static builds."
        : String(e);
    throw new Error(msg);
  }
  if (!res.ok) throw new Error(parseFastApiErrorBody(await res.text()));
  return res.json();
}

/** Many TBCC endpoints return HTTP 200 with `{ "error": "..." }` — treat as failure for mutations. */
function throwIfBodyError<T extends object>(data: T): T {
  if (data && typeof data === "object" && "error" in data && (data as { error?: unknown }).error) {
    throw new Error(String((data as { error: unknown }).error));
  }
  return data;
}

export const api = {
  health: () => fetchApi<{ status: string }>("/health"),
  healthDb: () =>
    fetchApi<{ status?: string; database?: string; error?: string; detail?: string }>("/health/db"),

  healthScheduling: async () =>
    parseSchedulingHealth(await fetchApi<Record<string, unknown>>("/health/scheduling")),

  media: {
    list: (
      statusOrOpts?: string | { status?: string; pool_id?: number; tag?: string; tag_slug?: string; sort?: "newest" | "recommended"; target_pool_id?: number }
    ) => {
      const opts = typeof statusOrOpts === "string" ? { status: statusOrOpts } : statusOrOpts;
      const params = new URLSearchParams();
      if (opts?.status) params.set("status", opts.status);
      if (opts?.pool_id != null) params.set("pool_id", String(opts.pool_id));
      if (opts?.tag) params.set("tag", opts.tag);
      if (opts?.tag_slug) params.set("tag_slug", opts.tag_slug);
      if (opts?.sort) params.set("sort", opts.sort);
      if (opts?.target_pool_id != null) params.set("target_pool_id", String(opts.target_pool_id));
      const q = params.toString();
      return fetchApi<Array<Record<string, unknown>>>(q ? `/media/?${q}` : "/media/", {
        timeoutMs: MEDIA_LIST_TIMEOUT_MS,
      });
    },
    /** Paginated pool gallery — isolated from main library list (minimal rows, cursor). */
    listGalleryPage: (opts: {
      pool_id: number;
      status?: string;
      limit?: number;
      before_id?: number;
    }) => {
      const params = new URLSearchParams();
      params.set("pool_id", String(opts.pool_id));
      params.set("fields", "minimal");
      if (opts.status) params.set("status", opts.status);
      if (opts.limit != null) params.set("limit", String(opts.limit));
      if (opts.before_id != null && opts.before_id > 0) params.set("before_id", String(opts.before_id));
      return fetchApi<Array<{ id: number; media_type?: string; status?: string; pool_id?: number; content_tier?: string }>>(
        `/media/?${params.toString()}`,
        { timeoutMs: 45_000 }
      );
    },
    pendingSummary: () =>
      fetchApi<{
        total_pending: number;
        total_queue: number;
        pools: Array<{ pool_id: number; pool_name: string; pending: number; queue_total: number }>;
      }>("/media/pending-summary"),
    get: async (mediaId: number) =>
      throwIfBodyError(await fetchApi<Record<string, unknown>>(`/media/${mediaId}`)),
    updateStatus: async (mediaId: number, status: string) =>
      throwIfBodyError(
        await fetchApi<Record<string, unknown>>(`/media/${mediaId}`, {
          method: "PATCH",
          body: JSON.stringify({ status }),
        })
      ),
    patch: async (mediaId: number, body: { status?: string; tags?: string; pool_id?: number; source_channel?: string | null }) =>
      throwIfBodyError(
        await fetchApi<Record<string, unknown>>(`/media/${mediaId}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        })
      ),
    /** Remove media row from TBCC (Telegram copy in Saved Messages is unchanged). */
    delete: (mediaId: number) => fetchApi<{ deleted: number }>(`/media/${mediaId}`, { method: "DELETE" }),
    updateStatusBulk: async (ids: number[], status: string) => {
      if (ids.length === 0) return { updated: 0 };
      let total = 0;
      for (let i = 0; i < ids.length; i += BULK_STATUS_CHUNK_SIZE) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, BULK_CHUNK_GAP_MS));
        }
        const slice = ids.slice(i, i + BULK_STATUS_CHUNK_SIZE);
        const r = await fetchApi<{ updated: number; error?: string }>(`/media/bulk`, {
          method: "PATCH",
          body: JSON.stringify({ ids: slice, status }),
          timeoutMs: BULK_PATCH_TIMEOUT_MS,
        });
        if (r.error) throw new Error(r.error);
        total += r.updated;
      }
      if (total === 0) {
        throw new Error("No media rows were updated (invalid ids or status, or database error).");
      }
      return { updated: total };
    },
    bulkMovePool: async (ids: number[], poolId: number) => {
      const unique = [...new Set(ids.map((n) => Number(n)).filter((n) => Number.isFinite(n)))];
      if (unique.length === 0) return { updated: 0, skipped_duplicate_in_target_pool: 0 };
      let updated = 0;
      let skipped = 0;
      for (let i = 0; i < unique.length; i += BULK_MOVE_POOL_CHUNK_SIZE) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, BULK_CHUNK_GAP_MS));
        }
        const slice = unique.slice(i, i + BULK_MOVE_POOL_CHUNK_SIZE);
        const r = await fetchApi<{
          updated: number;
          error?: string | null;
          skipped_duplicate_in_target_pool?: number;
        }>(`/media/bulk/move-pool`, {
          method: "PATCH",
          body: JSON.stringify({ ids: slice, pool_id: poolId }),
          timeoutMs: BULK_PATCH_TIMEOUT_MS,
        });
        if (r.error) throw new Error(r.error);
        updated += r.updated;
        skipped += r.skipped_duplicate_in_target_pool ?? 0;
      }
      return { updated, skipped_duplicate_in_target_pool: skipped };
    },
    bulkSetTags: async (ids: number[], tags: string) => {
      if (ids.length === 0) return { updated: 0 };
      let total = 0;
      for (let i = 0; i < ids.length; i += BULK_MEDIA_CHUNK_SIZE) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, BULK_CHUNK_GAP_MS));
        }
        const slice = ids.slice(i, i + BULK_MEDIA_CHUNK_SIZE);
        const r = await fetchApi<{ updated: number; error?: string }>(`/media/bulk/tags`, {
          method: "PATCH",
          body: JSON.stringify({ ids: slice, tags }),
          timeoutMs: BULK_PATCH_TIMEOUT_MS,
        });
        if (r.error) throw new Error(r.error);
        total += r.updated;
      }
      return { updated: total };
    },

    thumbnailUrl: (id: number, opts?: { cacheOnly?: boolean }) => {
      const base = `${getApiBase()}/media/${id}/thumbnail`;
      if (opts?.cacheOnly) return `${base}?cache_only=1`;
      return base;
    },
    warmThumbnails: (ids: number[]) =>
      fetchApi<{ queued: number; already_cached: number }>(`/media/thumbnails/warm`, {
        method: "POST",
        body: JSON.stringify({ ids }),
      }),
    /** Full bytes (Telegram download or URL proxy) — use in lightbox / video src. */
    fileUrl: (id: number) => `${getApiBase()}/media/${id}/file`,
  },
  tags: {
    list: () =>
      fetchApi<Array<{ id: number; slug: string; name: string; category: string | null; usage_count: number }>>(
        "/tags"
      ),
    create: (body: { name: string; slug?: string; category?: string }) =>
      fetchApi<Record<string, unknown>>("/tags", { method: "POST", body: JSON.stringify(body) }),
    reapplyRules: (mediaId: number) =>
      fetchApi<{ ok?: boolean; applied?: string[]; error?: string }>(
        `/tags/media/${mediaId}/reapply-rules`,
        { method: "POST", body: "{}" }
      ),
  },
  captionSnippets: {
    list: () => fetchApi<Array<{ id: number; title: string | null; body: string }>>("/caption-snippets/"),
    create: (body: { title?: string | null; body: string }) =>
      fetchApi<{ id: number; title: string | null; body: string }>("/caption-snippets/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    bulk: (body: { items: Array<{ title?: string | null; body: string }> }) =>
      fetchApi<{ created: number }>("/caption-snippets/bulk", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    delete: (id: number) =>
      fetchApi<{ deleted: boolean; id: number }>(`/caption-snippets/${id}`, { method: "DELETE" }),
    patch: (id: number, body: { title?: string | null; body?: string }) =>
      fetchApi<{ id: number; title: string | null; body: string }>(`/caption-snippets/${id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
  },

  pools: {
    list: () => fetchApi<Array<Record<string, unknown>>>("/pools"),
    create: (body: {
      name: string;
      channel_id: number;
      album_size?: number;
      interval_minutes?: number;
      auto_post_enabled?: boolean;
      randomize_queue?: boolean;
      route_match_tag_slugs?: string | null;
      route_content_tiers?: string | null;
      route_priority?: number;
    }) => fetchApi<Record<string, unknown>>("/pools", { method: "POST", body: JSON.stringify(body) }),
    update: (
      id: number,
      body: Partial<{
        name: string;
        channel_id: number;
        album_size: number;
        interval_minutes: number;
        auto_post_enabled: boolean;
        randomize_queue: boolean;
        route_match_tag_slugs: string | null;
        route_content_tiers: string | null;
        route_priority: number;
      }>
    ) =>
      fetchApi<Record<string, unknown>>(`/pools/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    deletePool: (id: number) =>
      fetchApi<{ deleted: number }>(`/pools/${id}`, { method: "DELETE" }),
    suggestAlbum: (
      poolId: number,
      opts?: { seed_media_id?: number; limit?: number; status?: string }
    ) => {
      const q = new URLSearchParams();
      if (opts?.seed_media_id != null) q.set("seed_media_id", String(opts.seed_media_id));
      if (opts?.limit != null) q.set("limit", String(opts.limit));
      if (opts?.status) q.set("status", opts.status);
      const qs = q.toString();
      return fetchApi<{ pool_id: number; media_ids: number[]; seed_media_id?: number | null; error?: string }>(
        `/pools/${poolId}/suggest-album${qs ? `?${qs}` : ""}`
      );
    },
  },

  import: {
    bytes: async (
      file: File,
      poolId: number,
      source?: string,
      opts?: {
        savedOnly?: boolean;
        caption?: string;
        /** Bypass Celery fast-import queue (dashboard uploads). */
        sync?: boolean;
        skipWatermark?: boolean;
      }
    ) => {
      const form = new FormData();
      form.append("file", file);
      form.append("pool_id", String(poolId));
      form.append("saved_only", opts?.savedOnly ? "true" : "false");
      form.append("source", source || "dashboard:upload");
      if (opts?.sync) form.append("sync", "true");
      if (opts?.caption?.trim()) form.append("caption", opts.caption.trim());
      if (opts?.skipWatermark) form.append("skip_watermark", "true");
      let res: Response;
      try {
        res = await fetch(`${getApiBase()}/import/bytes`, { method: "POST", body: form });
      } catch (e) {
        const msg =
          e instanceof TypeError && e.message === "Failed to fetch"
            ? "Cannot reach backend. Is it running on http://localhost:8000?"
            : String(e);
        throw new Error(msg);
      }
      const text = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        throw new Error(text || res.statusText);
      }
      if (!res.ok) throw new Error(String(data.error || text || res.statusText));
      if (data.error) throw new Error(String(data.error));
      return data;
    },
    /** Multiple files → Saved Messages as Telegram albums (≤10 per album). No Media Library rows. */
    savedBatch: async (files: File[], caption?: string) => {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      if (caption?.trim()) form.append("caption", caption.trim());
      let res: Response;
      try {
        res = await fetch(`${getApiBase()}/import/saved-batch`, { method: "POST", body: form });
      } catch (e) {
        const msg =
          e instanceof TypeError && e.message === "Failed to fetch"
            ? "Cannot reach backend. Is it running on http://localhost:8000?"
            : String(e);
        throw new Error(msg);
      }
      const text = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        throw new Error(text || res.statusText);
      }
      if (!res.ok) throw new Error(String(data.error || text || res.statusText));
      if (data.error) throw new Error(String(data.error));
      return data;
    },
    /** Index existing media in Telegram Saved Messages into a pool (admin Telethon session). */
    fromSaved: (
      poolId: number,
      limit?: number,
      options?: { applyWatermark?: boolean; watermark?: Record<string, unknown> }
    ) =>
      fetchApi<{
        status?: string;
        indexed?: number;
        skipped_duplicates_or_unsupported?: number;
        messages_scanned?: number;
        watermarked?: boolean;
        error?: string;
      }>("/import/from-saved", {
        method: "POST",
        body: JSON.stringify({
          pool_id: poolId,
          limit: limit ?? 50,
          apply_watermark: options?.applyWatermark === true,
          watermark: options?.watermark,
        }),
      }),
    getImportJob: (jobId: string) =>
      fetchApi<ImportJobPollResult>(`/import/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 20_000 }),
    pollImportJob: async (
      jobId: string,
      options?: { onUpdate?: (job: ImportJobPollResult) => void; maxWaitMs?: number; intervalMs?: number }
    ): Promise<ImportJobPollResult> => {
      const deadline = Date.now() + (options?.maxWaitMs ?? CHANNEL_IMPORT_MAX_WAIT_MS);
      const interval = options?.intervalMs ?? CHANNEL_IMPORT_POLL_INTERVAL_MS;
      for (;;) {
        const job = await api.import.getImportJob(jobId);
        options?.onUpdate?.(job);
        if (job.error === "not_found") {
          throw new Error("Import job not found (server restarted?)");
        }
        const status = String(job.status || "");
        if (IMPORT_JOB_TERMINAL.has(status)) {
          if (status === "failed" && job.error) throw new Error(String(job.error));
          if (status === "cancelled") throw new Error(job.error ? String(job.error) : "Import cancelled");
          return job;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            "Import still running after 60 minutes. Check Celery (telegram queue) and GET /import/jobs/" + jobId
          );
        }
        await sleepMs(interval);
      }
    },
    /** Import from a Telegram channel/group (admin session must have access). Queued on Celery by default. */
    fromChannel: (body: {
      pool_id: number;
      channel: string;
      limit?: number;
      media_types?: "both" | "photos" | "videos";
      message_thread_id?: number | null;
      topic_title?: string;
      apply_watermark?: boolean;
    }) =>
      fetchApi<
        ImportJobPollResult & {
          status?: string;
          stored?: number;
          skipped_duplicate?: number;
          skipped_media_type?: number;
          skipped_no_media?: number;
          messages_scanned?: number;
          message_thread_id?: number | null;
          error?: string;
        }
      >("/import/from-channel", {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 30_000,
      }),
    forumTopicsForChannel: (channel: string) =>
      fetchApi<{ topics: Array<{ id: number; title: string }>; error?: string | null }>(
        `/import/forum-topics?${new URLSearchParams({ channel: channel.trim() })}`
      ),
    fromChannelBatch: (body: {
      channel: string;
      limit?: number;
      media_types?: "both" | "photos" | "videos";
      apply_watermark?: boolean;
      imports: Array<{
        message_thread_id: number;
        pool_id: number;
        topic_title?: string;
        limit?: number;
        media_types?: "both" | "photos" | "videos";
      }>;
    }) =>
      fetchApi<{
        status?: string;
        async?: boolean;
        jobs?: ImportJobPollResult[];
        results?: Array<Record<string, unknown>>;
        error?: string;
      }>("/import/from-channel-batch", {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 60_000,
      }),

    /** Crop / blur + watermark preview (curate lightbox). Returns processed blob. */
    processBytes: async (
      file: Blob,
      opts: {
        mediaType?: string;
        crop?: Record<string, unknown>;
        watermark?: Record<string, unknown>;
        skipWatermark?: boolean;
        filename?: string;
      }
    ) => {
      const form = new FormData();
      form.append("file", file, opts.filename || "media.jpg");
      form.append("media_type", opts.mediaType || "photo");
      if (opts.crop) form.append("crop_json", JSON.stringify(opts.crop));
      if (opts.watermark) form.append("watermark_json", JSON.stringify(opts.watermark));
      if (opts.skipWatermark) form.append("skip_watermark", "true");
      let res: Response;
      try {
        res = await fetch(`${getApiBase()}/import/process-bytes`, { method: "POST", body: form });
      } catch (e) {
        throw new Error(e instanceof TypeError ? "Cannot reach backend." : String(e));
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || res.statusText);
      }
      return res.blob();
    },
  },
  sources: {
    list: () => fetchApi<Array<Record<string, unknown>>>("/sources"),
    get: (id: number) => fetchApi<Record<string, unknown>>(`/sources/${id}`),
    listScrapeRuns: (limit = 8) =>
      fetchApi<Array<Record<string, unknown>>>(`/sources/scrape-runs/latest?limit=${limit}`),
    listChannelIntel: (params?: { forward_enabled?: boolean; pool_key?: string; limit?: number }) => {
      const q = new URLSearchParams();
      if (params?.forward_enabled != null) q.set("forward_enabled", String(params.forward_enabled));
      if (params?.pool_key) q.set("pool_key", params.pool_key);
      q.set("limit", String(params?.limit ?? 200));
      return fetchApi<Array<Record<string, unknown>>>(`/sources/channel-intel?${q.toString()}`);
    },
    listSourceScrapeRuns: (sourceId: number, limit = 20) =>
      fetchApi<Array<Record<string, unknown>>>(`/sources/${sourceId}/scrape-runs?limit=${limit}`),
    create: (body: {
      name: string;
      source_type?: string;
      identifier: string;
      pool_id: number;
      active?: boolean;
      schedule_cron?: string | null;
      schedule_enabled?: boolean;
      media_types?: "both" | "photos" | "videos";
      max_messages_per_run?: number;
    }) => fetchApi<Record<string, unknown>>("/sources", { method: "POST", body: JSON.stringify(body) }),
    update: async (
      id: number,
      body: Partial<{
        name: string;
        source_type: string;
        identifier: string;
        pool_id: number;
        active: boolean;
        schedule_cron: string | null;
        schedule_enabled: boolean;
        media_types: "both" | "photos" | "videos";
        max_messages_per_run: number;
      }>
    ) => {
      const payload = JSON.stringify(body);
      try {
        return await fetchApi<Record<string, unknown>>(`/sources/${id}`, {
          method: "PATCH",
          body: payload,
        });
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (!/method not allowed/i.test(msg)) throw e;
        return fetchApi<Record<string, unknown>>(`/sources/${id}/update`, {
          method: "POST",
          body: payload,
        });
      }
    },
    delete: async (id: number) => {
      try {
        return await fetchApi<{ deleted: boolean; id: number }>(`/sources/${id}`, { method: "DELETE" });
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (!/method not allowed/i.test(msg)) throw e;
        return fetchApi<{ deleted: boolean; id: number }>(`/sources/${id}/delete`, { method: "POST" });
      }
    },
    scraperAuthStatus: () => fetchApi<Record<string, unknown>>("/sources/scraper-auth/status"),
    scraperAuthPhone: (phone: string) =>
      fetchApi<Record<string, unknown>>("/sources/scraper-auth/phone", {
        method: "POST",
        body: JSON.stringify({ phone }),
      }),
    scraperAuthCode: (code: string) =>
      fetchApi<Record<string, unknown>>("/sources/scraper-auth/code", {
        method: "POST",
        body: JSON.stringify({ code }),
      }),
    scraperAuthPassword: (password: string) =>
      fetchApi<Record<string, unknown>>("/sources/scraper-auth/password", {
        method: "POST",
        body: JSON.stringify({ password }),
      }),
    scraperAuthCancel: () =>
      fetchApi<Record<string, unknown>>("/sources/scraper-auth/cancel", { method: "POST" }),
  },
  channels: {
    list: () => fetchApi<Array<Record<string, unknown>>>("/channels"),
    create: (body: { name: string; identifier: string; invite_link?: string }) =>
      fetchApi<Record<string, unknown>>("/channels", { method: "POST", body: JSON.stringify(body) }),
    update: (
      id: number,
      body: Partial<{ name: string; identifier: string; invite_link: string | null; webhook_url: string | null }>
    ) => fetchApi<Record<string, unknown>>(`/channels/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    deleteChannel: (id: number) =>
      fetchApi<{ deleted: number; pools_removed: number[] }>(`/channels/${id}`, { method: "DELETE" }),
    /** Forum-enabled supergroups only — topic `id` is message_thread_id for scheduled posts */
    forumTopics: (channelId: number) =>
      fetchApi<{ topics: Array<{ id: number; title: string }>; error?: string | null }>(
        `/channels/${channelId}/forum-topics`
      ),
    /** Pin or unpin by Telegram message id in that channel (admin session needs pin rights). */
    pinMessage: async (channelId: number, body: { message_id: number; unpin?: boolean }) =>
      throwIfBodyError(
        await fetchApi<{ ok?: boolean; error?: string | null }>(`/channels/${channelId}/pin-message`, {
          method: "POST",
          body: JSON.stringify(body),
        })
      ),
    /** Rotate channel invite with optional join-request gate, limits, and expiry. */
    rotateInvite: async (
      channelId: number,
      body?: {
        request_needed?: boolean;
        usage_limit?: number | null;
        expire_hours?: number | null;
        title?: string | null;
        revoke_previous?: boolean;
      }
    ) =>
      throwIfBodyError(
        await fetchApi<{
          ok?: boolean;
          error?: string | null;
          invite_link?: string;
          revoked_previous?: boolean;
          revoke_error?: string | null;
        }>(`/channels/${channelId}/rotate-invite`, {
          method: "POST",
          body: JSON.stringify(body ?? {}),
        })
      ),
  },

  forum: {
    postAlbum: (body: {
      channel_id: number;
      message_thread_id?: number | null;
      media_ids: number[];
      caption?: string;
      buttons?: Array<{ text: string; url: string }>;
      mark_posted?: boolean;
      send_silent?: boolean;
    }) =>
      fetchApi<{ ok?: boolean; error?: string; errors?: string[]; sent_chunks?: number }>("/forum/post-album", {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 300_000,
      }),
  },
  uploads: {
    promoImage: (file: File) => {
      const fd = new FormData();
      fd.append("file", file);
      return fetchApi<{ ok: boolean; filename: string; url: string }>("/uploads/promo-image", {
        method: "POST",
        body: fd,
      });
    },
  },
  watermarkSettings: {
    get: () =>
      fetchApi<{
        effective: Record<string, unknown>;
        overrides: Record<string, unknown>;
      }>("/watermark-settings"),
    patch: (body: {
      enabled?: boolean | null;
      text_primary?: string | null;
      text_secondary?: string | null;
      text_tertiary?: string | null;
      opacity?: number | null;
      color?: string | null;
      strip_previous?: boolean | null;
      apply_on_saved_import?: boolean | null;
      apply_on_album_composer?: boolean | null;
    }) =>
      fetchApi<{ ok: boolean; effective: Record<string, unknown>; overrides: Record<string, unknown> }>(
        "/watermark-settings",
        { method: "PATCH", body: JSON.stringify(body) }
      ),
  },

  jobs: {
    scrapeTransport: () =>
      fetchApi<{
        lock_holder_run_id?: number | null;
        active_runs?: Array<Record<string, unknown>>;
        counts: {
          total: number;
          running: number;
          queued: number;
          stalled: number;
          error: number;
          paused: number;
          idle: number;
          autonomous: number;
        };
        sources: Array<Record<string, unknown>>;
      }>("/jobs/scrape/transport"),
    skipScrape: (queueNext = true) =>
      fetchApi<{
        ok: boolean;
        cancelled?: Record<string, unknown> | null;
        queued_next?: { source_id: number; source_name?: string; run_id: number; celery_task_id?: string } | null;
      }>("/jobs/scrape/skip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queue_next: queueNext }),
      }),
    cancelScrapeRun: (runId: number) =>
      fetchApi<{ ok: boolean; run_id: number; status: string }>(`/jobs/scrape-runs/${runId}/cancel`, {
        method: "POST",
      }),
    triggerScrape: (sourceId: number) =>
      fetchApi<{ status: string; run_id: number; celery_task_id?: string }>(`/jobs/scrape/${sourceId}`, {
        method: "POST",
      }),

  },
   scheduledPosts: {
    list: () => fetchApi<Array<Record<string, unknown>>>("/scheduled-posts"),
    create: (body: {
      name?: string;
      channel_id?: number;
      /** Multi-channel campaign: one scheduler row per id (same caption/pool/interval). */
      channel_ids?: number[];
      /** Telegram forum topic id; omit for main chat */
      message_thread_id?: number | null;
      content: string;
      scheduled_at?: string;
      interval_minutes?: number;
      media_ids?: number[];
      pool_id?: number | null;
      pool_collective_random?: boolean;
      buttons?: Array<{ text: string; url: string }>;
      album_size?: number;
      pool_randomize?: boolean;
      pool_only_mode?: boolean;
      /** 2+ strings: captions rotate each run (e.g. hourly A, B, A, …) */
      content_variations?: string[];
      /** Uploaded images (/static/promo/…) via POST /uploads/promo-image; not in the Media Library */
      attachment_urls?: string[];
      /** Per-caption albums: { attachment_urls?: string[]; media_ids?: number[] }[] */
      album_variants?: Array<{ attachment_urls?: string[]; media_ids?: number[] }>;
      album_order_mode?: "static" | "shuffle" | "carousel";
      send_silent?: boolean;
      pin_after_send?: boolean;
      /** Multi-channel: each run posts to one random channel from channel_ids. */
      campaign_random_channel?: boolean;
    }) =>
      fetchApi<{ posts: Array<Record<string, unknown>>; campaign_group_id: string | null }>(
        "/scheduled-posts",
        { method: "POST", body: JSON.stringify(body) }
      ),
    update: (
      id: number,
      body: Partial<{
        name?: string;
        channel_id: number;
        /** Omit to leave unchanged; `null` = main chat */
        message_thread_id?: number | null;
        content: string;
        scheduled_at?: string | null;
        interval_minutes?: number | null;
        media_ids?: number[];
        pool_id?: number | null;
        pool_collective_random?: boolean | null;
        buttons?: Array<{ text: string; url: string }>;
        album_size?: number | null;
        pool_randomize?: boolean | null;
        pool_only_mode?: boolean | null;
        content_variations?: string[] | null;
        attachment_urls?: string[] | null;
        album_variants?: Array<{ attachment_urls?: string[]; media_ids?: number[] }> | null;
        album_order_mode?: "static" | "shuffle" | "carousel" | null;
        send_silent?: boolean | null;
        pin_after_send?: boolean | null;
        clear_auto_pause?: boolean;
        campaign_random_channel?: boolean | null;
      }>
    ) =>
      fetchApi<Record<string, unknown>>(`/scheduled-posts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    delete: (id: number) =>
      fetchApi<{ deleted?: number; deleted_campaign?: string }>(`/scheduled-posts/${id}`, { method: "DELETE" }),
    trigger: async (id: number, options?: { reshuffle?: boolean }) =>
      throwIfBodyError(
        await fetchApi<{
          status: string;
          post_id?: number;
          campaign_group_id?: string | null;
          reshuffle?: boolean;
          error?: string;
        }>(
          `/scheduled-posts/${id}/trigger${options?.reshuffle ? "?reshuffle=true" : ""}`,
          { method: "POST" }
        )
      ),
  },

};
