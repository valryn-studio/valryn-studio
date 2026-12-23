"use client";

import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, ICON_STROKE } from "./icons";
import { useDialogFocus } from "./useDialogFocus";
import { ContextPlayer } from "./ContextPlayer";
import { ActionDock } from "./lightbox/ActionDock";
import { HistoryPanel, HistoryStrip } from "./lightbox/HistoryViews";
import { LightboxTitle } from "./lightbox/LightboxTitle";
import { RecordDetails, useMediaRecord } from "./lightbox/RecordDetails";
import type { MediaLightboxProps } from "./lightbox/types";
import { mediaRequestUrl } from "@/src/media/media-url";
import type { MediaRecordRef } from "@/src/server/media/record";
import { REVIEW_PASS } from "@/src/media/review";
import { useMediaName } from "@/components/ui/media-names";
import { useT } from "@/src/i18n";

export type { MediaLightboxAction, MediaLightboxHistoryItem } from "./lightbox/types";

export function MediaLightbox({
  isOpen,
  onClose,
  title,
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
  actions = [],
  strip,
  onStripPick,
  context,
  history,
  onSelectHistory,
  onDeleteStack,
  onNavigateAssociated,
}: MediaLightboxProps) {
  const t = useT();
  const mediaName = useMediaName();
  const [inContext, setInContext] = useState(false);
  const hasHistory = Boolean(history && history.length > 1);
  const [panelTab, setPanelTab] = useState<"details" | "history">(hasHistory ? "history" : "details");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [isEditingName, setIsEditingName] = useState(false);
  const [draftName, setDraftName] = useState(title || "");
  /** References opened from the panel, newest last. Read-only; Back pops one. */
  const [refStack, setRefStack] = useState<MediaRecordRef[]>([]);

  const openedRef = refStack.length > 0 ? refStack[refStack.length - 1] : null;
  const recordState = useMediaRecord(projectId, openedRef ? openedRef.id : mediaId, isOpen);

  useEffect(() => {
    setDraftName(title || "");
    setIsEditingName(false);
  }, [title, isOpen]);

  useEffect(() => {
    setRefStack([]);
  }, [mediaId, isOpen]);

  // Each opening starts on the take itself; In context carries across the arrows, not into the next opening.
  useEffect(() => {
    if (isOpen) {
      setInContext(false);
      setPanelTab(hasHistory ? "history" : "details");
    }
  }, [isOpen, hasHistory]);

  // The strip keeps the open item in view as the arrows step through it.
  useEffect(() => {
    stripRef.current?.querySelector<HTMLElement>("[aria-current='true']")?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [mediaId]);

  // Escape unwinds one layer at a time: rename, menus, an opened reference, then the inspector.
  const handleEscape = () => {
    if (isEditingName) {
      setDraftName(title || "");
      setIsEditingName(false);
    } else if (menuOpen) {
      setMenuOpen(false);
    } else if (refStack.length > 0) {
      setRefStack((stack) => stack.slice(0, -1));
    } else {
      onClose();
    }
  };
  const dialogRef = useDialogFocus<HTMLDivElement>(handleEscape, isOpen);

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

  // What the stage shows: the opened reference, or the media itself.
  const stage = openedRef
    ? {
        img: openedRef.kind === "image" ? mediaRequestUrl(openedRef.file_path) : null,
        video: openedRef.kind === "video" ? mediaRequestUrl(openedRef.file_path) : null,
        audio: openedRef.kind === "audio" ? mediaRequestUrl(openedRef.file_path) : null,
        title: openedRef.name,
      }
    : { img: imgSrc, video: videoSrc, audio: audioSrc, title: title };

  // Portalled so no ancestor's stacking context (a sticky header, a transformed card) can sit above it.
  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={mediaName(title) || t("lightbox.mediaPreview")}
      className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col md:flex-row font-sans select-none animate-in fade-in duration-150"
      onClick={() => {
        setMenuOpen(false);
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
          ) : (
            <LightboxTitle
              title={title}
              editing={isEditingName}
              setEditing={setIsEditingName}
              draft={draftName}
              setDraft={setDraftName}
              onRename={onRename}
            />
          )}
          {!openedRef && hasHistory && history && <HistoryStrip history={history} mediaId={mediaId} onSelect={onSelectHistory} />}
          {!openedRef && context && (
            <button
              type="button"
              onClick={() => setInContext((value) => !value)}
              aria-pressed={inContext}
              className={`${hasHistory ? "" : "ml-auto "}flex-none px-3 py-1 rounded-full text-2xs transition-colors cursor-pointer ${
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
          <div
            ref={stripRef}
            className="flex-none flex items-center gap-1.5 overflow-x-auto pb-3 -mx-1 px-1"
            aria-label={t("lightbox.strip")}
          >
            {strip.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onStripPick?.(item.id)}
                aria-current={item.id === mediaId ? "true" : undefined}
                title={mediaName(item.label)}
                aria-label={mediaName(item.label)}
                className={`relative flex-none w-20 rounded-lg overflow-hidden border-2 transition-colors cursor-pointer ${
                  item.id === mediaId ? "border-white" : "border-transparent opacity-60 hover:opacity-100"
                }`}
              >
                <div className="aspect-video bg-white/5">
                  {item.thumb && <img src={item.thumb} alt="" loading="lazy" className="w-full h-full object-cover" />}
                </div>
                {item.current && <span className="absolute top-1 left-1 w-2 h-2 rounded-full bg-accent" aria-label={t("videos.current")} />}
                {typeof item.reviewScore === "number" && (
                  <span
                    className={`absolute top-0.5 right-0.5 px-1 rounded bg-black/80 text-2xs font-mono ${item.reviewScore >= REVIEW_PASS ? "text-white" : "text-warn"}`}
                  >
                    {item.reviewScore}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* An opened reference is read-only: the dock acts on the media it was opened from. */}
        {!openedRef && (
          <ActionDock
            isFavorite={isFavorite}
            onToggleFavorite={onToggleFavorite}
            onReusePrompt={onReusePrompt}
            reusePromptTooltip={reusePromptTooltip}
            actions={actions}
            menuOpen={menuOpen}
            setMenuOpen={setMenuOpen}
          />
        )}
      </div>

      {/* Record panel */}
      <aside
        className="w-full max-h-[45vh] md:max-h-none md:w-[340px] xl:w-[380px] flex-none border-t md:border-t-0 md:border-l border-white/10 bg-bg flex flex-col min-h-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-2 flex-none">
          {!openedRef && hasHistory && history ? (
            <div className="inline-flex items-center gap-1 p-0.5 rounded-full bg-white/5 border border-white/10">
              <button
                type="button"
                onClick={() => setPanelTab("history")}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-2xs font-medium transition-colors cursor-pointer ${
                  panelTab === "history" ? "bg-white text-black" : "text-white/70 hover:text-white"
                }`}
              >
                <Icon.history size={12} strokeWidth={ICON_STROKE} />
                <span>{t("lightbox.historyCount", { count: history.length })}</span>
              </button>
              <button
                type="button"
                onClick={() => setPanelTab("details")}
                className={`px-2.5 py-1 rounded-full text-2xs font-medium transition-colors cursor-pointer ${
                  panelTab === "details" ? "bg-white text-black" : "text-white/70 hover:text-white"
                }`}
              >
                {t("lightbox.details")}
              </button>
            </div>
          ) : (
            <div />
          )}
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

        {!openedRef && hasHistory && history && panelTab === "history" ? (
          <HistoryPanel history={history} mediaId={mediaId} onSelect={onSelectHistory} onDeleteStack={onDeleteStack} />
        ) : (
          <RecordDetails
            state={recordState}
            info={openedRef ? {} : info || {}}
            hasRecordSource={Boolean(projectId && (openedRef ? openedRef.id : mediaId))}
            onOpenRef={(item) => setRefStack((stack) => [...stack, item])}
            onNavigate={
              onNavigateAssociated &&
              ((target) => {
                onClose();
                onNavigateAssociated(target);
              })
            }
          />
        )}
      </aside>
    </div>,
    document.body,
  );
}
