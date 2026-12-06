import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, Select } from "@tau/ui";
import {
  useI18n,
  type AudioPickerProps,
  type SelectedAudioItem,
  type SelectedVideoItem,
  type VideoPickerProps,
} from "@tau/plugins";
import { isBilibiliUrl, type VideoList } from "./api";
import { messages } from "./i18n";
import {
  readConfig,
  resolveBilibiliAudio,
  resolveBilibiliVideo,
  type BilibiliVariant,
} from "./provider";

type MediaItem = SelectedVideoItem & SelectedAudioItem;

interface ResolvedMedia {
  title: string;
  cover?: string;
  variants: readonly BilibiliVariant[];
  defaultVariant: number;
  list?: VideoList;
}

type BatchRowState =
  | { status: "pending" }
  | { status: "running" }
  | { status: "done"; item: MediaItem }
  | { status: "failed"; error: string };

function formatDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function BilibiliMediaPicker({
  mode,
  context,
  config: rawConfig,
  multiple,
  initialUrl = "",
  embedded = false,
  setLocked,
  onConfirm,
  onCancel,
}: (VideoPickerProps | AudioPickerProps) & { mode: "video" | "audio" }) {
  const { t } = useI18n(messages);
  const isAudio = mode === "audio";
  const config = useMemo(() => readConfig(rawConfig), [rawConfig]);
  const [url, setUrl] = useState(initialUrl);
  const [analyzing, setAnalyzing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<ResolvedMedia | null>(null);
  const [variant, setVariant] = useState(0);
  const [pickingList, setPickingList] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [batchRows, setBatchRows] = useState<Map<number, BatchRowState>>(() => new Map());
  const [batchRunning, setBatchRunning] = useState(false);
  const lastClickedRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);

  const resolveMedia = async (targetUrl: string, signal: AbortSignal): Promise<ResolvedMedia> => {
    if (isAudio) {
      const info = await resolveBilibiliAudio(targetUrl, config, context.fetch, signal);
      return {
        title: info.title,
        ...(info.cover ? { cover: info.cover } : {}),
        variants: [{ label: "", ref: info.ref }],
        defaultVariant: 0,
        ...(info.list ? { list: info.list } : {}),
      };
    }
    return resolveBilibiliVideo(targetUrl, config, context.fetch, signal);
  };

  useEffect(() => {
    setLocked?.(analyzing || submitting || batchRunning);
  }, [analyzing, submitting, batchRunning, setLocked]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    []
  );

  const reset = () => {
    if (submittingRef.current) return;
    abortRef.current?.abort();
    lastClickedRef.current = null;
    setResolved(null);
    setVariant(0);
    setPickingList(false);
    setSelected(new Set());
    setBatchRows(new Map());
    setBatchRunning(false);
    setError(null);
  };

  const analyze = async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      setError(t("picker.empty"));
      return;
    }
    if (!isBilibiliUrl(trimmed)) {
      setError(t("picker.invalid"));
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setAnalyzing(true);
    setError(null);
    try {
      const info = await resolveMedia(trimmed, controller.signal);
      if (controller.signal.aborted) return;
      if (!multiple && info.list && info.list.current === undefined) {
        setError(t(isAudio ? "picker.audio.listOnly" : "picker.listOnly"));
        return;
      }
      lastClickedRef.current = null;
      setResolved(info);
      setVariant(info.defaultVariant);
      if (multiple && info.list) {
        const initialSelection =
          info.list.current !== undefined ? new Set([info.list.current]) : new Set<number>();
        setSelected(initialSelection);
        setPickingList(info.list.current === undefined);
      }
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) setAnalyzing(false);
    }
  };

  const confirmSingle = async () => {
    if (!resolved || submittingRef.current) return;
    const chosen = resolved.variants[variant] ?? resolved.variants[0];
    if (!chosen) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm({
        items: [
          {
            title: resolved.title,
            ...(resolved.cover ? { cover: resolved.cover } : {}),
            url: url.trim(),
            ref: chosen.ref,
          },
        ],
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const toggleIndex = (index: number, shiftKey = false) => {
    if (batchRunning || submittingRef.current) return;
    const anchor = lastClickedRef.current;
    lastClickedRef.current = index;
    setSelected(prev => {
      const next = new Set(prev);
      if (shiftKey && anchor !== null) {
        const start = Math.max(0, Math.min(anchor, index));
        const end = Math.min((resolved?.list?.items.length ?? 0) - 1, Math.max(anchor, index));
        const shouldSelect = !prev.has(index);
        for (let i = start; i <= end; i += 1) {
          if (shouldSelect) next.add(i);
          else next.delete(i);
        }
      } else if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const runBatch = async (indexes: number[]) => {
    if (!resolved?.list || indexes.length === 0 || submittingRef.current) return;
    submittingRef.current = true;
    try {
      const list = resolved.list;
      const ordered = [...indexes].sort((a, b) => a - b);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setBatchRunning(true);
      setError(null);

      const rows = new Map<number, BatchRowState>(batchRows);
      for (const idx of ordered) {
        if (rows.get(idx)?.status !== "done") rows.set(idx, { status: "pending" });
      }
      setBatchRows(new Map(rows));

      for (const idx of ordered) {
        if (controller.signal.aborted) break;
        if (rows.get(idx)?.status === "done") continue;
        const entry = list.items[idx];
        if (!entry) continue;
        rows.set(idx, { status: "running" });
        setBatchRows(new Map(rows));
        try {
          const info = await resolveMedia(entry.url, controller.signal);
          const chosen = info.variants[info.defaultVariant] ?? info.variants[0];
          rows.set(idx, {
            status: "done",
            item: {
              title: info.title || entry.title,
              ...(info.cover || entry.cover ? { cover: info.cover || entry.cover } : {}),
              url: entry.url,
              ref: chosen.ref,
            },
          });
        } catch (caught) {
          if (controller.signal.aborted) break;
          rows.set(idx, {
            status: "failed",
            error: caught instanceof Error ? caught.message : String(caught),
          });
        }
        setBatchRows(new Map(rows));
      }

      setBatchRunning(false);
      if (abortRef.current === controller) abortRef.current = null;

      const failed = [...rows.values()].filter(row => row.status === "failed").length;
      const doneItems = [...rows.entries()]
        .filter(
          (entry): entry is [number, Extract<BatchRowState, { status: "done" }>] =>
            entry[1].status === "done"
        )
        .sort(([a], [b]) => a - b)
        .map(([, row]) => row.item);

      if (!controller.signal.aborted && failed === 0 && doneItems.length > 0) {
        setSubmitting(true);
        try {
          await onConfirm({ items: doneItems, groupTitle: list.title });
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          setSubmitting(false);
        }
      }
    } finally {
      submittingRef.current = false;
      setBatchRunning(false);
    }
  };

  const commitResolvedBatch = async () => {
    if (!resolved?.list || submittingRef.current) return;
    const doneItems = [...batchRows.entries()]
      .filter(
        (entry): entry is [number, Extract<BatchRowState, { status: "done" }>] =>
          entry[1].status === "done"
      )
      .sort(([a], [b]) => a - b)
      .map(([, row]) => row.item);
    if (!doneItems.length) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm({ items: doneItems, groupTitle: resolved.list.title });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (resolved && pickingList && resolved.list) {
    const list = resolved.list;
    const allSelected = selected.size === list.items.length && list.items.length > 0;
    const failedIndexes = [...batchRows.entries()]
      .filter(([, row]) => row.status === "failed")
      .map(([idx]) => idx);
    const doneCount = [...batchRows.values()].filter(row => row.status === "done").length;
    const hasProgress = batchRows.size > 0;

    return (
      <div className="flex flex-col gap-3.5">
        <div className="border-line-1 rounded-tau-md overflow-hidden border">
          <div className="border-line-1 bg-surface-subtle flex items-center justify-between gap-2 border-b px-3 py-2 text-[12px]">
            <span className="text-ink-2 truncate font-medium">
              {list.label}「{list.title}」
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-ink-3 tabular-nums">
                {t("picker.selectedCount", { count: selected.size, total: list.items.length })}
              </span>
              {!hasProgress && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setSelected(
                      allSelected ? new Set() : new Set(list.items.map((_, index) => index))
                    )
                  }
                >
                  {allSelected ? t("picker.clearAll") : t("picker.selectAll")}
                </Button>
              )}
            </div>
          </div>
          <div className="max-h-[280px] overflow-y-auto">
            {list.items.map((item, index) => {
              const checked = selected.has(index);
              const row = batchRows.get(index);
              const duration = formatDuration(item.duration);
              return (
                <div
                  key={`${item.url}-${index}`}
                  role="checkbox"
                  tabIndex={0}
                  aria-checked={checked}
                  onClick={event => !hasProgress && toggleIndex(index, event.shiftKey)}
                  onKeyDown={event => {
                    if (hasProgress || event.repeat) return;
                    if (event.key === " " || event.key === "Enter") {
                      event.preventDefault();
                      toggleIndex(index, event.shiftKey);
                    }
                  }}
                  className={`border-line-1/60 flex items-center gap-2.5 border-b px-3 py-2 text-[13px] last:border-b-0 ${
                    !hasProgress ? "hover:bg-hover cursor-pointer" : ""
                  } ${checked ? "bg-accent-soft/50" : ""}`}
                >
                  <input
                    type="checkbox"
                    tabIndex={-1}
                    checked={checked}
                    disabled={hasProgress}
                    onChange={() => undefined}
                    className="accent-accent size-3.5 shrink-0"
                  />
                  <span className="text-ink-1 min-w-0 flex-1 truncate">{item.title}</span>
                  {row ? (
                    <span
                      className={`shrink-0 text-[11.5px] ${
                        row.status === "failed"
                          ? "text-danger"
                          : row.status === "done"
                            ? "text-ok"
                            : "text-ink-3"
                      }`}
                      title={row.status === "failed" ? row.error : undefined}
                    >
                      {row.status === "running"
                        ? t("picker.rowResolving")
                        : row.status === "done"
                          ? t("picker.rowDone")
                          : row.status === "failed"
                            ? t("picker.rowFailed")
                            : t("picker.rowPending")}
                    </span>
                  ) : (
                    duration && (
                      <span className="text-ink-3 shrink-0 font-mono text-[11.5px] tabular-nums">
                        {duration}
                      </span>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {error && <p className="text-danger m-0 text-[12.5px]">{error}</p>}
        <div className="flex items-center justify-between gap-2 pt-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={batchRunning || submitting}
            onClick={() => {
              if (list.current === undefined) reset();
              else {
                setBatchRows(new Map());
                setPickingList(false);
              }
            }}
          >
            {t("picker.back")}
          </Button>
          <div className="flex items-center gap-2">
            {batchRunning ? (
              <Button size="sm" variant="secondary" onClick={() => abortRef.current?.abort()}>
                {t("picker.stop")}
              </Button>
            ) : hasProgress ? (
              <>
                {failedIndexes.length > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={submitting}
                    onClick={() => void runBatch(failedIndexes)}
                  >
                    {t("picker.retryFailed", { count: failedIndexes.length })}
                  </Button>
                )}
                {doneCount > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={submitting}
                    onClick={() => void commitResolvedBatch()}
                  >
                    {t("picker.addMany", { count: doneCount })}
                  </Button>
                )}
              </>
            ) : (
              <>
                {!embedded && (
                  <Button size="sm" variant="secondary" onClick={onCancel}>
                    {t("picker.cancel")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={selected.size === 0 || submitting}
                  onClick={() => void runBatch([...selected])}
                >
                  {t("picker.addMany", { count: selected.size })}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (resolved) {
    return (
      <div className="flex flex-col gap-3.5">
        <div className="border-line-1 bg-surface-subtle rounded-tau-md flex items-center gap-3 border p-2.5">
          {resolved.cover && (
            <img
              src={resolved.cover}
              alt={resolved.title}
              referrerPolicy="no-referrer"
              className="rounded-tau-sm h-[54px] w-24 shrink-0 object-cover"
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 truncate text-[13.5px] font-semibold" title={resolved.title}>
              {resolved.title}
            </div>
            <div className="text-ink-3 text-[12px]">Bilibili</div>
          </div>
          <Button size="sm" variant="ghost" disabled={submitting} onClick={reset}>
            {t("picker.change")}
          </Button>
        </div>

        {!isAudio && resolved.variants.length > 1 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-ink-2 text-[12px] font-medium">{t("picker.quality")}</span>
            <Select
              aria-label={t("picker.quality")}
              disabled={submitting}
              value={variant}
              onValueChange={value => setVariant(value)}
              options={resolved.variants.map((item, index) => ({
                value: index,
                label: item.hint ? `${item.label} · ${item.hint}` : item.label,
              }))}
            />
          </div>
        )}

        {multiple && resolved.list && (
          <div className="border-accent/25 bg-accent-soft/60 rounded-tau-sm flex items-center justify-between gap-2 border px-3 py-2 text-[12.5px]">
            <span className="text-ink-1 truncate">
              {t("picker.partOf", {
                label: resolved.list.label,
                title: resolved.list.title,
                count: resolved.list.items.length,
              })}
            </span>
            <Button
              size="sm"
              variant="secondary"
              disabled={submitting}
              onClick={() => setPickingList(true)}
            >
              {t("picker.pickMany")}
            </Button>
          </div>
        )}

        {error && <p className="text-danger m-0 text-[12.5px]">{error}</p>}

        <div className="flex items-center justify-end gap-2 pt-1">
          {!embedded && (
            <Button size="sm" variant="secondary" disabled={submitting} onClick={onCancel}>
              {t("picker.cancel")}
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            loading={submitting}
            onClick={() => void confirmSingle()}
          >
            {t(isAudio ? "picker.audio.confirm" : "picker.confirm")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3.5">
      <label className="flex flex-col gap-1.5">
        <span className="text-ink-2 text-[12px] font-medium">{t("picker.urlLabel")}</span>
        <Input
          type="url"
          value={url}
          disabled={analyzing}
          placeholder="https://www.bilibili.com/video/BV..."
          onChange={event => {
            setUrl(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && !analyzing) void analyze();
          }}
        />
      </label>
      {error && <p className="text-danger m-0 text-[12.5px]">{error}</p>}
      <div className="flex items-center justify-end gap-2 pt-1">
        {!embedded && (
          <Button size="sm" variant="secondary" disabled={analyzing} onClick={onCancel}>
            {t("picker.cancel")}
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          loading={analyzing}
          disabled={!url.trim()}
          onClick={() => void analyze()}
        >
          {t(isAudio ? "picker.audio.analyze" : "picker.analyze")}
        </Button>
      </div>
    </div>
  );
}

export function BilibiliPicker(props: VideoPickerProps) {
  return <BilibiliMediaPicker {...props} mode="video" />;
}

export function BilibiliAudioPicker(props: AudioPickerProps) {
  return <BilibiliMediaPicker {...props} mode="audio" />;
}
