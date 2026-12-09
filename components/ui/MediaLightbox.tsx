"use client";

import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, ICON_STROKE } from "./icons";
import { useDialogFocus } from "./useDialogFocus";
import { ContextPlayer, type ContextClip } from "./ContextPlayer";
import { formatMediaTimestamp } from "./timestamps";
import { mediaRequestUrl, mediaThumbRequestUrl } from "@/src/media/media-url";
import type { MediaRecord, MediaRecordRef } from "@/src/server/media/record";
import { REVIEW_PASS } from "@/src/server/media/review";
import { useMediaName } from "@/components/ui/media-names";
import { t, useT } from "@/src/i18n";

export interface MediaLightboxAction {
  label: string;
  icon?: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  onClick?: () => void;
  href?: string;
  download?: boolean | string;
  tone?: "default" | "primary" | "danger";
  disabled?: boolean;
}

export interface MediaLightboxToolGroup {
  label: string;
  icon?: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  items: MediaLightboxAction[];
}

export interface MediaLightboxInfo {
  filename?: string | null;
  created_at?: string | null;
  width?: number | null;
  height?: number | null;
  duration_s?: number | null;
  source?: string | null;
  fileSize?: string | null;
  prompt?: string | null;
  label?: string | null;
  provider?: string | null;
  model?: string | null;
  seed?: number | null;
  resolution?: string | null;
  cost?: { usd: number; basis: string } | number | string | null;
  request_id?: string | null;
  origin?: string | null;
  job_origin?: string | null;
  [key: string]: any;
}

/** One item of the list the lightbox was opened from, drawn as a strip under the stage. */
export interface MediaLightboxStripItem {
  id: string;
  thumb: string | null;
  label: string;
  current?: boolean;
  reviewScore?: number | null;
}

export interface MediaLightboxProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string | null;
  meta?: string | null;
  imgSrc?: string | null;
  videoSrc?: string | null;
  audioSrc?: string | null;

  /**
   * The media row this is. With both, the panel reads the generation record
   * (prompt, frames, references) instead of whatever the caller put in `info`.
   */
  projectId?: string | null;
  mediaId?: string | null;

  /** Details the record does not carry (file size, filename), and the fallback without a record. */
  info?: MediaLightboxInfo | null;

  /** Step through the list this was opened from. Arrow keys call these too. */
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;

  // Inline pencil edit of title
  onRename?: (newName: string) => Promise<void> | void;

  // Standalone favorite toggle
  isFavorite?: boolean;
  onToggleFavorite?: (favorite: boolean) => void;

  // Primary Reuse Prompt action
  onReusePrompt?: () => void;
  reusePromptTooltip?: string;

  // Category tool groups (e.g. Audio, Visual)
  toolGroups?: MediaLightboxToolGroup[];

  // Overflow / housekeeping actions for triple-dot ••• menu (e.g. Download, Delete)
  actions?: MediaLightboxAction[];

  // Fallback for direct flat tools if toolGroups not provided
  tools?: MediaLightboxAction[];

  /** The list it was opened from, as thumbnails; clicking one opens it. */
  strip?: MediaLightboxStripItem[];
  onStripPick?: (id: string) => void;

  /** A take's neighbours in the film, for In context: the shot before's end, the shot after's start. */
  context?: { take: ContextClip; before?: ContextClip | null; after?: ContextClip | null } | null;
}

type RecordState = { status: "idle" | "loading" | "error"; record: null } | { status: "ready"; record: MediaRecord };

