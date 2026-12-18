import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { api, type ImportJobPollResult } from "../api";
import { useEffect, useMemo, useRef, useState } from "react";
import { canPreviewInGallery, MediaGalleryModal } from "../components/MediaGalleryModal";
import { MediaThumbnailCell } from "../components/MediaThumbnailCell";
import { ContentPools } from "./ContentPools";
import { InfoDisclosure } from "../components/InfoDisclosure";
import { TagCatalogCombobox } from "../components/TagCatalogCombobox";
import {
  SilentTelegramSendOption,
  readSendSilentPreference,
  writeSendSilentPreference,
} from "../components/SilentTelegramSendOption";
import { suggestPoolIdForTopicTitle } from "../utils/suggestPoolForTopic";
import { WatermarkControls } from "../components/WatermarkControls";
import { ApprovalQueueCounter } from "../components/ApprovalQueueCounter";

type MediaRow = Record<string, unknown>;

/** Large hit target for list-view row selection (replaces tiny native checkboxes). */
function MediaRowSelectionControl({
  selected,
  title,
  onPointer,
}: {
  selected: boolean;
  title: string;
  onPointer: (e: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      data-media-selection="1"
      className={`flex h-full min-h-[3.25rem] w-full items-center justify-center border-r border-slate-600/60 transition-colors ${
        selected ? "bg-cyan-900/45 hover:bg-cyan-900/55" : "bg-slate-800/40 hover:bg-slate-700/55"
      }`}
      aria-pressed={selected}
      aria-label={selected ? "Deselect row" : "Select row"}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        onPointer(e);
      }}
      onContextMenu={(e) => {
        e.stopPropagation();
        onPointer(e);
        e.preventDefault();
      }}
    >
      <span
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded border-2 shadow-sm ${
          selected ? "border-cyan-300 bg-cyan-600 text-white" : "border-slate-400 bg-slate-900/90 text-transparent"
        }`}
        aria-hidden
      >
        {selected ? (
          <svg viewBox="0 0 12 12" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M2 6l3 3 5-6" />
          </svg>
        ) : null}
      </span>
    </button>
  );
}

export function MediaLibrary() {
  const FAST_REBUILD_STORAGE_KEY = "tbcc.fastRebuildMode";
  const [searchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState<string | undefined>("pending");
  /** 0 = all pools (API omits pool_id). Backend always supported this; the UI did not until now. */
  const [poolFilterId, setPoolFilterId] = useState(0);
  const [tagFilter, setTagFilter] = useState("");
  const [tagSlugFilter, setTagSlugFilter] = useState("");
  const [sortMode, setSortMode] = useState<"newest" | "recommended">("newest");
  const [recommendPoolId, setRecommendPoolId] = useState<number>(0);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [suiteIndex, setSuiteIndex] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [gridCols, setGridCols] = useState<3 | 5 | 8>(5);
  const [fastRebuildMode, setFastRebuildMode] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(FAST_REBUILD_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [bulkPoolId, setBulkPoolId] = useState<number>(0);
  const [bulkTagsText, setBulkTagsText] = useState("");
  const queryClient = useQueryClient();

  useEffect(() => {
    try {
      window.localStorage.setItem(FAST_REBUILD_STORAGE_KEY, fastRebuildMode ? "1" : "0");
    } catch {
      // Ignore storage failures (private mode / blocked storage).
    }
  }, [fastRebuildMode]);

  useEffect(() => {
    const status = searchParams.get("status");
    const poolRaw = searchParams.get("pool_id");
    if (status) setStatusFilter(status);
    if (poolRaw != null && poolRaw !== "") {
      const n = Number(poolRaw);
      if (Number.isFinite(n) && n > 0) setPoolFilterId(n);
    }
  }, [searchParams]);

  const { data: media = [], isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["media", statusFilter, poolFilterId, tagFilter, tagSlugFilter, sortMode, recommendPoolId],
    queryFn: () => {
      const modelPoolForSort =
        poolFilterId > 0 ? poolFilterId : recommendPoolId > 0 ? recommendPoolId : undefined;
      return api.media.list({
        status: statusFilter,
        ...(poolFilterId > 0 ? { pool_id: poolFilterId } : {}),
        ...(tagFilter.trim() ? { tag: tagFilter.trim() } : {}),
        ...(tagSlugFilter.trim() ? { tag_slug: tagSlugFilter.trim() } : {}),
        ...(sortMode === "recommended" && modelPoolForSort
          ? { sort: "recommended" as const, target_pool_id: modelPoolForSort }
          : {}),
      });
    },
  });
  const { data: tagList = [] } = useQuery({
    queryKey: ["tags"],
    queryFn: () => api.tags.list(),
  });
  const { data: pools = [] } = useQuery({
    queryKey: ["pools"],
    queryFn: () => api.pools.list(),
  });

  const poolMap = Object.fromEntries(
    (pools as Array<Record<string, unknown>>).map((p) => [String(p.id), String(p.name ?? p.id)])
  );
  const [savedImportPool, setSavedImportPool] = useState(1);
  const [savedImportLimit, setSavedImportLimit] = useState(50);
  const [savedImportApplyWatermark, setSavedImportApplyWatermark] = useState(false);
  const [channelImportApplyWatermark, setChannelImportApplyWatermark] = useState(false);
  const [uploadApplyWatermark, setUploadApplyWatermark] = useState(true);
  const [channelImportPool, setChannelImportPool] = useState(1);
  /** Registered channel row id; -1 = manual identifier fallback */
  const [channelImportChannelId, setChannelImportChannelId] = useState(0);
  const [channelImportCustomIdentifier, setChannelImportCustomIdentifier] = useState("");
  const [channelImportLimit, setChannelImportLimit] = useState(50);
  const [channelImportMediaTypes, setChannelImportMediaTypes] = useState<"both" | "photos" | "videos">("both");
  const [channelImportTopicId, setChannelImportTopicId] = useState<number | null>(null);
  const [channelImportTopics, setChannelImportTopics] = useState<Array<{ id: number; title: string }>>([]);
  const [channelImportTopicsError, setChannelImportTopicsError] = useState<string | null>(null);
  /** topic id → pool id for batch import from forum subtopics */
  const [channelTopicPoolMap, setChannelTopicPoolMap] = useState<Record<string, number>>({});
  const [channelTopicBatchSelected, setChannelTopicBatchSelected] = useState<Record<string, boolean>>({});
  /** While a background channel import is running (Celery + poll). */
  const [channelImportStatus, setChannelImportStatus] = useState<string | null>(null);
  /** one = pick subtopic + pool; batch = checkbox map table */
  const [channelImportMode, setChannelImportMode] = useState<"one" | "batch">("one");

  function summarizeChannelImportResult(data: Record<string, unknown> | undefined): {
    stored: number;
    skipped_duplicate: number;
    skipped_media_type: number;
    messages_scanned: number;
  } {
    const result =
      data?.result && typeof data.result === "object"
        ? (data.result as Record<string, unknown>)
        : data;
    return {
      stored: Number(result?.stored ?? 0),
      skipped_duplicate: Number(result?.skipped_duplicate ?? 0),
      skipped_media_type: Number(result?.skipped_media_type ?? 0),
      messages_scanned: Number(result?.messages_scanned ?? 0),
    };
  }

  async function waitForChannelImportJob(
    jobId: string,
    label: string
  ): Promise<ImportJobPollResult> {
    return api.import.pollImportJob(jobId, {
      onUpdate: (j) => {
        const st = j.status === "processing" ? "importing" : j.status || "queued";
        setChannelImportStatus(`${label}: ${st}… (background — large batches can take 10+ min)`);
      },
    });
  }

  const [uploadPoolId, setUploadPoolId] = useState(1);
  /** pool-only: TBCC pool only; channel: import then post to channel/topic; saved-only: Telegram Saved Messages only (no Media rows) */
  const [uploadDestMode, setUploadDestMode] = useState<"pool-only" | "channel" | "saved-only">("pool-only");
  const [uploadChannelId, setUploadChannelId] = useState(0);
  /** null = post to channel/group main chat (not a forum subtopic) */
  const [uploadThreadId, setUploadThreadId] = useState<number | null>(null);
  const [uploadCaption, setUploadCaption] = useState("");
  const [markPostedAfterChannel, setMarkPostedAfterChannel] = useState(true);
  const [uploadSendSilent, setUploadSendSilent] = useState(readSendSilentPreference);
  const [uploadMsg, setUploadMsg] = useState<string | null>(null);
  const uploadFileInputRef = useRef<HTMLInputElement>(null);

  const { data: channels = [] } = useQuery({
    queryKey: ["channels"],
    queryFn: () => api.channels.list(),
  });

  type ChannelRow = { id: number; name?: string; identifier?: string };

  const channelImportIdentifierResolved = useMemo(() => {
    if (channelImportChannelId > 0) {
      const ch = (channels as ChannelRow[]).find((c) => c.id === channelImportChannelId);
      return String(ch?.identifier || "").trim();
    }
    if (channelImportChannelId === -1) {
      return channelImportCustomIdentifier.trim();
    }
    return "";
  }, [channelImportChannelId, channelImportCustomIdentifier, channels]);

  const { data: channelImportForumTopicsRes, isFetching: channelImportTopicsLoading } = useQuery({
    queryKey: ["forumTopics", "channelImport", channelImportChannelId],
    queryFn: () => api.channels.forumTopics(channelImportChannelId),
    enabled: channelImportChannelId > 0,
  });

  const customImportIdent = channelImportCustomIdentifier.trim();
  const { data: channelImportCustomTopicsRes, isFetching: channelImportCustomTopicsLoading } =
    useQuery({
      queryKey: ["forumTopics", "channelImportCustom", customImportIdent],
      queryFn: () => api.import.forumTopicsForChannel(customImportIdent),
      enabled: channelImportChannelId === -1 && customImportIdent.length > 0,
    });

  const channelImportTopicsLoadingAny =
    channelImportTopicsLoading || channelImportCustomTopicsLoading;

  useEffect(() => {
    if (channelImportChannelId === 0) {
      setChannelImportTopics([]);
      setChannelImportTopicsError(null);
      return;
    }
    const res =
      channelImportChannelId === -1 ? channelImportCustomTopicsRes : channelImportForumTopicsRes;
    const topics = Array.isArray(res?.topics) ? res!.topics : [];
    setChannelImportTopics(topics);
    setChannelImportTopicsError(res?.error ? String(res.error) : null);
    const poolList = pools as Array<{ id: number; name?: string }>;
    const nextMap: Record<string, number> = {};
    const nextSel: Record<string, boolean> = {};
    for (const t of topics) {
      const suggested = suggestPoolIdForTopicTitle(t.title, poolList);
      if (suggested) {
        nextMap[String(t.id)] = suggested;
        nextSel[String(t.id)] = true;
      }
    }
    setChannelTopicPoolMap(nextMap);
    setChannelTopicBatchSelected(nextSel);
    if (topics.length === 1) {
      setChannelImportTopicId(topics[0].id);
      const s = suggestPoolIdForTopicTitle(topics[0].title, poolList);
      if (s) setChannelImportPool(s);
    }
  }, [channelImportChannelId, channelImportForumTopicsRes, channelImportCustomTopicsRes, pools]);

  useEffect(() => {
    if (!channelImportTopics.length && channelImportMode === "batch") {
      setChannelImportMode("one");
    }
  }, [channelImportTopics.length, channelImportMode]);

  const { data: uploadForumTopicsRes } = useQuery({
    queryKey: ["forumTopics", uploadChannelId],
    queryFn: () => api.channels.forumTopics(uploadChannelId),
    enabled: uploadChannelId > 0 && uploadDestMode === "channel",
  });
  const uploadForumTopics = uploadForumTopicsRes?.topics ?? [];
  const uploadForumTopicsHint = uploadForumTopicsRes?.error;

  const importFromSaved = useMutation({
    mutationFn: () =>
      api.import.fromSaved(savedImportPool, savedImportLimit, {
        applyWatermark: savedImportApplyWatermark,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["media"] });
      void queryClient.invalidateQueries({ queryKey: ["media-pending-summary"] });
    },
  });

  const importFromChannel = useMutation({
    mutationFn: async () => {
      const topicTitle =
        channelImportTopicId != null
          ? channelImportTopics.find((t) => t.id === channelImportTopicId)?.title
          : null;
      const label = topicTitle || "channel";
      setChannelImportStatus(`${label}: queueing…`);
      const queued = await api.import.fromChannel({
        pool_id: channelImportPool,
        channel: channelImportIdentifierResolved,
        limit: channelImportLimit,
        media_types: channelImportMediaTypes,
        apply_watermark: channelImportApplyWatermark,
        ...(channelImportTopicId != null ? { message_thread_id: channelImportTopicId } : {}),
        ...(topicTitle ? { topic_title: topicTitle } : {}),
      });
      if (queued.error && !queued.job_id) throw new Error(String(queued.error));
      if (queued.job_id) {
        const final = await waitForChannelImportJob(queued.job_id, label);
        const stats = summarizeChannelImportResult(final as Record<string, unknown>);
        return { status: "ok", ...stats };
      }
      return queued;
    },
    onSuccess: () => {
      setChannelImportStatus(null);
      void queryClient.invalidateQueries({ queryKey: ["media"] });
      void queryClient.invalidateQueries({ queryKey: ["media-pending-summary"] });
    },
    onError: () => setChannelImportStatus(null),
  });

  const importFromChannelBatch = useMutation({
    mutationFn: async () => {
      const imports = channelImportTopics
        .filter((t) => channelTopicBatchSelected[String(t.id)])
        .map((t) => ({
          message_thread_id: t.id,
          pool_id: channelTopicPoolMap[String(t.id)] ?? channelImportPool,
          topic_title: t.title,
          limit: channelImportLimit,
          media_types: channelImportMediaTypes,
        }))
        .filter((row) => row.pool_id > 0);
      if (!imports.length) throw new Error("Select at least one topic with a target pool.");
      setChannelImportStatus(`Batch: queueing ${imports.length} topic(s)…`);
      const queued = await api.import.fromChannelBatch({
        channel: channelImportIdentifierResolved,
        limit: channelImportLimit,
        media_types: channelImportMediaTypes,
        apply_watermark: channelImportApplyWatermark,
        imports,
      });
      if (queued.error && !queued.jobs?.length) throw new Error(String(queued.error));
      if (queued.jobs?.length) {
        const results: Array<Record<string, unknown>> = [];
        for (const j of queued.jobs) {
          if (j.error && !j.job_id) {
            results.push({ error: j.error, topic_title: j.topic_title });
            continue;
          }
          if (!j.job_id) continue;
          const title = String(j.topic_title || j.params?.topic_title || j.message_thread_id || "topic");
          const final = await waitForChannelImportJob(j.job_id, title);
          const stats = summarizeChannelImportResult(final as Record<string, unknown>);
          results.push({
            message_thread_id: j.message_thread_id ?? j.params?.message_thread_id,
            topic_title: j.topic_title ?? j.params?.topic_title,
            pool_id: j.pool_id,
            ...stats,
          });
        }
        return { status: "ok", results };
      }
      return queued;
    },
    onSuccess: () => {
      setChannelImportStatus(null);
      void queryClient.invalidateQueries({ queryKey: ["media"] });
      void queryClient.invalidateQueries({ queryKey: ["media-pending-summary"] });
    },
    onError: () => setChannelImportStatus(null),
  });

  useEffect(() => {
    const ids = (pools as Array<{ id: number }>).map((p) => p.id);
    if (ids.length && !ids.includes(savedImportPool)) {
      setSavedImportPool(ids[0]);
    }
  }, [pools, savedImportPool]);

  useEffect(() => {
    const ids = (pools as Array<{ id: number }>).map((p) => p.id);
    if (ids.length && !ids.includes(channelImportPool)) {
      setChannelImportPool(ids[0]);
    }
  }, [pools, channelImportPool]);

  useEffect(() => {
    const ids = (pools as Array<{ id: number }>).map((p) => p.id);
    if (!ids.length) return;
    if (!recommendPoolId || !ids.includes(recommendPoolId)) {
      setRecommendPoolId(ids[0]);
    }
  }, [pools, recommendPoolId]);

  useEffect(() => {
    const ids = (pools as Array<{ id: number }>).map((p) => p.id);
    if (ids.length && !ids.includes(uploadPoolId)) {
      setUploadPoolId(ids[0]);
    }
  }, [pools, uploadPoolId]);

  const uploadLocalFiles = useMutation({
    /** Must be `File[]` — snapshot before clearing the `<input type="file">` or the list is empty when this runs async. */
    mutationFn: async (files: File[]) => {
      const list = files.filter(Boolean);
      if (!list.length) throw new Error("No files selected");
      const cap = uploadCaption.trim();
      const captionForTelegram = cap || undefined;

      if (uploadDestMode === "saved-only") {
        if (list.length === 1) {
          await api.import.bytes(list[0], uploadPoolId, "dashboard:media-library", {
            savedOnly: true,
            caption: captionForTelegram,
            sync: true,
            skipWatermark: !uploadApplyWatermark,
          });
          return { lines: [`${list[0].name}: sent to Saved Messages`] };
        }
        await api.import.savedBatch(list, captionForTelegram);
        return { lines: [`${list.length} file(s) sent to Saved Messages (albums up to 10 items)`] };
      }

      const mediaIds: number[] = [];
      const lines: string[] = [];
      for (const f of list) {
        const r = await api.import.bytes(f, uploadPoolId, "dashboard:media-library", {
          sync: true,
          skipWatermark: !uploadApplyWatermark,
        });
        if (r.error) lines.push(`${f.name}: ${String(r.error)}`);
        else if (r.media_id != null) {
          mediaIds.push(Number(r.media_id));
          lines.push(`${f.name}: imported to pool`);
        } else lines.push(`${f.name}: ${String(r.status || "skipped")}`);
      }

      if (uploadDestMode === "channel" && uploadChannelId > 0 && mediaIds.length > 0) {
        const post = await api.forum.postAlbum({
          channel_id: uploadChannelId,
          message_thread_id: uploadThreadId,
          media_ids: mediaIds,
          caption: captionForTelegram ?? "",
          mark_posted: markPostedAfterChannel,
          send_silent: uploadSendSilent,
        });
        if (post.error) lines.push(`Telegram: ${post.error}`);
        else if (post.errors?.length) lines.push(`Telegram: ${post.errors.join("; ")}`);
        else lines.push(`Posted to Telegram (${post.sent_chunks ?? 0} send group(s))`);
      }

      return { lines };
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ["media"] });
      setUploadMsg(data.lines.join("\n"));
      setTimeout(() => setUploadMsg(null), 12000);
    },
    onError: (e: Error) => setUploadMsg(e.message),
  });

  const [statusMutationErr, setStatusMutationErr] = useState<string | null>(null);
  const [bulkMoveFeedback, setBulkMoveFeedback] = useState<string | null>(null);
  const [autoTagQueueMsg, setAutoTagQueueMsg] = useState<string | null>(null);
  const updateStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) =>
      api.media.updateStatus(id, status),
    onMutate: () => setStatusMutationErr(null),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["media-pending-summary"] });
      setStatusMutationErr(null);
    },
    onError: (e: Error) => setStatusMutationErr(e.message),
  });
  const updateStatusBulk = useMutation({
    mutationFn: ({ ids, status }: { ids: number[]; status: string }) =>
      api.media.updateStatusBulk(ids, status),
    onMutate: () => setStatusMutationErr(null),
    onSuccess: (_, { ids }) => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["media-pending-summary"] });
      setSelectedIds((prev) => prev.filter((id) => !ids.includes(id)));
      setStatusMutationErr(null);
    },
    onError: (e: Error) => setStatusMutationErr(e.message),
  });
  const bulkMovePool = useMutation({
    mutationFn: ({ ids, poolId }: { ids: number[]; poolId: number }) => api.media.bulkMovePool(ids, poolId),
    onMutate: () => setBulkMoveFeedback(null),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["pools"] });
      setSelectedIds([]);
      const skipped = data.skipped_duplicate_in_target_pool ?? 0;
      if (data.updated === 0 && skipped === 0) {
        setBulkMoveFeedback("No rows moved (missing media ids?).");
      } else if (skipped > 0) {
        setBulkMoveFeedback(
          `Moved ${data.updated}. Skipped ${skipped} — same Telegram file already in the target pool, or duplicate file repeated in your selection (first wins).`
        );
      } else {
        setBulkMoveFeedback(`Moved ${data.updated} item(s) to the pool.`);
      }
    },
    onError: (e: Error) => setBulkMoveFeedback(`Move to pool failed: ${e.message}`),
  });
  const bulkSetTags = useMutation({
    mutationFn: ({ ids, tags }: { ids: number[]; tags: string }) => api.media.bulkSetTags(ids, tags),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["tags"] });
      setSelectedIds([]);
    },
  });

  /** Same as Master suite “Remove from pool”: DELETE each row from TBCC only (Telegram copy untouched). */
  const bulkRemoveFromPool = useMutation({
    mutationFn: async (ids: number[]) => {
      for (const id of ids) {
        await api.media.delete(id);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["pools"] });
      setSelectedIds([]);
      setSuiteIndex(null);
    },
  });

  const reapplyTagRules = useMutation({
    mutationFn: async (ids: number[]) => {
      const out: string[] = [];
      for (const id of ids) {
        const r = await api.tags.reapplyRules(id);
        if (r.applied?.length) out.push(...r.applied);
      }
      return { count: ids.length, applied: out.length };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["tags"] });
    },
  });


  const pendingItems = (media as Array<Record<string, unknown>>).filter((m) => m.status === "pending");
  const pendingIds = pendingItems.map((m) => Number(m.id));
  const toggleSelected = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };
  const selectAllCurrent = () => setSelectedIds((media as MediaRow[]).map((m) => Number(m.id)));
  const clearSelection = () => setSelectedIds([]);

  /** Display index anchors for Shift+click / Shift+right-click range (extension gallery pattern). */
  const gridSelectionAnchorRef = useRef(0);
  const listSelectionAnchorRef = useRef(0);

  const previewable = useMemo(() => (media as MediaRow[]).filter((m) => canPreviewInGallery(m)), [media]);
  const mediaRows = media as MediaRow[];

  /**
   * Windows-style multi-select: Ctrl/Cmd toggles; Shift selects inclusive range from anchor.
   * Works on left- or right-click / contextmenu (right-click is primary for fast pruning).
   */
  const handleMediaSelectionPointer = (
    id: number,
    displayIdx: number,
    rows: MediaRow[],
    anchorRef: React.MutableRefObject<number>,
    e: React.MouseEvent
  ) => {
    const modifier = e.shiftKey || e.ctrlKey || e.metaKey;
    if (e.type === "contextmenu" && !modifier) {
      e.preventDefault();
      e.stopPropagation();
      anchorRef.current = displayIdx;
      toggleSelected(id);
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      const a = Math.min(anchorRef.current, displayIdx);
      const b = Math.max(anchorRef.current, displayIdx);
      setSelectedIds(rows.slice(a, b + 1).map((m) => Number(m.id)));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      toggleSelected(id);
      return;
    }
    if (e.type === "contextmenu") return;
    anchorRef.current = displayIdx;
    toggleSelected(id);
  };

  const selectAllPreviewable = () =>
    setSelectedIds(previewable.map((m) => Number(m.id)));

  const openSuiteForId = (id: number) => {
    const idx = previewable.findIndex((m) => Number(m.id) === id);
    if (idx >= 0) setSuiteIndex(idx);
  };

  if (isError)
    return (
      <div className="rounded-lg bg-red-900/30 border border-red-700 p-4 text-red-200">
        <p className="font-medium">Could not load media.</p>
        <p className="text-sm mt-1 text-red-300">{String(error?.message || "Is the backend running on port 8000?")}</p>
        <button onClick={() => refetch()} className="mt-3 px-3 py-1 rounded bg-red-800 hover:bg-red-700">
          Retry
        </button>
      </div>
    );

  if (isLoading) return <div className="text-slate-400">Loading...</div>;

  const galleryTransportDocked = viewMode === "grid" && selectedIds.length > 0;

  return (
    <div>
      <MediaGalleryModal
        items={previewable.map((m) => ({ id: Number(m.id), media_type: String(m.media_type || "") }))}
        openIndex={suiteIndex}
        onClose={() => setSuiteIndex(null)}
        onIndexChange={setSuiteIndex}
      />
      <h1 className="text-2xl font-semibold mb-2">Master media pool</h1>
      <ApprovalQueueCounter className="mb-3" />
      <div className="mb-3 flex justify-end">
        <InfoDisclosure>
          Central store for imported media. Use <strong>List pool</strong> below to show only one queue (curate per pool) or{" "}
          <strong>All pools</strong> to see everything.           <strong>List</strong>: click a row to open the <strong>gallery suite</strong>; use the wide selection strip on the left (or{" "}
          <strong>Ctrl/Cmd+right-click</strong> / <strong>Shift+right-click</strong> anywhere on the row) to select.{" "}
          <strong>Gallery</strong>: same modifiers on left- or right-click; <strong>double-click</strong> opens suite.
          <br />
          Tag registry:{" "}
          <Link to="/tags" className="text-cyan-400 hover:underline">
            /tags
          </Link>
          .
        </InfoDisclosure>
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 mb-4 items-stretch">
        <div className="tbcc-panel bg-slate-800 border border-slate-600 rounded-lg p-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h2 className="text-sm font-medium text-slate-200">Import from Saved Messages</h2>
            <InfoDisclosure>
              <p>
                Adds photos/videos already in your Telegram <strong>Saved Messages</strong> into a <strong>pool</strong> as{" "}
                <strong>pending</strong> media (newest first; skips duplicates already in that pool). Uses the same admin
                account session as other TBCC imports (not the bot token).
              </p>
            </InfoDisclosure>
          </div>
          <div className="flex flex-wrap gap-2 sm:gap-3 items-end">
            <label className="block text-xs text-slate-400">
              Pool
              <select
                className="mt-1 block bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm min-w-[8rem]"
                value={savedImportPool}
                onChange={(e) => setSavedImportPool(Number(e.target.value))}
              >
                {(pools as Array<{ id: number; name?: string }>).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name || `Pool ${p.id}`}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-slate-400">
              Scan up to
              <input
                type="number"
                min={1}
                max={200}
                title="Max messages to scan"
                className="mt-1 block w-20 bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                value={savedImportLimit}
                onChange={(e) => setSavedImportLimit(Math.min(200, Math.max(1, Number(e.target.value) || 50)))}
              />
            </label>
            <button
              type="button"
              onClick={() => importFromSaved.mutate()}
              disabled={importFromSaved.isPending || !(pools as unknown[]).length}
              className="px-3 py-2 rounded bg-amber-600/90 text-white text-sm font-medium hover:bg-amber-500 disabled:opacity-50 shrink-0"
            >
              {importFromSaved.isPending ? "Importing…" : "Import from Saved"}
            </button>
          </div>
          <details className="mt-3 rounded border border-slate-600/80 bg-slate-900/40 p-2">
            <summary className="cursor-pointer text-xs text-slate-300 font-medium select-none">
              Promo watermark settings
            </summary>
            <div className="mt-2">
              <WatermarkControls
                showSavedImportToggle
                compact
                onApplyChange={setSavedImportApplyWatermark}
              />
            </div>
          </details>
          {importFromSaved.isError && (
            <p className="text-red-400 text-xs mt-2">{(importFromSaved.error as Error)?.message}</p>
          )}
          {importFromSaved.isSuccess && importFromSaved.data && !importFromSaved.data.error && (
            <p className="text-green-400 text-xs mt-2">
              Indexed <strong>{String(importFromSaved.data.indexed ?? 0)}</strong> new item(s); skipped{" "}
              {String(importFromSaved.data.skipped_duplicates_or_unsupported ?? 0)} (duplicate or unsupported); scanned{" "}
              {String(importFromSaved.data.messages_scanned ?? 0)} message(s).
            </p>
          )}
          {importFromSaved.isSuccess && importFromSaved.data?.error && (
            <p className="text-red-400 text-xs mt-2">{String(importFromSaved.data.error)}</p>
          )}
        </div>

        <div className="tbcc-panel bg-slate-800 border border-slate-600 rounded-lg p-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h2 className="text-sm font-medium text-slate-200">Import from channel / group</h2>
            <InfoDisclosure>
              <p>
                Pick a <strong>registered group</strong> — subtopics load automatically for forum groups. Use{" "}
                <strong>One subtopic</strong> to pull a single category into one pool, or <strong>Batch</strong> to map
                several subtopics at once. Add groups under <strong>Pools &amp; channels</strong> at the bottom of this
                page.
              </p>
              <p className="mt-2">
                Non-forum channels scrape the whole chat. For a separate scraper account, use{" "}
                <Link to="/scheduler/ingest" className="text-cyan-400 hover:underline">
                  Automation → Ingest
                </Link>
                .
              </p>
            </InfoDisclosure>
          </div>
          <div className="flex flex-wrap gap-2 mb-2">
            <span className="text-[10px] text-slate-500 self-center mr-1">Import mode</span>
            <button
              type="button"
              onClick={() => setChannelImportMode("one")}
              className={`px-2.5 py-1 rounded text-xs font-medium border ${
                channelImportMode === "one"
                  ? "bg-violet-600/90 border-violet-500 text-white"
                  : "bg-slate-900 border-slate-600 text-slate-300 hover:border-slate-500"
              }`}
            >
              One subtopic
            </button>
            <button
              type="button"
              onClick={() => setChannelImportMode("batch")}
              disabled={!channelImportTopics.length}
              title={
                channelImportTopics.length
                  ? "Map several subtopics to pools and import in one go"
                  : "Select a forum group with subtopics first"
              }
              className={`px-2.5 py-1 rounded text-xs font-medium border disabled:opacity-40 ${
                channelImportMode === "batch"
                  ? "bg-violet-600/90 border-violet-500 text-white"
                  : "bg-slate-900 border-slate-600 text-slate-300 hover:border-slate-500"
              }`}
            >
              Batch (several subtopics)
            </button>
          </div>
          <div className="flex flex-wrap gap-2 sm:gap-3 items-end">
            <label className="block text-xs text-slate-400 flex-1 min-w-[10rem]">
              Channel / group
              <select
                className="mt-1 block w-full bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                value={channelImportChannelId}
                onChange={(e) => {
                  const id = Number(e.target.value);
                  setChannelImportChannelId(id);
                  setChannelImportTopicId(null);
                }}
              >
                <option value={0}>Select group…</option>
                {(channels as ChannelRow[]).map((c) => (
                  <option key={c.id} value={c.id}>
                    {(c.name || c.identifier || `#${c.id}`).slice(0, 56)}
                    {c.identifier && c.name ? ` (${String(c.identifier).slice(0, 24)})` : ""}
                  </option>
                ))}
                <option value={-1}>Other (manual id)…</option>
              </select>
            </label>
            {channelImportChannelId === -1 && (
              <label className="block text-xs text-slate-400 flex-1 min-w-[10rem]">
                Manual identifier
                <input
                  type="text"
                  placeholder="@group or t.me/… or -100…"
                  className="mt-1 block w-full bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                  value={channelImportCustomIdentifier}
                  onChange={(e) => {
                    setChannelImportCustomIdentifier(e.target.value);
                    setChannelImportTopicId(null);
                  }}
                />
              </label>
            )}
            {channelImportMode === "one" && (
              <label className="block text-xs text-slate-400 min-w-[10rem]">
                Forum subtopic
                <select
                  className="mt-1 block w-full bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                  value={channelImportTopicId ?? ""}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!v) {
                      setChannelImportTopicId(null);
                      return;
                    }
                    const tid = Number(v);
                    setChannelImportTopicId(tid);
                    const topic = channelImportTopics.find((t) => t.id === tid);
                    if (topic) {
                      const s = suggestPoolIdForTopicTitle(
                        topic.title,
                        pools as Array<{ id: number; name?: string }>
                      );
                      if (s) setChannelImportPool(s);
                    }
                  }}
                  disabled={channelImportChannelId === 0 || channelImportTopicsLoadingAny}
                >
                  <option value="">
                    {channelImportChannelId === 0
                      ? "Select a group first"
                      : channelImportTopicsLoadingAny
                        ? "Loading subtopics…"
                        : channelImportTopics.length
                          ? "Whole group (no topic filter)"
                          : "Whole group (not a forum or no topics)"}
                  </option>
                  {channelImportTopics.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {channelImportMode === "one" && (
              <label className="block text-xs text-slate-400">
                Pool
                <select
                  className="mt-1 block bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm min-w-[8rem]"
                  value={channelImportPool}
                  onChange={(e) => setChannelImportPool(Number(e.target.value))}
                >
                  {(pools as Array<{ id: number; name?: string }>).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name || `Pool ${p.id}`}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block text-xs text-slate-400">
              Import up to (new)
              <input
                type="number"
                min={1}
                max={200}
                title="Max new items to import (skips duplicates, scans older messages as needed)"
                className="mt-1 block w-20 bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                value={channelImportLimit}
                onChange={(e) =>
                  setChannelImportLimit(Math.min(200, Math.max(1, Number(e.target.value) || 50)))
                }
              />
            </label>
            <label className="block text-xs text-slate-400">
              Media
              <select
                className="mt-1 block bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                value={channelImportMediaTypes}
                onChange={(e) =>
                  setChannelImportMediaTypes(e.target.value as "both" | "photos" | "videos")
                }
              >
                <option value="both">Photos + videos</option>
                <option value="photos">Photos only</option>
                <option value="videos">Videos only</option>
              </select>
            </label>
            {channelImportMode === "one" && (
              <button
                type="button"
                onClick={() => importFromChannel.mutate()}
                disabled={
                  importFromChannel.isPending ||
                  importFromChannelBatch.isPending ||
                  !(pools as unknown[]).length ||
                  !channelImportIdentifierResolved
                }
                className="px-3 py-2 rounded bg-violet-600/90 text-white text-sm font-medium hover:bg-violet-500 disabled:opacity-50 shrink-0"
              >
                {importFromChannel.isPending || channelImportStatus
                  ? channelImportStatus || "Importing…"
                  : channelImportTopicId != null
                    ? "Import subtopic"
                    : "Import group"}
              </button>
            )}
          </div>
          {channelImportStatus && (
            <p className="text-sky-300/90 text-xs mt-2">{channelImportStatus}</p>
          )}
          {channelImportTopicsError && (
            <p className="text-amber-300/90 text-xs mt-2">{channelImportTopicsError}</p>
          )}
          {channelImportMode === "batch" && channelImportTopics.length > 0 && (
            <div className="mt-3 border border-slate-600/80 rounded-lg p-2 bg-slate-950/40">
              <p className="text-[10px] text-slate-400 mb-2">
                Check subtopics to import, assign each destination pool, then run batch import.
              </p>
              <div className="max-h-40 overflow-y-auto space-y-1">
                {channelImportTopics.map((t) => {
                  const key = String(t.id);
                  return (
                    <div key={t.id} className="flex flex-wrap items-center gap-2 text-xs">
                      <label className="flex items-center gap-1.5 text-slate-300 min-w-[8rem]">
                        <input
                          type="checkbox"
                          checked={!!channelTopicBatchSelected[key]}
                          onChange={(e) =>
                            setChannelTopicBatchSelected((prev) => ({ ...prev, [key]: e.target.checked }))
                          }
                        />
                        <span className="truncate max-w-[10rem]" title={t.title}>
                          {t.title}
                        </span>
                      </label>
                      <span className="text-slate-600">→</span>
                      <select
                        className="flex-1 min-w-[8rem] bg-slate-900 border border-slate-600 rounded px-1.5 py-1 text-slate-200"
                        value={channelTopicPoolMap[key] ?? ""}
                        onChange={(e) =>
                          setChannelTopicPoolMap((prev) => ({
                            ...prev,
                            [key]: Number(e.target.value),
                          }))
                        }
                      >
                        <option value="">Pick pool…</option>
                        {(pools as Array<{ id: number; name?: string }>).map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name || `Pool ${p.id}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => importFromChannelBatch.mutate()}
                disabled={
                  importFromChannelBatch.isPending ||
                  importFromChannel.isPending ||
                  !channelImportTopics.some((t) => channelTopicBatchSelected[String(t.id)])
                }
                className="mt-2 px-3 py-1.5 rounded bg-violet-700/90 text-white text-xs font-medium hover:bg-violet-600 disabled:opacity-50"
              >
                {importFromChannelBatch.isPending
                  ? channelImportStatus || "Importing all…"
                  : "Import all mapped topics"}
              </button>
            </div>
          )}
          {importFromChannel.isError && (
            <p className="text-red-400 text-xs mt-2">{(importFromChannel.error as Error)?.message}</p>
          )}
          {importFromChannel.isSuccess && importFromChannel.data && !importFromChannel.data.error && (
            <p className="text-green-400 text-xs mt-2">
              Stored <strong>{String(importFromChannel.data.stored ?? 0)}</strong> new item(s); skipped{" "}
              {String(importFromChannel.data.skipped_duplicate ?? 0)} duplicate(s),{" "}
              {String(importFromChannel.data.skipped_media_type ?? 0)} wrong type; scanned{" "}
              {String(importFromChannel.data.messages_scanned ?? 0)} message(s).
            </p>
          )}
          {importFromChannel.isSuccess && importFromChannel.data?.error && (
            <p className="text-red-400 text-xs mt-2">{String(importFromChannel.data.error)}</p>
          )}
          {importFromChannelBatch.isSuccess && importFromChannelBatch.data?.results && (
            <p className="text-green-400 text-xs mt-2">
              Batch done —{" "}
              {(importFromChannelBatch.data.results as Array<Record<string, unknown>>)
                .map(
                  (r) =>
                    `${String(r.topic_title || r.message_thread_id)}: ${String(r.stored ?? 0)} stored`
                )
                .join(" · ")}
            </p>
          )}
          {importFromChannelBatch.isError && (
            <p className="text-red-400 text-xs mt-2">{(importFromChannelBatch.error as Error)?.message}</p>
          )}
          {importFromChannelBatch.isSuccess && importFromChannelBatch.data?.error && (
            <p className="text-red-400 text-xs mt-2">{String(importFromChannelBatch.data.error)}</p>
          )}
          <details className="mt-3 rounded border border-slate-600/80 bg-slate-900/40 p-2">
            <summary className="cursor-pointer text-xs text-slate-300 font-medium select-none">
              Promo watermark settings
            </summary>
            <div className="mt-2">
              <WatermarkControls
                showApplyToggle
                applyToggleLabel="Apply on channel / group import (download + re-upload with burn-in)"
                applyChecked={channelImportApplyWatermark}
                onApplyToggleChange={setChannelImportApplyWatermark}
                compact
              />
            </div>
          </details>
        </div>

        <div className="tbcc-panel bg-slate-800 border border-slate-600 rounded-lg p-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h2 className="text-sm font-medium text-slate-200">Upload local files</h2>
            <InfoDisclosure>
              <p>
                Send photos/videos from your computer through the same admin Telegram session as other imports. Choose a{" "}
                <strong>pool</strong> for Media Library rows (except &quot;Saved Messages only&quot;). Destination options
                match the Scheduler: channel or forum topic, or Saved Messages only.
              </p>
            </InfoDisclosure>
          </div>
          <div className="flex flex-wrap gap-2 sm:gap-3 items-end mb-2">
            <label className="block text-xs text-slate-400">
              Pool
              <select
                className="mt-1 block bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm min-w-[8rem]"
                value={uploadPoolId}
                onChange={(e) => setUploadPoolId(Number(e.target.value))}
                disabled={uploadDestMode === "saved-only"}
                title={
                  uploadDestMode === "saved-only"
                    ? "Not used when sending to Saved Messages only"
                    : "Media is indexed into this pool"
                }
              >
                {(pools as Array<{ id: number; name?: string }>).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name || `Pool ${p.id}`}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-slate-400 flex-1 min-w-[12rem]">
              Telegram destination
              <select
                className="mt-1 block w-full bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                value={uploadDestMode}
                onChange={(e) => setUploadDestMode(e.target.value as "pool-only" | "channel" | "saved-only")}
              >
                <option value="pool-only">Pool only — pending in library</option>
                <option value="channel">Pool + post to channel / topic</option>
                <option value="saved-only">Saved Messages only (no library rows)</option>
              </select>
            </label>
          </div>
        {uploadDestMode === "channel" && (
          <div className="flex flex-wrap gap-3 items-end mb-3">
            <label className="block text-xs text-slate-400">
              Channel / group
              <select
                className="mt-1 block min-w-[200px] bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                value={uploadChannelId}
                onChange={(e) => {
                  setUploadChannelId(Number(e.target.value));
                  setUploadThreadId(null);
                }}
              >
                <option value={0}>Select channel</option>
                {(channels as Array<{ id: number; name?: string; identifier?: string }>).map((c) => (
                  <option key={c.id} value={c.id}>
                    {(c.name || c.identifier || `#${c.id}`).slice(0, 48)}
                  </option>
                ))}
              </select>
            </label>
            {uploadChannelId > 0 && (
              <label className="block text-xs text-slate-400">
                Forum topic (optional)
                <select
                  className="mt-1 block min-w-[200px] bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
                  value={uploadThreadId ?? ""}
                  onChange={(e) => {
                    const v = e.target.value;
                    setUploadThreadId(v === "" ? null : Number(v));
                  }}
                >
                  <option value="">Main chat / broadcast</option>
                  {uploadForumTopics.map((t) => (
                    <option key={t.id} value={t.id}>
                      {(t.title || `Topic ${t.id}`).slice(0, 44)}
                    </option>
                  ))}
                </select>
                {uploadForumTopicsHint && (
                  <span className="block text-amber-400/90 text-[11px] mt-1">{uploadForumTopicsHint}</span>
                )}
              </label>
            )}
          </div>
        )}
        {uploadDestMode === "channel" && uploadChannelId > 0 && (
          <div className="flex flex-col gap-2 mb-3 max-w-xl">
            <SilentTelegramSendOption
              checked={uploadSendSilent}
              onChange={(v) => {
                setUploadSendSilent(v);
                writeSendSilentPreference(v);
              }}
            />
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={markPostedAfterChannel}
                onChange={(e) => setMarkPostedAfterChannel(e.target.checked)}
              />
              After posting to Telegram, mark media as <strong>posted</strong> in the library
            </label>
          </div>
        )}
        <label className="block text-xs text-slate-400 mb-3">
          Caption (optional)
          <textarea
            className="mt-1 block w-full max-w-full bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm"
            rows={2}
            placeholder={
              uploadDestMode === "saved-only"
                ? "Caption on Saved Messages sends (and batches)"
                : uploadDestMode === "channel"
                  ? "Used for the Telegram post to channel/topic (not repeated on each pool import step)"
                  : "Not used for pool-only import (add captions per row or in Scheduler)"
            }
            value={uploadCaption}
            onChange={(e) => setUploadCaption(e.target.value)}
            disabled={uploadDestMode === "pool-only"}
          />
        </label>
        <input
          ref={uploadFileInputRef}
          type="file"
          multiple
          accept="image/*,video/*,.gif,.webp"
          className="hidden"
          onChange={(e) => {
            const input = e.target as HTMLInputElement;
            const snapshot = input.files?.length ? Array.from(input.files) : [];
            input.value = "";
            if (snapshot.length) uploadLocalFiles.mutate(snapshot);
          }}
        />
        <div className="flex flex-wrap gap-2 items-center">
          <button
            type="button"
            onClick={() => uploadFileInputRef.current?.click()}
            disabled={
              uploadLocalFiles.isPending ||
              !(pools as unknown[]).length ||
              (uploadDestMode === "channel" && !uploadChannelId)
            }
            className="px-3 py-2 rounded bg-cyan-700 text-white text-sm font-medium hover:bg-cyan-600 disabled:opacity-50"
          >
            {uploadLocalFiles.isPending ? "Uploading…" : "Choose files…"}
          </button>
          {uploadDestMode === "channel" && !uploadChannelId && (
            <span className="text-amber-400/90 text-xs">Select a channel to enable upload.</span>
          )}
        </div>
        {uploadMsg && (
          <pre className="mt-3 text-xs text-slate-300 whitespace-pre-wrap break-words max-w-full bg-slate-900/80 rounded p-2 border border-slate-600">
            {uploadMsg}
          </pre>
        )}
        <details className="mt-3 rounded border border-slate-600/80 bg-slate-900/40 p-2">
          <summary className="cursor-pointer text-xs text-slate-300 font-medium select-none">
            Promo watermark settings
          </summary>
          <div className="mt-2">
            <WatermarkControls
              showApplyToggle
              applyToggleLabel="Apply on local file upload (burn-in before indexing to pool)"
              applyChecked={uploadApplyWatermark}
              onApplyToggleChange={setUploadApplyWatermark}
              compact
            />
          </div>
        </details>
        </div>
      </div>

      {statusMutationErr && (
        <div className="mb-4 rounded-lg border border-red-700 bg-red-900/30 px-4 py-2 text-sm text-red-200">
          <span className="font-medium">Approve / reject failed: </span>
          {statusMutationErr}
          <button
            type="button"
            onClick={() => setStatusMutationErr(null)}
            className="ml-3 text-red-100 underline hover:no-underline"
          >
            Dismiss
          </button>
        </div>
      )}
      <div className="flex flex-wrap gap-2 mb-4 items-center">
        <button
          onClick={() => setStatusFilter(undefined)}
          className={`px-3 py-1 rounded ${!statusFilter ? "bg-cyan-600 text-white" : "bg-slate-700 text-slate-300"}`}
        >
          All
        </button>
        {["pending", "approved", "posted", "rejected"].map((s) => (
          <button
            key={s}
            onClick={() => setStatusFilter(s)}
            className={`px-3 py-1 rounded ${statusFilter === s ? "bg-cyan-600 text-white" : "bg-slate-700 text-slate-300"}`}
          >
            {s}
          </button>
        ))}
        {/* Approve/reject-all apply to every pending row on the current API page (max ~200). Hidden on approved/posted/rejected-only views. */}
        {(statusFilter === "pending" || statusFilter === undefined) && pendingIds.length > 0 && (
          <div className="flex gap-2 ml-2 flex-wrap items-center">
            <button
              onClick={() => updateStatusBulk.mutate({ ids: pendingIds, status: "approved" })}
              disabled={updateStatusBulk.isPending}
              className="px-3 py-1 rounded bg-green-700 text-green-100 hover:bg-green-600 disabled:opacity-50 text-sm"
              title="Approve every pending item in the current list (not only selected rows)"
            >
              Approve all ({pendingIds.length})
            </button>
            <button
              onClick={() => updateStatusBulk.mutate({ ids: pendingIds, status: "rejected" })}
              disabled={updateStatusBulk.isPending}
              className="px-3 py-1 rounded bg-red-700 text-red-100 hover:bg-red-600 disabled:opacity-50 text-sm"
              title="Reject every pending item in the current list"
            >
              Reject all
            </button>
            {selectedIds.length > 0 && (
              <>
                <span className="text-slate-400 text-sm">{selectedIds.length} selected</span>
                <button
                  onClick={() => updateStatusBulk.mutate({ ids: selectedIds, status: "approved" })}
                  disabled={updateStatusBulk.isPending}
                  className="px-3 py-1 rounded bg-green-700 text-green-100 hover:bg-green-600 disabled:opacity-50 text-sm"
                >
                  Approve selected
                </button>
                <button
                  onClick={() => updateStatusBulk.mutate({ ids: selectedIds, status: "rejected" })}
                  disabled={updateStatusBulk.isPending}
                  className="px-3 py-1 rounded bg-red-700 text-red-100 hover:bg-red-600 disabled:opacity-50 text-sm"
                >
                  Reject selected
                </button>
                <button onClick={clearSelection} className="px-3 py-1 rounded bg-slate-600 text-slate-200 text-sm">
                  Clear selection
                </button>
              </>
            )}
          </div>
        )}
        {!statusFilter && (
          <div className="flex gap-2 ml-2 items-center">
            <button onClick={selectAllCurrent} className="px-3 py-1 rounded bg-slate-600 text-slate-200 text-sm">
              Select all on page
            </button>
            {selectedIds.length > 0 && (
              <>
                <span className="text-slate-400 text-sm">{selectedIds.length} selected</span>
                <button onClick={clearSelection} className="px-3 py-1 rounded bg-slate-600 text-slate-200 text-sm">
                  Clear selection
                </button>
              </>
            )}
          </div>
        )}
        <label className="flex items-center gap-2 text-xs text-slate-400">
          List pool
          <select
            value={poolFilterId || ""}
            onChange={(e) => {
              const raw = e.target.value;
              setPoolFilterId(raw === "" ? 0 : Number(raw));
            }}
            className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 max-w-[200px]"
            title="Limit the library to one TBCC pool (separate galleries per pool)"
          >
            <option value="">All pools</option>
            {(pools as Array<{ id: number; name?: string }>).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || `Pool ${p.id}`}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-400">
          Tag slug
          <TagCatalogCombobox
            mode="filter"
            tags={tagList}
            value={tagSlugFilter}
            onChange={setTagSlugFilter}
            placeholder="Search tag slug…"
            className="w-44"
            anyLabel="(any)"
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-400">
          Tag text contains
          <input
            type="text"
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
            placeholder="substring"
            className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 w-28"
            title="Legacy substring match on combined tag string"
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-400">
          Sort
          <select
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as "newest" | "recommended")}
            className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200"
            title="Recommended uses your existing accept/reject history per pool"
          >
            <option value="newest">Newest</option>
            <option value="recommended">Recommended</option>
          </select>
        </label>
        {sortMode === "recommended" && poolFilterId === 0 && (
          <label className="flex items-center gap-2 text-xs text-slate-400">
            Model pool
            <select
              value={recommendPoolId || ""}
              onChange={(e) => setRecommendPoolId(Number(e.target.value))}
              className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 max-w-[170px]"
              title="When listing all pools, use this pool's past approvals/rejections to rank rows"
            >
              {(pools as Array<{ id: number; name?: string }>).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || `Pool ${p.id}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {sortMode === "recommended" && poolFilterId > 0 && (
          <span className="text-xs text-slate-500" title="Recommended ranking uses the same pool as List pool">
            Ranking: this pool
          </span>
        )}
        <span className="text-slate-500 text-xs hidden sm:inline">View</span>
        <button
          type="button"
          onClick={() => setViewMode("list")}
          className={`px-3 py-1 rounded text-sm ${viewMode === "list" ? "bg-cyan-600 text-white" : "bg-slate-700 text-slate-300"}`}
        >
          List
        </button>
        <button
          type="button"
          onClick={() => setViewMode("grid")}
          className={`px-3 py-1 rounded text-sm ${viewMode === "grid" ? "bg-cyan-600 text-white" : "bg-slate-700 text-slate-300"}`}
        >
          Gallery
        </button>
        {viewMode === "grid" && (
          <>
            <label className="flex items-center gap-1 text-xs text-slate-400">
              Grid
              <select
                value={gridCols}
                onChange={(e) => setGridCols(Number(e.target.value) as 3 | 5 | 8)}
                className="bg-slate-800 border border-slate-600 rounded px-2 py-1 text-slate-200"
              >
                <option value={3}>3×3</option>
                <option value={5}>5×5</option>
                <option value={8}>8×8</option>
              </select>
            </label>
            {previewable.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={selectAllPreviewable}
                  className="px-3 py-1 rounded bg-slate-600 text-slate-200 text-sm hover:bg-slate-500"
                >
                  Select all in gallery
                </button>
                <button
                  type="button"
                  onClick={clearSelection}
                  disabled={selectedIds.length === 0}
                  className="px-3 py-1 rounded bg-slate-600 text-slate-200 text-sm hover:bg-slate-500 disabled:opacity-50"
                >
                  Clear selection
                </button>
              </>
            )}
          </>
        )}
        <label className="flex items-center gap-2 text-xs text-slate-300 ml-1">
          <input
            type="checkbox"
            checked={fastRebuildMode}
            onChange={(e) => setFastRebuildMode(e.target.checked)}
          />
          Fast rebuild mode (no thumbnails)
        </label>
        <button
          onClick={() => refetch()}
          disabled={isFetching}
          className={`ml-auto px-3 py-1 rounded bg-slate-600 text-slate-200 disabled:opacity-50 disabled:cursor-not-allowed`}
        >
          {isFetching ? "Refreshing..." : "Refresh"}
        </button>
      </div>
      {fastRebuildMode && (
        <div className="mb-3 rounded border border-amber-700/60 bg-amber-900/20 px-3 py-2 text-xs text-amber-100">
          Fast rebuild mode is on: media thumbnails are disabled to reduce Telegram session contention during bulk ingest.
          For per-pool curation with safe pagination, use{" "}
          <a href="/curate" className="text-cyan-300 underline hover:text-cyan-200">
            Curate
          </a>{" "}
          (cache-only by default).
        </div>
      )}
      {selectedIds.length > 0 && (
        <div
          role="toolbar"
          aria-label={galleryTransportDocked ? "Gallery bulk actions (docked)" : "Bulk media actions"}
          className={`flex flex-wrap gap-2 items-end gap-y-2 ${
            galleryTransportDocked
              ? "fixed bottom-0 left-0 right-0 z-50 border-t border-slate-600 bg-slate-900/95 backdrop-blur-md px-4 py-3 shadow-[0_-12px_40px_rgba(0,0,0,0.5)] max-h-[min(50vh,22rem)] overflow-y-auto pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]"
              : "mb-4 p-3 rounded-lg bg-slate-800/80 border border-slate-600"
          }`}
        >
          <span className="text-slate-300 text-sm shrink-0">
            {galleryTransportDocked && (
              <span className="text-cyan-400/90 font-medium mr-2">Gallery</span>
            )}
            {selectedIds.length} selected — bulk:
          </span>
          <select
            value={bulkPoolId || ""}
            onChange={(e) => setBulkPoolId(Number(e.target.value))}
            className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm text-slate-200"
          >
            <option value="">Move to pool…</option>
            {(pools as Array<{ id: number; name?: string }>).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || `Pool ${p.id}`}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!bulkPoolId || bulkMovePool.isPending}
            onClick={() => {
              if (!bulkPoolId) return;
              const ids = [...new Set(selectedIds)];
              bulkMovePool.mutate({ ids, poolId: bulkPoolId });
            }}
            className="px-3 py-1 rounded bg-cyan-800 text-cyan-100 text-sm hover:bg-cyan-700 disabled:opacity-50"
          >
            {bulkMovePool.isPending ? "Moving…" : "Move to pool"}
          </button>
          <input
            type="text"
            value={bulkTagsText}
            onChange={(e) => setBulkTagsText(e.target.value)}
            placeholder="tags (comma-separated)"
            className="px-2 py-1 rounded bg-slate-700 border border-slate-600 text-sm text-slate-200 min-w-[160px]"
          />
          <button
            type="button"
            disabled={bulkSetTags.isPending}
            onClick={() => bulkSetTags.mutate({ ids: selectedIds, tags: bulkTagsText })}
            className="px-3 py-1 rounded bg-slate-600 text-slate-200 text-sm hover:bg-slate-500 disabled:opacity-50"
          >
            Set tags
          </button>
          <button
            type="button"
            disabled={reapplyTagRules.isPending || selectedIds.length === 0}
            onClick={() => reapplyTagRules.mutate(selectedIds)}
            className="px-3 py-1 rounded bg-violet-800 text-violet-100 text-sm hover:bg-violet-700 disabled:opacity-50"
            title="Re-run built-in rules; keeps manual tags"
          >
            Re-apply auto rules
          </button>
          <button
            type="button"
            disabled={bulkRemoveFromPool.isPending}
            onClick={() => {
              if (
                !window.confirm(
                  `Remove ${selectedIds.length} item(s) from TBCC / pools? This does not delete the file(s) in Telegram Saved Messages.`
                )
              ) {
                return;
              }
              bulkRemoveFromPool.mutate([...selectedIds]);
            }}
            className="px-3 py-1 rounded bg-amber-900/90 text-amber-100 text-sm hover:bg-amber-800 disabled:opacity-50"
            title="Deletes TBCC media rows only"
          >
            {bulkRemoveFromPool.isPending ? "Removing…" : "Remove from pool"}
          </button>
          {bulkMoveFeedback && (
            <span className="text-slate-200 text-xs basis-full max-w-prose">
              {bulkMoveFeedback}
              <button
                type="button"
                className="ml-2 text-cyan-400 hover:underline"
                onClick={() => setBulkMoveFeedback(null)}
              >
                Dismiss
              </button>
            </span>
          )}
          {autoTagQueueMsg && (
            <span className="text-emerald-200/90 text-xs basis-full max-w-prose">
              {autoTagQueueMsg}
              <button
                type="button"
                className="ml-2 text-cyan-400 hover:underline"
                onClick={() => setAutoTagQueueMsg(null)}
              >
                Dismiss
              </button>
            </span>
          )}
          {bulkRemoveFromPool.isError && (
            <span className="text-red-400 text-xs w-full basis-full">
              {bulkRemoveFromPool.error instanceof Error
                ? bulkRemoveFromPool.error.message
                : String(bulkRemoveFromPool.error)}
            </span>
          )}
        </div>
      )}
      {viewMode === "grid" && (
        <div className={`mb-4 ${galleryTransportDocked ? "pb-40 sm:pb-36" : ""}`}>
          {previewable.length > 0 && (
            <p className="text-slate-500 text-xs mb-2">
              Hover for pool · click = toggle · Ctrl/Cmd+click or right-click = toggle one · Shift+click or Shift+right-click = range · double-click = suite
            </p>
          )}
          <div
            className="grid gap-2"
            style={{ gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))` }}
          >
            {previewable.length === 0 ? (
              <p className="text-slate-500 text-sm col-span-full">
                No previewable items on this page (photos/videos/gif/document).
              </p>
            ) : (
              previewable.map((m, displayIdx) => {
                const id = Number(m.id);
                const poolLabel = poolMap[String(m.pool_id ?? "")] ?? String(m.pool_id ?? "—");
                const statusLabel = String(m.status ?? "—");
                const tagsHint = m.tags ? String(m.tags) : "";
                const tierLabel = m.content_tier ? String(m.content_tier) : "";
                const selected = selectedIds.includes(id);
                return (
                  <div
                    key={String(m.id)}
                    className={`relative aspect-square rounded-lg overflow-hidden border bg-slate-800 group outline-none focus-within:ring-2 focus-within:ring-cyan-500 ${
                      selected ? "border-cyan-500 ring-1 ring-cyan-500/50" : "border-slate-600 hover:border-cyan-500/60"
                    }`}
                    title={`#${id} · ${poolLabel} · ${statusLabel}${tierLabel ? ` · tier:${tierLabel}` : ""}${tagsHint ? ` · ${tagsHint}` : ""}`}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openSuiteForId(id);
                    }}
                    onContextMenu={(e) => {
                      handleMediaSelectionPointer(id, displayIdx, previewable, gridSelectionAnchorRef, e);
                    }}
                  >
                    <button
                      type="button"
                      className={`absolute top-0 left-0 z-20 flex h-9 w-9 items-center justify-center border-0 cursor-pointer rounded-br-lg ${
                        selected ? "bg-cyan-900/80" : "bg-slate-900/75 hover:bg-slate-800/90"
                      }`}
                      aria-pressed={selected}
                      aria-label={selected ? "Deselect" : "Select"}
                      title="Toggle · Ctrl/Cmd+click or right-click · Shift+click or right-click for range"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      }}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleMediaSelectionPointer(id, displayIdx, previewable, gridSelectionAnchorRef, e);
                      }}
                    >
                      <span
                        className={`flex h-5 w-5 items-center justify-center rounded border-2 ${
                          selected ? "border-cyan-300 bg-cyan-600" : "border-slate-400 bg-slate-950/90"
                        }`}
                        aria-hidden
                      >
                        {selected ? (
                          <svg viewBox="0 0 12 12" className="h-3 w-3 text-white" fill="none" stroke="currentColor" strokeWidth="2.5">
                            <path d="M2 6l3 3 5-6" />
                          </svg>
                        ) : null}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="absolute inset-0 z-10 p-0 border-0 cursor-pointer bg-transparent"
                      aria-label={`Media ${id}, ${poolLabel}. Toggle selection; double-click for suite.`}
                      onClick={(e) => handleMediaSelectionPointer(id, displayIdx, previewable, gridSelectionAnchorRef, e)}
                    >
                      <MediaThumbnailCell
                        mediaId={id}
                        mediaType={String(m.media_type || "")}
                        className="w-full h-full object-cover pointer-events-none"
                        disableFetch={fastRebuildMode}
                      />
                    </button>
                    <div
                      className="pointer-events-none absolute bottom-0 left-0 right-0 z-[15] bg-slate-950/85 px-1 py-0.5 text-[10px] leading-tight text-slate-200 opacity-0 transition-opacity group-hover:opacity-100"
                      aria-hidden="true"
                    >
                      <span className="font-medium text-cyan-200/95">{poolLabel}</span>
                      <span className="text-slate-500"> · </span>
                      <span>{statusLabel}</span>
                      {tierLabel ? (
                        <>
                          <span className="text-slate-500"> · </span>
                          <span className="text-amber-200/90">{tierLabel}</span>
                        </>
                      ) : null}
                      {tagsHint ? (
                        <>
                          <span className="text-slate-500"> · </span>
                          <span className="text-slate-400 truncate block">{tagsHint}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      <div className={`overflow-x-auto ${viewMode === "grid" ? "hidden" : ""}`}>
        <table className="w-full border border-slate-600 rounded-lg overflow-hidden">
          <thead className="bg-slate-700">
            <tr>
              <th className="text-left p-0 w-14 align-stretch">
                <label className="flex h-full min-h-[2.75rem] cursor-pointer items-center justify-center bg-slate-700/50 hover:bg-slate-600/40">
                  <input
                    type="checkbox"
                    className="h-5 w-5 shrink-0 cursor-pointer rounded border-slate-400 bg-slate-900 text-cyan-600"
                    checked={
                      selectedIds.length > 0 && mediaRows.every((m) => selectedIds.includes(Number(m.id)))
                    }
                    ref={(el) => {
                      if (!el) return;
                      el.indeterminate = selectedIds.length > 0 && selectedIds.length < mediaRows.length;
                    }}
                    onChange={(e) => (e.target.checked ? selectAllCurrent() : clearSelection())}
                    title="Select all on page"
                  />
                </label>
              </th>
              <th className="text-left p-3">Thumbnail</th>
              <th className="text-left p-3">ID</th>
              <th className="text-left p-3">Type</th>
              <th className="text-left p-3">Status</th>
              <th className="text-left p-3">Source</th>
              <th className="text-left p-3">Pool</th>
              <th className="text-left p-3">Tags</th>
              <th className="text-left p-3" title="From vision auto-tag">
                Tier
              </th>
              <th className="text-left p-3" title="Per-pool deduplication key">
                Dedup
              </th>
              <th className="text-left p-3">Created</th>
              <th className="text-left p-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {mediaRows.map((m, displayIdx) => {
              const rowId = Number(m.id);
              const rowSelected = selectedIds.includes(rowId);
              return (
              <tr
                key={String(m.id)}
                className={`border-t border-slate-600 hover:bg-slate-800/50 ${
                  rowSelected ? "bg-cyan-950/35 ring-1 ring-inset ring-cyan-800/40" : ""
                } ${canPreviewInGallery(m) ? "cursor-pointer" : "cursor-default"}`}
                onClick={(e) => {
                  const t = e.target as HTMLElement;
                  if (t.closest("input, button, textarea, a, label")) return;
                  if (!canPreviewInGallery(m)) return;
                  openSuiteForId(rowId);
                }}
                onContextMenu={(e) => {
                  if (!e.shiftKey && !e.ctrlKey && !e.metaKey) return;
                  const t = e.target as HTMLElement;
                  if (t.closest("button") && !t.closest("[data-media-selection]")) return;
                  handleMediaSelectionPointer(rowId, displayIdx, mediaRows, listSelectionAnchorRef, e);
                }}
                title={
                  canPreviewInGallery(m)
                    ? "Click row for suite · Ctrl/Cmd+right-click toggle · Shift+right-click range · use left strip to select"
                    : "Ctrl/Cmd+right-click toggle · Shift+right-click range"
                }
              >
                <td className="p-0 w-14 align-stretch">
                  <MediaRowSelectionControl
                    selected={rowSelected}
                    title="Select · Ctrl/Cmd+click or right-click toggle · Shift+click or right-click range"
                    onPointer={(e) =>
                      handleMediaSelectionPointer(rowId, displayIdx, mediaRows, listSelectionAnchorRef, e)
                    }
                  />
                </td>
                <td className="p-3 w-[4.5rem]">
                  <div className="w-14 h-14 rounded overflow-hidden flex items-center justify-center border border-slate-600">
                    {canPreviewInGallery(m) ? (
                      <MediaThumbnailCell
                        mediaId={Number(m.id)}
                        mediaType={String(m.media_type || "")}
                        className="w-full h-full object-cover pointer-events-none"
                        disableFetch={fastRebuildMode}
                      />
                    ) : (
                      <span className="text-slate-500 text-xs px-1">{String(m.media_type || "—")}</span>
                    )}
                  </div>
                </td>
                <td className="p-3">{String(m.id)}</td>
                <td className="p-3">{String(m.media_type)}</td>
                <td className="p-3">
                  <span
                    className={`px-2 py-0.5 rounded text-sm ${
                      m.status === "approved"
                        ? "bg-green-900/50 text-green-300"
                        : m.status === "posted"
                          ? "bg-blue-900/50 text-blue-300"
                          : m.status === "rejected"
                            ? "bg-red-900/50 text-red-300"
                            : "bg-amber-900/50 text-amber-300"
                    }`}
                  >
                    {String(m.status)}
                  </span>
                </td>
                <td className="p-3 text-slate-400 truncate max-w-[120px]">{String(m.source_channel ?? "")}</td>
                <td className="p-3">
                  {poolMap[String(m.pool_id ?? "")] ?? String(m.pool_id ?? "-")}
                </td>
                <td className="p-3 text-slate-400 text-xs max-w-[140px] truncate" title={String(m.tags ?? "")}>
                  {m.tags ? String(m.tags) : "—"}
                </td>
                <td className="p-3 text-xs text-amber-200/90 capitalize">{m.content_tier ? String(m.content_tier) : "—"}</td>
                <td className="p-3 text-slate-500 font-mono text-[10px] max-w-[100px] truncate" title={String(m.file_unique_id ?? "")}>
                  {m.file_unique_id ? String(m.file_unique_id).slice(0, 16) + (String(m.file_unique_id).length > 16 ? "…" : "") : "—"}
                </td>
                <td className="p-3 text-slate-400 text-sm">{String(m.created_at ?? "").slice(0, 19)}</td>
                <td className="p-3">
                  {m.status === "pending" && (
                    <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          updateStatus.mutate({ id: Number(m.id), status: "approved" });
                        }}
                        disabled={updateStatus.isPending}
                        className="px-2 py-0.5 rounded text-sm bg-green-700 text-green-100 hover:bg-green-600 disabled:opacity-50"
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          updateStatus.mutate({ id: Number(m.id), status: "rejected" });
                        }}
                        disabled={updateStatus.isPending}
                        className="px-2 py-0.5 rounded text-sm bg-red-700 text-red-100 hover:bg-red-600 disabled:opacity-50"
                      >
                        Reject
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            );
            })}
          </tbody>
        </table>
      </div>
      {media.length === 0 && <p className="text-slate-500 mt-4">No media found.</p>}
      <div className="mt-8 pt-6 border-t border-slate-700">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-xl font-semibold">Pools & channels</h2>
          <InfoDisclosure>
            Pool/channel management lives here. Autonomous pool posting is disabled; use Scheduler for all planned
            publishing.
          </InfoDisclosure>
        </div>
        <ContentPools />
      </div>
    </div>
  );
}
