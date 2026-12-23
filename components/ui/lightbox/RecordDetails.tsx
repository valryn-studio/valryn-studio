import React, { useEffect, useState } from "react";
import type { AssociatedTarget } from "@/components/sequence/take-chains";
import { mediaRequestUrl, mediaThumbRequestUrl } from "@/src/media/media-url";
import type { MediaRecord, MediaRecordRef, MediaUsedByItem } from "@/src/server/media/record";
import { REVIEW_PASS } from "@/src/media/review";
import { t, useT } from "@/src/i18n";
import { Icon, ICON_STROKE } from "../icons";
import { useMediaName } from "../media-names";
import { formatMediaTimestamp } from "../timestamps";
import type { MediaLightboxInfo } from "./types";

export type RecordState = { status: "idle" | "loading" | "error"; record: null } | { status: "ready"; record: MediaRecord };

/** Fetch one media record; a stale answer never replaces the one being shown. */
export function useMediaRecord(projectId: string | null | undefined, mediaId: string | null | undefined, enabled: boolean) {
  const [state, setState] = useState<RecordState>({ status: "idle", record: null });
  useEffect(() => {
    if (!enabled || !projectId || !mediaId) {
      setState({ status: "idle", record: null });
      return;
    }
    let live = true;
    setState({ status: "loading", record: null });
    fetch(`/api/projects/${projectId}/media/${encodeURIComponent(mediaId)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (live) setState({ status: "ready", record: data.record });
      })
      .catch(() => {
        if (live) setState({ status: "error", record: null });
      });
    return () => {
      live = false;
    };
  }, [projectId, mediaId, enabled]);
  return state;
}

function formatCost(cost: MediaLightboxInfo["cost"]): string {
  if (cost === null) return t("createBar.estimateUnavailable");
  if (typeof cost === "object" && cost && "usd" in cost)
    return `$${cost.usd.toFixed(4)} · ${cost.basis === "measured" ? t("cost.measured") : cost.basis === "estimated" ? t("cost.estimated") : cost.basis}`;
  return String(cost);
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1">
      <span className="text-2xs text-ink-faint flex-none">{label}</span>
      <span className="text-2xs text-white/90 text-right min-w-0 break-words">{children}</span>
    </div>
  );
}

function PanelSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="pt-4 mt-4 border-t border-white/10 first:mt-0 first:pt-0 first:border-t-0">
      <h3 className="text-2xs uppercase tracking-wider text-ink-faint mb-2">{title}</h3>
      {children}
    </section>
  );
}

function RefTile({ item, onOpen }: { item: MediaRecordRef; onOpen: (item: MediaRecordRef) => void }) {
  const t = useT();
  const shownName = useMediaName()(item.name);
  const missing = item.status === "missing";
  const thumb = missing
    ? null
    : item.kind === "video"
      ? mediaThumbRequestUrl(item.file_path)
      : item.kind === "image"
        ? mediaRequestUrl(item.file_path)
        : null;
  return (
    <button
      type="button"
      disabled={missing}
      onClick={() => onOpen(item)}
      title={missing ? t("lightbox.noLongerInProject", { name: shownName }) : shownName}
      className="group/ref w-[76px] flex-none text-left disabled:cursor-not-allowed cursor-pointer"
    >
      <div className="relative w-[76px] h-[76px] rounded-xl overflow-hidden bg-white/5 border border-white/10 group-hover/ref:border-white/40 transition-colors flex items-center justify-center">
        {thumb ? (
          <img src={thumb} alt={shownName} loading="lazy" className="w-full h-full object-cover" />
        ) : missing ? (
          <Icon.warning size={16} strokeWidth={ICON_STROKE} className="text-white/40" />
        ) : (
          <Icon.audio size={16} strokeWidth={ICON_STROKE} className="text-white/60" />
        )}
        {item.status === "changed" && (
          <span className="absolute inset-x-0 bottom-0 bg-black/80 text-warn text-2xs text-center py-0.5">{t("lightbox.changed")}</span>
        )}
      </div>
      <div className="mt-1 text-2xs text-white/60 truncate">{missing ? t("lightbox.missing") : shownName}</div>
    </button>
  );
}

/** The scene, shot or asset a file made from this one belongs to, or null for a loose file. */
function targetOf(item: MediaUsedByItem): AssociatedTarget | null {
  if (item.shot_id && item.scene_id) {
    return {
      kind: "shot",
      sceneId: item.scene_id,
      shotId: item.shot_id,
      shotTab: item.kind === "board" ? "storyboards" : item.kind === "audio" ? "audio" : "videos",
    };
  }
  if (item.asset_id && item.asset_kind) return { kind: "asset", assetId: item.asset_id, assetKind: item.asset_kind };
  return item.scene_id ? { kind: "scene", sceneId: item.scene_id } : null;
}

/** The files made from this one, each a way to where it is. */
function UsedBySection({ items, onNavigate }: { items: MediaUsedByItem[]; onNavigate?: (target: AssociatedTarget) => void }) {
  const t = useT();
  const mediaName = useMediaName();
  return (
    <PanelSection title={`${t("lightbox.usedBy")} (${items.length})`}>
      <div className="space-y-1.5">
        {items.map((item) => {
          const target = targetOf(item);
          const ItemIcon = item.kind === "take" || item.kind === "video" ? Icon.video : item.kind === "audio" ? Icon.audio : Icon.image;
          return target && onNavigate ? (
            <button
              key={item.path}
              type="button"
              onClick={() => onNavigate(target)}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-left text-xs text-white/85 hover:text-white transition-colors cursor-pointer"
            >
              <ItemIcon size={13} strokeWidth={ICON_STROKE} className="text-white/50 flex-none" />
              <span className="truncate flex-1">{mediaName(item.label)}</span>
              <Icon.stepForward size={12} strokeWidth={ICON_STROKE} className="text-white/40 flex-none" />
            </button>
          ) : (
            <div
              key={item.path}
              className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs text-white/75"
            >
              <ItemIcon size={13} strokeWidth={ICON_STROKE} className="text-white/40 flex-none" />
              <span className="truncate flex-1">{mediaName(item.label)}</span>
            </div>
          );
        })}
      </div>
    </PanelSection>
  );
}

/** How the file was made: from its record once read, else from what the caller knows. */
export function RecordDetails({
  state,
  info,
  hasRecordSource,
  onOpenRef,
  onNavigate,
}: {
  state: RecordState;
  info: MediaLightboxInfo;
  /** A record is being read, so nothing is claimed about the prompt until it arrives. */
  hasRecordSource: boolean;
  onOpenRef: (item: MediaRecordRef) => void;
  onNavigate?: (target: AssociatedTarget) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (key: string, text: string) => {
    // Copied shows only once the clipboard took it; a refused write (no permission, no focus) shows nothing.
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(key);
        setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
      },
      () => {},
    );
  };
  const record = state.status === "ready" ? state.record : null;

  // A record, once read, is the only source for what the media was made from.
  const uploaded = record?.origin === "uploaded";
  const width = record?.width ?? info.width;
  const height = record?.height ?? info.height;
  const duration = record?.duration_s ?? info.duration_s;
  const created = record?.created_at ?? info.created_at;
  const provider = record ? record.provider : info.provider;
  const model = record ? record.model : info.model;
  const seed = record ? record.seed : info.seed;
  const requestId = record ? record.request_id : info.request_id;
  const cost = record ? record.cost : info.cost;
  const prompt = record ? record.prompt : hasRecordSource ? null : (info.prompt ?? null);
  const frames = record && !uploaded ? [record.frames.start, record.frames.end] : [];
  const references = record && !uploaded ? record.references : [];
  const originLabel = record ? (uploaded ? t("lightbox.uploaded") : t("lightbox.generated")) : info.source || info.origin || null;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-5 pb-6 select-text">
      <PanelSection title={t("lightbox.details")}>
        {state.status === "loading" && <p className="text-2xs text-ink-faint py-1">{t("lightbox.readingRecord")}</p>}
        {originLabel && <DetailRow label={t("lightbox.source")}>{originLabel}</DetailRow>}
        {!record && info.job_origin && <DetailRow label={t("lightbox.jobOrigin")}>{info.job_origin}</DetailRow>}
        {(provider || model) && (
          <DetailRow label={t("lightbox.model")}>
            <span className="font-mono">{[provider, model].filter(Boolean).join(" · ")}</span>
          </DetailRow>
        )}
        {(info.resolution || (width && height)) && (
          <DetailRow label={t("lightbox.resolution")}>
            <span className="font-mono">{info.resolution || `${width}×${height}`}</span>
          </DetailRow>
        )}
        {duration !== undefined && duration !== null && (
          <DetailRow label={t("lightbox.duration")}>
            <span className="font-mono">{t("jobs.durationSeconds", { s: Math.round(duration) })}</span>
          </DetailRow>
        )}
        {seed !== undefined && seed !== null && (
          <DetailRow label={t("lightbox.seed")}>
            <span className="font-mono">{seed}</span>
          </DetailRow>
        )}
        {!uploaded && cost !== undefined && (
          <DetailRow label={t("lightbox.cost")}>
            <span className="font-mono">{formatCost(cost)}</span>
          </DetailRow>
        )}
        {created && <DetailRow label={t("lightbox.created")}>{formatMediaTimestamp(created)}</DetailRow>}
        {info.fileSize && <DetailRow label={t("lightbox.size")}>{info.fileSize}</DetailRow>}
        {requestId && (
          <DetailRow label={t("lightbox.requestId")}>
            <span className="inline-flex items-center gap-1.5 font-mono">
              <span className="truncate max-w-[150px]" title={requestId}>
                {requestId}
              </span>
              <button
                type="button"
                onClick={() => copy("request", requestId)}
                className="p-0.5 rounded hover:bg-white/10 text-white/60 hover:text-white transition-colors cursor-pointer"
                title={t("lightbox.copyRequestId")}
              >
                {copied === "request" ? (
                  <Icon.check size={11} strokeWidth={2} className="text-accent" />
                ) : (
                  <Icon.copy size={11} strokeWidth={ICON_STROKE} />
                )}
              </button>
            </span>
          </DetailRow>
        )}
        {(info.filename || record) && (
          <DetailRow label={t("lightbox.file")}>
            <span className="font-mono break-all">{info.filename || record?.file_path.split("/").pop()}</span>
          </DetailRow>
        )}
      </PanelSection>

      {frames.some(Boolean) && (
        <PanelSection title={t("lightbox.frames")}>
          <div className="flex items-start gap-2">
            {frames[0] ? (
              <RefTile item={frames[0]} onOpen={onOpenRef} />
            ) : (
              <div className="w-[76px] h-[76px] rounded-xl border border-dashed border-white/15 flex items-center justify-center text-2xs text-ink-faint">
                {t("lightbox.noStart")}
              </div>
            )}
            <Icon.arrow size={14} strokeWidth={ICON_STROKE} className="text-white/40 mt-[31px] flex-none" />
            {frames[1] ? (
              <RefTile item={frames[1]} onOpen={onOpenRef} />
            ) : (
              <div className="w-[76px] h-[76px] rounded-xl border border-dashed border-white/15 flex items-center justify-center text-2xs text-ink-faint">
                {t("lightbox.noEnd")}
              </div>
            )}
          </div>
        </PanelSection>
      )}

      {references.length > 0 && (
        <PanelSection title={t("lightbox.references")}>
          <div className="flex flex-wrap gap-2">
            {references.map((item) => (
              <RefTile key={item.file_path} item={item} onOpen={onOpenRef} />
            ))}
          </div>
        </PanelSection>
      )}

      {record?.used_by && record.used_by.length > 0 && <UsedBySection items={record.used_by} onNavigate={onNavigate} />}

      {!uploaded && prompt && (
        <PanelSection title={t("lightbox.prompt")}>
          <div className="relative">
            <button
              type="button"
              onClick={() => copy("prompt", prompt)}
              className="absolute top-2 right-2 px-2 py-0.5 rounded-full bg-white/10 hover:bg-white/20 text-2xs text-white/80 transition-colors cursor-pointer"
              title={t("lightbox.copyPrompt")}
            >
              {copied === "prompt" ? t("common.copied") : t("common.copy")}
            </button>
            <div className="text-xs text-white/85 bg-white/5 border border-white/10 p-3 pr-14 rounded-xl max-h-[45vh] overflow-y-auto leading-relaxed whitespace-pre-wrap break-words">
              {prompt}
            </div>
          </div>
        </PanelSection>
      )}

      {record?.review && (
        <PanelSection title={t("lightbox.review")}>
          <DetailRow label={t("lightbox.score")}>
            <span className="font-mono">{record.review.score}</span>
            <span className={record.review.passed ? "text-white/60" : "text-warn"}>
              {" · "}
              {record.review.passed ? t("lightbox.reviewPassed") : t("lightbox.reviewUnder", { pass: REVIEW_PASS })}
            </span>
          </DetailRow>
          <DetailRow label={t("lightbox.faithfulness")}>
            <span className="font-mono">{record.review.faithfulness}</span>
          </DetailRow>
          <DetailRow label={t("lightbox.look")}>
            <span className="font-mono">{record.review.look}</span>
          </DetailRow>
          {record.review.motion !== undefined && (
            <DetailRow label={t("lightbox.motion")}>
              <span className="font-mono">{record.review.motion}</span>
            </DetailRow>
          )}
          {record.review.blocker && (
            <DetailRow label={t("lightbox.blocker")}>
              {record.review.blocker === "unusable" ? t("lightbox.blockerUnusable") : t("lightbox.blockerFixable")}
            </DetailRow>
          )}
          <DetailRow label={t("lightbox.reviewed")}>{formatMediaTimestamp(record.review.reviewed_at)}</DetailRow>
          <p className="mt-2 text-xs text-white/85 bg-white/5 border border-white/10 p-3 rounded-xl leading-relaxed whitespace-pre-wrap break-words">
            {record.review.note}
          </p>
        </PanelSection>
      )}

      {state.status === "error" && <p className="mt-4 text-2xs text-ink-faint">{t("lightbox.recordUnreadable")}</p>}
    </div>
  );
}
