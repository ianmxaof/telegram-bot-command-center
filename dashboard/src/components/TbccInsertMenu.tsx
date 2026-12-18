import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { captionSnippetMenuLabel, useCaptionSnippets } from "../hooks/useCaptionSnippets";
import { insertSnippetAtActiveTarget } from "../utils/snippetInsertBridge";

function applyInsert(text: string, onInsert: (t: string) => void) {
  const chunk = String(text || "").trim();
  if (!chunk) return;
  if (!insertSnippetAtActiveTarget(chunk)) onInsert(chunk);
}

type ChannelRow = Record<string, unknown>;
type PoolRow = Record<string, unknown>;

function channelLabel(c: ChannelRow): string {
  return String(c.name || c.identifier || `#${c.id}`);
}

function Section({
  title,
  children,
  bordered,
}: {
  title: string;
  children: ReactNode;
  bordered?: boolean;
}) {
  return (
    <div className={bordered ? "border-t border-slate-600/80 pt-1.5 mt-1.5" : ""}>
      <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">{title}</div>
      <div className="max-h-36 overflow-y-auto">{children}</div>
    </div>
  );
}

function ItemButton({ label, title, onClick }: { label: string; title?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title || label}
      className="block w-full text-left px-2 py-1.5 text-[11px] text-slate-200 hover:bg-slate-700/80 rounded truncate"
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/**
 * Insert dropdown: channel invite links (channels that have pools) and saved captions.
 * Inserts at the caret in the last-focused caption field when registered; otherwise calls onInsert.
 */
export function TbccInsertMenu({
  onInsert,
  disabled,
  channels = [],
  pools = [],
  className,
  buttonLabel = "Insert…",
}: {
  onInsert: (text: string) => void;
  disabled?: boolean;
  channels?: ChannelRow[];
  pools?: PoolRow[];
  className?: string;
  buttonLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const { snippets } = useCaptionSnippets();

  const channelIdsWithPools = useMemo(() => {
    const ids = new Set<number>();
    for (const p of pools) {
      const cid = Number(p.channel_id);
      if (Number.isFinite(cid) && cid > 0) ids.add(cid);
    }
    return ids;
  }, [pools]);

  const poolChannels = useMemo(() => {
    return channels.filter((c) => {
      const id = Number(c.id);
      const link = String(c.invite_link || "").trim();
      return link && channelIdsWithPools.has(id);
    });
  }, [channels, channelIdsWithPools]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const pick = (text: string) => {
    applyInsert(text, onInsert);
    setOpen(false);
  };

  const hasAny = poolChannels.length > 0 || snippets.length > 0;

  return (
    <div ref={rootRef} className={`relative inline-block text-left ${className ?? ""}`}>
      <button
        type="button"
        disabled={disabled}
        title="Insert a channel invite link or saved caption at the cursor"
        aria-expanded={open}
        aria-haspopup="listbox"
        className="text-[11px] bg-slate-800 border border-slate-600 rounded px-2 py-1 text-cyan-300 hover:bg-slate-700/80 disabled:opacity-40 whitespace-nowrap"
        onClick={() => setOpen((v) => !v)}
      >
        {buttonLabel}
      </button>
      {open ? (
        <div
          role="listbox"
          className="absolute right-0 top-full z-[118] mt-1 w-[min(100vw-1.5rem,20rem)] max-h-[min(70vh,22rem)] overflow-y-auto rounded-lg border border-slate-600 bg-slate-900 shadow-xl py-1"
        >
          {!hasAny ? (
            <p className="px-2 py-2 text-[11px] text-slate-500">
              Nothing saved yet. Add captions with the caption library, or set an invite link on a channel that has a
              pool.
            </p>
          ) : null}

          {poolChannels.length > 0 ? (
            <Section title="Channel invites">
              {poolChannels.map((c) => {
                const link = String(c.invite_link || "").trim();
                return (
                  <ItemButton
                    key={String(c.id)}
                    label={channelLabel(c)}
                    title={`Insert invite link for ${channelLabel(c)}`}
                    onClick={() => pick(link)}
                  />
                );
              })}
            </Section>
          ) : null}

          {snippets.length > 0 ? (
            <Section
              title="Captions"
              bordered={poolChannels.length > 0}
            >
              {snippets.map((s) => (
                <ItemButton
                  key={String(s.id)}
                  label={captionSnippetMenuLabel(s)}
                  onClick={() => pick(s.body)}
                />
              ))}
            </Section>
          ) : null}

        </div>
      ) : null}
    </div>
  );
}