/** Fetch one media record; a stale answer never replaces the one being shown. */
function useMediaRecord(projectId: string | null | undefined, mediaId: string | null | undefined, enabled: boolean) {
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
  if (typeof cost === "object" && cost && "usd" in cost) return `$${cost.usd.toFixed(4)} · ${cost.basis === "measured" ? t("cost.measured") : cost.basis === "estimated" ? t("cost.estimated") : cost.basis}`;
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

export function MediaLightbox({
  isOpen,
  onClose,
  title,
  meta,
  imgSrc,
  videoSrc,
  audioSrc,
  projectId,
  mediaId,
  info,
  onPrev,
  onNext,
  onRename,
  isFavorite,
  onToggleFavorite,
  onReusePrompt,
  reusePromptTooltip,
  toolGroups = [],
  actions = [],
  tools = [],
  strip,
  onStripPick,
  context,
}: MediaLightboxProps) {
  const t = useT();
  const mediaName = useMediaName();
  const [inContext, setInContext] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [activeGroupMenu, setActiveGroupMenu] = useState<string | null>(null);
  const [tripleDotOpen, setTripleDotOpen] = useState(false);
  const [isEditingName, setIsEditingName] = useState(false);
  const [draftName, setDraftName] = useState(title || "");
  const [copied, setCopied] = useState<string | null>(null);
  /** References opened from the panel, newest last. Read-only; Back pops one. */
  const [refStack, setRefStack] = useState<MediaRecordRef[]>([]);

  const openedRef = refStack.length > 0 ? refStack[refStack.length - 1] : null;
  const recordState = useMediaRecord(projectId, openedRef ? openedRef.id : mediaId, isOpen);
  const record = recordState.status === "ready" ? recordState.record : null;

  useEffect(() => {
    setDraftName(title || "");
    setIsEditingName(false);
  }, [title, isOpen]);

  useEffect(() => {
    setRefStack([]);
  }, [mediaId, isOpen]);

  // Each opening starts on the take itself; In context carries across the arrows, not into the next opening.
  useEffect(() => {
    if (isOpen) setInContext(false);
  }, [isOpen]);

  // The strip keeps the open item in view as the arrows step through it.
  useEffect(() => {
    stripRef.current?.querySelector<HTMLElement>("[aria-current='true']")?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [mediaId]);

  const menusOpen = Boolean(activeGroupMenu || tripleDotOpen);
  const handleCloseMenus = () => {
    setActiveGroupMenu(null);
    setTripleDotOpen(false);
  };

  // Escape unwinds one layer at a time: rename, menus, an opened reference, then the inspector.
  const handleEscape = () => {
    if (isEditingName) {
      setDraftName(title || "");
      setIsEditingName(false);
    } else if (menusOpen) {
      handleCloseMenus();
    } else if (refStack.length > 0) {
      setRefStack((stack) => stack.slice(0, -1));
    } else {
      onClose();
    }
  };
  const dialogRef = useDialogFocus<HTMLDivElement>(handleEscape, isOpen);

  const handleSaveName = async () => {
    if (!draftName.trim() || draftName.trim() === title) {
      setIsEditingName(false);
      return;
    }
    await onRename?.(draftName.trim());
    setIsEditingName(false);
  };

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditingName || refStack.length > 0) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      // A focused player seeks with the arrows; a field moves its caret.
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "VIDEO" || tag === "AUDIO") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" && onPrev) {
        e.preventDefault();
        onPrev();
      } else if (e.key === "ArrowRight" && onNext) {
        e.preventDefault();
        onNext();
      } else if (e.key.toLowerCase() === "f" && onToggleFavorite) {
        // Triage from the keyboard: F is the dock's heart, an explicit action like its click.
        e.preventDefault();
        onToggleFavorite(!isFavorite);
      } else if (e.key === " " && videoRef.current && tag !== "BUTTON") {
        e.preventDefault();
        if (videoRef.current.paused) videoRef.current.play().catch(() => {});
        else videoRef.current.pause();
      } else if (e.key.toLowerCase() === "k" && context) {
        e.preventDefault();
        setInContext((value) => !value);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isEditingName, refStack.length, onPrev, onNext, onToggleFavorite, isFavorite, context]);

  if (!isOpen) return null;

  const copy = (key: string, text: string) => {
    // Copied shows only once the clipboard took it; a refused write (no permission, no focus) shows nothing.
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(key);
      setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
    }, () => {});
  };

  // What the stage shows: the opened reference, or the media itself.
  const stage = openedRef
    ? {
        img: openedRef.kind === "image" ? mediaRequestUrl(openedRef.file_path) : null,
        video: openedRef.kind === "video" ? mediaRequestUrl(openedRef.file_path) : null,
        audio: openedRef.kind === "audio" ? mediaRequestUrl(openedRef.file_path) : null,
        title: openedRef.name,
      }
    : { img: imgSrc, video: videoSrc, audio: audioSrc, title: title };

  const effectiveToolGroups: MediaLightboxToolGroup[] =
    toolGroups.length > 0
      ? toolGroups
      : tools.length > 0
      ? [{ label: t("lightbox.tools"), icon: Icon.generate, items: tools }]
      : [];

  // An opened reference is read-only: the dock acts on the media it was opened from.
  const hasAnyFloatingControls =
    !openedRef &&
    (Boolean(onToggleFavorite) || effectiveToolGroups.length > 0 || Boolean(onReusePrompt) || actions.length > 0);

  // Panel data. A record, once read, is the only source for what the media was made from.
  const panelInfo: MediaLightboxInfo = openedRef ? {} : info || {};
  const uploaded = record?.origin === "uploaded";
  const width = record?.width ?? panelInfo.width;
  const height = record?.height ?? panelInfo.height;
  const duration = record?.duration_s ?? panelInfo.duration_s;
  const created = record?.created_at ?? panelInfo.created_at;
  const provider = record ? record.provider : panelInfo.provider;
  const model = record ? record.model : panelInfo.model;
  const seed = record ? record.seed : panelInfo.seed;
  const requestId = record ? record.request_id : panelInfo.request_id;
  const cost = record ? record.cost : panelInfo.cost;
  const hasRecordSource = Boolean(projectId && (openedRef ? openedRef.id : mediaId));
  const prompt = record ? record.prompt : hasRecordSource ? null : panelInfo.prompt ?? null;
  const frames = record && !uploaded ? [record.frames.start, record.frames.end] : [];
  const references = record && !uploaded ? record.references : [];
  const originLabel = record
    ? uploaded
      ? t("lightbox.uploaded")
      : t("lightbox.generated")
    : panelInfo.source || panelInfo.origin || null;

  // Portalled so no ancestor's stacking context (a sticky header, a transformed card) can sit above it.
  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={title || t("lightbox.mediaPreview")}
      className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col md:flex-row font-sans select-none animate-in fade-in duration-150"
      onClick={() => {
        if (menusOpen) handleCloseMenus();
      }}
    >
      {/* Stage */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col p-4 md:p-6">
        <div
          className="flex items-center gap-2.5 pb-3 text-xs border-b border-white/10 flex-none min-w-0"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => (openedRef ? setRefStack((stack) => stack.slice(0, -1)) : onClose())}
            className="p-1 rounded-full text-white/70 hover:text-white hover:bg-white/10 transition-colors flex-none cursor-pointer"
            title={t("lightbox.backTitle")}
            aria-label={t("lightbox.back")}
          >
            <Icon.chevron size={16} strokeWidth={ICON_STROKE} className="rotate-90" />
          </button>

          {openedRef ? (
            <div className="flex items-center gap-1.5 min-w-0 text-xs">
              <span className="text-white/50 truncate max-w-[40%]">{mediaName(title) || t("lightbox.media")}</span>
              <span className="text-white/30">/</span>
              <span className="font-medium text-white truncate">{mediaName(openedRef.name)}</span>
            </div>
          ) : isEditingName ? (
            <div className="flex items-center gap-1.5 min-w-0">
              <input
                type="text"
                autoFocus
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSaveName();
                }}
                className="bg-white/10 border border-white/25 rounded-md px-2.5 py-1 text-xs text-white font-mono focus:outline-none focus:border-white/60 min-w-[200px] max-w-md"
              />
              <button
                type="button"
                onClick={handleSaveName}
                className="p-1 rounded hover:bg-white/10 text-accent hover:text-accent/90 transition-colors cursor-pointer"
                title={t("lightbox.saveName")}
              >
                <Icon.check size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraftName(title || "");
                  setIsEditingName(false);
                }}
                className="p-1 rounded hover:bg-white/10 text-white/50 hover:text-white transition-colors cursor-pointer"
                title={t("lightbox.cancelEsc")}
              >
                <Icon.close size={14} strokeWidth={2} />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                onClick={() => onRename && setIsEditingName(true)}
                className={`font-medium text-white truncate tracking-wide text-xs ${
                  onRename ? "hover:text-white/80 cursor-pointer" : ""
                }`}
                title={onRename ? t("lightbox.clickToRename") : undefined}
              >
                {mediaName(draftName || title) || t("lightbox.mediaPreviewTitle")}
              </span>
              {onRename && (
                <button
                  type="button"
                  onClick={() => setIsEditingName(true)}
                  className="p-1 rounded text-white/40 hover:text-white hover:bg-white/10 transition-colors flex-none cursor-pointer"
                  title={t("lightbox.rename")}
                >
                  <Icon.edit size={12} strokeWidth={ICON_STROKE} />
                </button>
              )}
            </div>
          )}
          {!openedRef && context && (
            <button
              type="button"
              onClick={() => setInContext((value) => !value)}
              aria-pressed={inContext}
              className={`ml-auto flex-none px-3 py-1 rounded-full text-2xs transition-colors cursor-pointer ${
                inContext ? "bg-white text-black" : "text-white/70 hover:text-white bg-white/10 hover:bg-white/15"
              }`}
              title={t("lightbox.contextTitle")}
            >
              {t("lightbox.context")}
            </button>
          )}
        </div>

        <div className="flex-1 flex items-center justify-center min-h-0 py-4 overflow-hidden relative">
          {stage.audio ? (
            <div className="w-full max-w-xl bg-surface-1 border border-white/10 rounded-2xl p-8 flex flex-col items-center justify-center gap-6 shadow-2xl">
              <div className="w-full h-24 bg-black/40 border border-white/10 rounded-xl flex items-center justify-center gap-1.5 px-6">
                {[30, 55, 40, 80, 60, 95, 75, 45, 85, 65, 35, 90, 70, 50, 85, 40, 65, 50, 90, 45, 60, 30, 75, 55].map((h, i) => (
                  <div
                    key={i}
                    className="w-1.5 rounded-full bg-accent animate-pulse"
                    style={{ height: `${h}%`, animationDelay: `${(i % 6) * 120}ms` }}
                  />
                ))}
              </div>
              <div className="text-center space-y-1">
                <h3 className="text-sm font-medium text-white truncate max-w-md">{stage.title || t("lightbox.audioTrack")}</h3>
                {!openedRef && meta && <p className="text-xs text-white/60">{meta}</p>}
              </div>
              <audio key={stage.audio} src={stage.audio} controls autoPlay className="w-full h-10 rounded-lg" />
            </div>
          ) : stage.video && inContext && context && !openedRef ? (
            <ContextPlayer key={stage.video} take={context.take} before={context.before} after={context.after} />
          ) : stage.video ? (
            <video
              ref={openedRef ? undefined : videoRef}
              key={stage.video}
              src={stage.video}
              controls
              autoPlay
              loop
              className="max-h-full max-w-full rounded-2xl object-contain shadow-2xl bg-black/60"
            />
          ) : stage.img ? (
            <img
              src={stage.img}
              alt={stage.title || t("lightbox.preview")}
              className="max-h-full max-w-full rounded-2xl object-contain shadow-2xl bg-black/60"
            />
          ) : null}

          {!openedRef && onPrev && (
            <button
              type="button"
              onClick={onPrev}
              className="absolute left-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/60 text-white/80 hover:text-white hover:bg-black/80 transition-colors cursor-pointer"
              title={t("lightbox.previousTitle")}
              aria-label={t("lightbox.previous")}
            >
              <Icon.chevron size={18} strokeWidth={ICON_STROKE} className="rotate-90" />
            </button>
          )}
          {!openedRef && onNext && (
            <button
              type="button"
              onClick={onNext}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/60 text-white/80 hover:text-white hover:bg-black/80 transition-colors cursor-pointer"
              title={t("lightbox.nextTitle")}
              aria-label={t("lightbox.next")}
            >
              <Icon.chevron size={18} strokeWidth={ICON_STROKE} className="-rotate-90" />
            </button>
          )}
        </div>

        {!openedRef && strip && strip.length > 1 && (
          <div ref={stripRef} className="flex-none flex items-center gap-1.5 overflow-x-auto pb-3 -mx-1 px-1" aria-label={t("lightbox.strip")}>
            {strip.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onStripPick?.(item.id)}
                aria-current={item.id === mediaId ? "true" : undefined}
                title={item.label}
                className={`relative flex-none w-20 rounded-lg overflow-hidden border-2 transition-colors cursor-pointer ${
                  item.id === mediaId ? "border-white" : "border-transparent opacity-60 hover:opacity-100"
                }`}
              >
                <div className="aspect-video bg-white/5">
                  {item.thumb && <img src={item.thumb} alt="" loading="lazy" className="w-full h-full object-cover" />}
                </div>
                {item.current && <span className="absolute top-1 left-1 w-2 h-2 rounded-full bg-accent" aria-label={t("videos.current")} />}
                {typeof item.reviewScore === "number" && (
                  <span className={`absolute top-0.5 right-0.5 px-1 rounded bg-black/80 text-2xs font-mono ${item.reviewScore >= REVIEW_PASS ? "text-white" : "text-warn"}`}>
                    {item.reviewScore}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Action dock */}
        {hasAnyFloatingControls && (
          <div className="flex-none flex justify-center">
            <div
              className="relative z-40 flex items-center gap-1.5 p-1.5 rounded-full bg-menu text-menu-ink shadow-2xl border border-menu-line"
              onClick={(e) => e.stopPropagation()}
            >
              {onToggleFavorite && (
                <button
                  type="button"
                  onClick={() => onToggleFavorite(!isFavorite)}
                  className={`p-2 rounded-full transition-colors flex items-center justify-center cursor-pointer ${
                    isFavorite ? "text-black" : "text-black/50 hover:text-black hover:bg-menu-hover"
                  }`}
                  title={`${isFavorite ? t("card.favorited") : t("card.markFavorite")} (F)`}
                  aria-label={isFavorite ? t("lightbox.unfavorite") : t("lightbox.favorite")}
                  aria-keyshortcuts="F"
                >
                  <Icon.favorite
                    size={15}
                    strokeWidth={2}
                    className={isFavorite ? "fill-black text-black" : "text-black/70"}
                  />
                </button>
              )}

              {onToggleFavorite && (effectiveToolGroups.length > 0 || onReusePrompt || actions.length > 0) && (
                <div className="h-4 w-px bg-black/10 mx-0.5" />
              )}

              {effectiveToolGroups.map((group) => {
                if (!group.items || group.items.length === 0) return null;
                const isMenuOpen = activeGroupMenu === group.label;
                const GroupIcon = group.icon;
                return (
                  <div key={group.label} className="relative">
                    <button
                      type="button"
                      onClick={() => {
                        setTripleDotOpen(false);
                        setActiveGroupMenu(isMenuOpen ? null : group.label);
                      }}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
                        isMenuOpen ? "bg-black text-white shadow-sm" : "text-black/80 hover:text-black hover:bg-menu-hover"
                      }`}
                    >
                      {GroupIcon && <GroupIcon size={13} strokeWidth={2} className="flex-none" />}
                      <span>{group.label}</span>
                      <Icon.chevron
                        size={10}
                        strokeWidth={2.5}
                        className={`transition-transform duration-150 flex-none opacity-60 ${isMenuOpen ? "rotate-180" : ""}`}
                      />
                    </button>
                    {isMenuOpen && (
                      <div className="absolute bottom-full mb-2.5 left-1/2 -translate-x-1/2 min-w-[180px] bg-menu border border-menu-line rounded-xl p-1 shadow-2xl z-50 text-menu-ink animate-in fade-in zoom-in-95 duration-100">
                        <div className="px-3 py-1 text-2xs uppercase tracking-wider text-menu-ink/60 border-b border-black/5 mb-1">
                          {group.label}
                        </div>
                        {group.items.map((item, idx) => {
                          const ItemIcon = item.icon;
                          const isDanger = item.tone === "danger";
                          return (
                            <button
                              key={idx}
                              type="button"
                              disabled={item.disabled}
                              onClick={() => {
                                setActiveGroupMenu(null);
                                item.onClick?.();
                              }}
                              className={`w-full px-3 py-2 text-xs text-left rounded-lg transition-colors flex items-center gap-2.5 font-normal cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                isDanger ? "text-fail-ink hover:bg-fail/10" : "text-black hover:bg-menu-hover"
                              }`}
                            >
                              {ItemIcon && (
                                <ItemIcon
                                  size={14}
                                  strokeWidth={ICON_STROKE}
                                  className={`${isDanger ? "text-fail-ink" : "text-black/70"} flex-none`}
                                />
                              )}
                              <span className="truncate">{item.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {onReusePrompt && (
                <button
                  type="button"
                  onClick={() => {
                    handleCloseMenus();
                    onReusePrompt();
                  }}
                  className="px-3 py-1.5 rounded-full text-black/80 hover:text-black hover:bg-menu-hover text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                  title={reusePromptTooltip || t("card.reusePrompt")}
                >
                  <Icon.reuse size={13} strokeWidth={2} />
                  <span>{t("card.reusePrompt")}</span>
                </button>
              )}

              {actions.length > 0 && <div className="h-4 w-px bg-black/10 mx-0.5" />}

              {actions.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveGroupMenu(null);
                      setTripleDotOpen(!tripleDotOpen);
                    }}
                    className={`p-2 rounded-full transition-colors flex items-center justify-center cursor-pointer ${
                      tripleDotOpen ? "bg-black text-white" : "text-black/70 hover:text-black hover:bg-menu-hover"
                    }`}
                    title={t("lightbox.moreOptions")}
                    aria-label={t("lightbox.moreOptions")}
                  >
                    <Icon.dots size={15} strokeWidth={ICON_STROKE} />
                  </button>
                  {tripleDotOpen && (
                    <div className="absolute bottom-full mb-2.5 right-0 min-w-[150px] bg-menu border border-menu-line rounded-xl p-1 shadow-2xl z-50 text-menu-ink animate-in fade-in zoom-in-95 duration-100">
                      {actions.map((action, idx) => {
                        const ActionIcon = action.icon;
                        const isDanger = action.tone === "danger";
                        if (action.href) {
                          return (
                            <a
                              key={idx}
                              href={action.href}
                              download={action.download}
                              onClick={() => setTripleDotOpen(false)}
                              className="w-full px-3 py-2 text-xs text-left rounded-lg text-black hover:bg-menu-hover transition-colors flex items-center gap-2.5 font-normal cursor-pointer"
                            >
                              {ActionIcon && <ActionIcon size={14} strokeWidth={ICON_STROKE} className="text-black/70 flex-none" />}
                              <span className="truncate">{action.label}</span>
                            </a>
                          );
                        }
                        return (
                          <button
                            key={idx}
                            type="button"
                            disabled={action.disabled}
                            onClick={() => {
                              setTripleDotOpen(false);
                              action.onClick?.();
                            }}
                            className={`w-full px-3 py-2 text-xs text-left rounded-lg transition-colors flex items-center gap-2.5 font-normal cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                              isDanger ? "text-fail-ink hover:bg-fail/10" : "text-black hover:bg-menu-hover"
                            }`}
                          >
                            {ActionIcon && (
                              <ActionIcon
                                size={14}
                                strokeWidth={ICON_STROKE}
                                className={`${isDanger ? "text-fail-ink" : "text-black/70"} flex-none`}
                              />
                            )}
                            <span className="truncate">{action.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Record panel */}
      <aside
        className="w-full max-h-[45vh] md:max-h-none md:w-[340px] xl:w-[380px] flex-none border-t md:border-t-0 md:border-l border-white/10 bg-bg flex flex-col min-h-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-end px-4 pt-4 flex-none">
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <Icon.close size={18} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 pb-6 select-text">
          <PanelSection title={t("lightbox.details")}>
            {recordState.status === "loading" && <p className="text-2xs text-ink-faint py-1">{t("lightbox.readingRecord")}</p>}
            {originLabel && <DetailRow label={t("lightbox.source")}>{originLabel}</DetailRow>}
            {!record && panelInfo.job_origin && <DetailRow label={t("lightbox.jobOrigin")}>{panelInfo.job_origin}</DetailRow>}
            {(provider || model) && (
              <DetailRow label={t("lightbox.model")}>
                <span className="font-mono">{[provider, model].filter(Boolean).join(" · ")}</span>
              </DetailRow>
            )}
            {(panelInfo.resolution || (width && height)) && (
              <DetailRow label={t("lightbox.resolution")}>
                <span className="font-mono">{panelInfo.resolution || `${width}×${height}`}</span>
              </DetailRow>
            )}
            {duration !== undefined && duration !== null && (
              <DetailRow label={t("lightbox.duration")}>
                <span className="font-mono">{Math.round(duration)}s</span>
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
            {panelInfo.fileSize && <DetailRow label={t("lightbox.size")}>{panelInfo.fileSize}</DetailRow>}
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
            {(panelInfo.filename || record) && (
              <DetailRow label={t("lightbox.file")}>
                <span className="font-mono break-all">
                  {panelInfo.filename || record?.file_path.split("/").pop()}
                </span>
              </DetailRow>
            )}
          </PanelSection>

          {frames.some(Boolean) && (
            <PanelSection title={t("lightbox.frames")}>
              <div className="flex items-start gap-2">
                {frames[0] ? (
                  <RefTile item={frames[0]} onOpen={(item) => setRefStack((stack) => [...stack, item])} />
                ) : (
                  <div className="w-[76px] h-[76px] rounded-xl border border-dashed border-white/15 flex items-center justify-center text-2xs text-ink-faint">
                    {t("lightbox.noStart")}
                  </div>
                )}
                <Icon.arrow size={14} strokeWidth={ICON_STROKE} className="text-white/40 mt-[31px] flex-none" />
                {frames[1] ? (
                  <RefTile item={frames[1]} onOpen={(item) => setRefStack((stack) => [...stack, item])} />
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
                  <RefTile
                    key={item.file_path}
                    item={item}
                    onOpen={(opened) => setRefStack((stack) => [...stack, opened])}
                  />
                ))}
              </div>
            </PanelSection>
          )}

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
                  {" · "}{record.review.passed ? t("lightbox.reviewPassed") : t("lightbox.reviewUnder", { pass: REVIEW_PASS })}
                </span>
              </DetailRow>
              <DetailRow label={t("lightbox.faithfulness")}><span className="font-mono">{record.review.faithfulness}</span></DetailRow>
              <DetailRow label={t("lightbox.look")}><span className="font-mono">{record.review.look}</span></DetailRow>
              {record.review.motion !== undefined && (
                <DetailRow label={t("lightbox.motion")}><span className="font-mono">{record.review.motion}</span></DetailRow>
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

          {recordState.status === "error" && (
            <p className="mt-4 text-2xs text-ink-faint">{t("lightbox.recordUnreadable")}</p>
          )}
        </div>
      </aside>
    </div>,
    document.body
  );
}
