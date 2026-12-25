"use client";

import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { useDismiss } from "./useDismiss";
import Image from "next/image";
import { Icon, ICON_STROKE } from "./icons";
import { frameClass } from "./frame";
import { CardWaveform } from "./CardWaveform";
import { useT } from "@/src/i18n";
import { REVIEW_PASS } from "@/src/media/review";

export interface MediaCardMenuItem {
  label: string;
  icon?: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  onClick?: (e: React.MouseEvent) => void;
  tone?: "default" | "danger";
  disabled?: boolean;
  title?: string;
  href?: string;
  download?: boolean | string;
}

/** The options menu's gap from its button and the window's edge, and about how tall one of its rows is. */
const MENU_GAP = 6;
const MENU_ROW_PX = 28;

/**
 * At rest a card is its picture and its name. What else is known about it comes
 * with the pointer or the keyboard's focus, and is always there on a touch screen.
 */
const ON_HOVER =
  "transition-opacity duration-150 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";

export interface MediaCardProps {
  /** Project aspect ratio for consistent framing (e.g. "16:9", "9:16") */
  aspectRatio?: "16:9" | "9:16" | string;
  /** Image source url */
  imgSrc?: string | null;
  /** Video source url */
  videoSrc?: string | null;
  /** Audio source url */
  audioSrc?: string | null;
  /** Video poster / thumbnail url */
  thumbSrc?: string | null;
  /** Card selection highlight state */
  isSelected?: boolean;
  /** Top-left primary badge */
  badge?: string | React.ReactNode | null;
  /** Keep `badge` in sight at rest: a sound's length, a shot's number. */
  badgeAtRest?: boolean;
  /** Top-left secondary badge */
  secondaryBadge?: string | React.ReactNode | null;
  /** Top-right metadata text (e.g. "5s", "1080p") */
  topMeta?: string | null;
  /**
   * Timestamp is omitted on card per design contract (shown in fullscreen lightbox only)
   */
  timestamp?: string | null;
  quietTitleMeta?: boolean;
  /**
   * State badge — "Pinned"
   */
  cornerBadge?: string | null;
  /** The film agent's review score (review_media); amber under the pass mark. Absent before a review. */
  reviewScore?: number | null;
  /** Primary favorite status (replaces deletion lock). */
  isFavorite?: boolean;
  onToggleFavorite?: (favorite: boolean) => void;
  /** Deprecated lock props aliased to favorite for backwards-compatibility. */
  isLocked?: boolean;
  onLockChange?: (locked: boolean) => void;
  /** Card title / primary asset name */
  title?: string | null;
  /** Subtitle (omitted on minimal cards to reduce visual noise) */
  subtitle?: string | null;
  /** Attached reference thumbnail images */
  referenceThumbs?: Array<{ url?: string | null; label?: string; isMissing?: boolean; kind?: "image" | "video" | "audio" }>;
  /** Optional custom footer element */
  footer?: React.ReactNode;
  /** Main card click handler */
  onClick?: () => void;
  /** Center Generate action for blank/placeholder cards */
  onGenerate?: () => void;
  generateTooltip?: string;
  /** Center Upload action for blank/placeholder cards */
  onUpload?: () => void;
  uploadTooltip?: string;
  /** Center Choose Existing action for blank/placeholder cards */
  onChooseExisting?: () => void;
  chooseExistingTooltip?: string;
  /** Placeholder label shown in center if no actions provided */
  placeholderLabel?: string;
  /** Whether to render fallback icon in center if no media and no actions */
  showPlaceholderIcon?: boolean;
  /** Direct Reuse Prompt action button shown before triple dot */
  onReusePrompt?: (e: React.MouseEvent) => void;
  reusePromptTooltip?: string;
  /** Three-dot action menu items */
  menuItems?: MediaCardMenuItem[];
  /** Extra container className */
  className?: string;
  /** Whether to play video on hover (defaults to true) */
  videoHoverPlay?: boolean;
  /** Whether checkbox selection mode is enabled */
  selectable?: boolean;
  /** Whether the checkbox is checked */
  isChecked?: boolean;
  /** Callback when checkbox is toggled */
  onToggleCheck?: (checked: boolean) => void;
  /** HTML5 Drag and Drop properties */
  draggable?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
  isDragging?: boolean;
  dragOverPosition?: "before" | "after" | null;
  dragHandle?: boolean;
}

export function MediaCard({
  aspectRatio = "16:9",
  imgSrc,
  videoSrc,
  audioSrc,
  thumbSrc,
  isSelected = false,
  selectable = false,
  isChecked = false,
  onToggleCheck,
  badge,
  badgeAtRest = false,
  secondaryBadge,
  topMeta,
  cornerBadge,
  reviewScore,
  isFavorite,
  onToggleFavorite,
  isLocked,
  onLockChange,
  title,
  referenceThumbs,
  onClick,
  onGenerate,
  generateTooltip,
  onUpload,
  uploadTooltip,
  onChooseExisting,
  chooseExistingTooltip,
  placeholderLabel,
  showPlaceholderIcon = true,
  onReusePrompt,
  reusePromptTooltip,
  menuItems = [],
  className = "",
  videoHoverPlay = true,
  draggable,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  isDragging,
  dragOverPosition,
  dragHandle,
}: MediaCardProps) {
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const [mediaMissing, setMediaMissing] = useState(false);
  const [brokenRefs, setBrokenRefs] = useState<Set<string>>(() => new Set());
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);
  const [menuPlace, setMenuPlace] = useState<React.CSSProperties>({});
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [hovering, setHovering] = useState(false);
  const [isNearViewport, setIsNearViewport] = useState(false);

  // A picture on its way pulses, so a card still loading never reads as a card with nothing in it.
  const [pictureReady, setPictureReady] = useState(false);
  useEffect(() => {
    setMediaMissing(false);
    setPictureReady(false);
  }, [videoSrc, imgSrc, thumbSrc]);
  const pictureLoading = !audioSrc && !pictureReady && !mediaMissing && Boolean(imgSrc || (videoSrc && (thumbSrc || !isNearViewport)));
  // Every danger item on a card is its delete; matched by tone, not by a label that is translated.
  const deleteItem = menuItems.find((item) => item.tone === "danger" && item.onClick);

  useEffect(() => {
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setIsNearViewport(true);
      return;
    }
    // One way: a card loads its media when it first nears the viewport and keeps it. Dropping it off-screen
    // rebuilt the element on every scroll back, so the grid blanked and refetched what it had already shown.
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setIsNearViewport(true);
        observer.disconnect();
      },
      { rootMargin: "150px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useDismiss(menuOpen, menuRef, () => setMenuOpen(false), { escape: true, also: menuPanelRef });

  /*
    The card clips what it holds, so the menu is drawn on the page over it,
    under its button, or above it where there is no room below. It does not
    follow the page, so a scroll or a resize closes it.
  */
  const openMenu = (button: HTMLElement) => {
    const rect = button.getBoundingClientRect();
    const right = Math.max(MENU_GAP, window.innerWidth - rect.right);
    const below = window.innerHeight - rect.bottom;
    const fits = menuItems.length * MENU_ROW_PX + MENU_GAP * 3 <= below || below >= rect.top;
    setMenuPlace(
      fits
        ? { right, top: rect.bottom + MENU_GAP, maxHeight: below - MENU_GAP * 2 }
        : { right, bottom: window.innerHeight - rect.top + MENU_GAP, maxHeight: rect.top - MENU_GAP * 2 },
    );
    setMenuOpen(true);
  };
  useEffect(() => {
    if (!menuOpen) return;
    menuPanelRef.current?.querySelector<HTMLElement>("a, button:not(:disabled)")?.focus({ preventScroll: true });
    const close = (event: Event) => {
      if (event.type === "scroll" && menuPanelRef.current?.contains(event.target as Node)) return;
      setMenuOpen(false);
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menuOpen]);

  const activate = selectable && onToggleCheck ? () => onToggleCheck(!isChecked) : onClick;

  return (
    <div
      ref={cardRef}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onClick={activate}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={`group relative rounded-2xl overflow-hidden bg-surface-1 transition-all flex flex-col shadow-sm hover:shadow-md ${
        isDragging
          ? "opacity-30 scale-[0.98] cursor-grabbing"
          : isChecked
            ? "ring-2 ring-accent"
            : isSelected
              ? "ring-2 ring-accent/60"
              : ""
      } ${onClick || (selectable && onToggleCheck) ? "cursor-pointer" : ""} ${className}`}
    >
      {activate && (
        <button
          type="button"
          aria-label={(typeof title === "string" && title) || (typeof badge === "string" && badge) || t("card.openMedia")}
          onClick={(event) => {
            event.stopPropagation();
            activate();
          }}
          className="absolute inset-0 z-30 pointer-events-none rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
        />
      )}

      {/* Drop indicator lines */}
      {dragOverPosition === "before" && (
        <div className="absolute -left-1.5 top-0 bottom-0 w-1 bg-accent rounded-full shadow-[0_0_8px_color-mix(in_srgb,var(--accent)_50%,transparent)] z-30 pointer-events-none animate-pulse" />
      )}
      {dragOverPosition === "after" && (
        <div className="absolute -right-1.5 top-0 bottom-0 w-1 bg-accent rounded-full shadow-[0_0_8px_color-mix(in_srgb,var(--accent)_50%,transparent)] z-30 pointer-events-none animate-pulse" />
      )}

      {/* Media Tile Area */}
      <div className={`relative w-full h-full bg-bg ${frameClass(aspectRatio)}`}>
        {pictureLoading && <span data-loading className="pointer-events-none absolute inset-0 animate-pulse bg-surface-2/70" aria-hidden />}
        {/* 1. Audio Display */}
        {audioSrc ? (
          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-b from-surface-2/90 via-surface-1 to-surface-2/60 p-4 relative overflow-hidden group/audio">
            <CardWaveform src={audioSrc} shown={isNearViewport} playing={isPlayingAudio} />

            {isNearViewport && (
              <audio
                ref={audioRef}
                src={audioSrc}
                preload="metadata"
                onPlay={() => setIsPlayingAudio(true)}
                onPause={() => setIsPlayingAudio(false)}
                onEnded={() => setIsPlayingAudio(false)}
              />
            )}

            {/* Center audio play button */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (audioRef.current) {
                  if (isPlayingAudio) {
                    audioRef.current.pause();
                  } else {
                    audioRef.current.play().catch(() => {});
                  }
                }
              }}
              className="relative z-10 w-11 h-11 rounded-full bg-white text-black hover:scale-105 transition-all flex items-center justify-center shadow-lg pointer-events-auto"
              title={isPlayingAudio ? t("card.pause") : t("card.playAudio")}
              aria-label={isPlayingAudio ? t("card.pauseAudio") : t("card.playAudioAria")}
            >
              {isPlayingAudio ? (
                <Icon.pause size={18} strokeWidth={ICON_STROKE} />
              ) : (
                <Icon.play size={18} strokeWidth={ICON_STROKE} className="ml-0.5" />
              )}
            </button>
          </div>
        ) : videoSrc && isNearViewport && (!thumbSrc || (videoHoverPlay && hovering)) ? (
          /* 2. Video Display */
          <video
            ref={videoRef}
            onError={() => setMediaMissing(true)}
            src={videoSrc.includes("#") ? videoSrc : `${videoSrc}#t=0.5`}
            poster={thumbSrc || undefined}
            preload={thumbSrc ? "none" : "metadata"}
            autoPlay={Boolean(thumbSrc && hovering && videoHoverPlay)}
            muted
            loop
            onMouseEnter={() => {
              if (videoHoverPlay && videoRef.current) {
                videoRef.current.play().catch(() => {});
              }
            }}
            onMouseLeave={() => {
              if (videoHoverPlay && videoRef.current) {
                videoRef.current.pause();
                try {
                  videoRef.current.currentTime = 0.5;
                } catch {}
              }
            }}
            onLoadedData={() => setPictureReady(true)}
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              if (el.currentTime === 0 && el.duration > 0.1) {
                el.currentTime = Math.min(0.5, el.duration / 2);
              }
            }}
            className="w-full h-full object-cover"
          />
        ) : videoSrc && thumbSrc && isNearViewport ? (
          <Image
            fill
            sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
            src={thumbSrc}
            onLoad={() => setPictureReady(true)}
            onError={() => setMediaMissing(true)}
            alt={typeof title === "string" ? title : t("card.videoThumbnail")}
            loading="lazy"
            decoding="async"
            className="w-full h-full object-cover"
          />
        ) : imgSrc && isNearViewport ? (
          /* 3. Image Display */
          <Image
            fill
            sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
            src={imgSrc}
            onLoad={() => setPictureReady(true)}
            onError={() => setMediaMissing(true)}
            alt={typeof title === "string" ? title : t("card.mediaThumbnail")}
            loading="lazy"
            decoding="async"
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          />
        ) : imgSrc || videoSrc ? null : ( // Not near the screen yet; the pulse above stands in until it is.
          /* 4. Blank / Placeholder State */
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 bg-surface-1/40">
            {onGenerate || onUpload || onChooseExisting ? (
              <div className="flex items-center gap-2.5 flex-wrap justify-center">
                {onGenerate && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onGenerate();
                    }}
                    className="w-9 h-9 rounded-full bg-surface-2 hover:bg-accent hover:text-bg text-ink border border-hairline transition-all flex items-center justify-center shadow-sm hover:scale-105"
                    title={generateTooltip ?? t("common.generate")}
                    aria-label={generateTooltip ?? t("common.generate")}
                  >
                    <Icon.generate size={16} strokeWidth={ICON_STROKE} />
                  </button>
                )}
                {onUpload && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpload();
                    }}
                    className="w-9 h-9 rounded-full bg-surface-2 hover:bg-surface-2/80 text-ink-dim hover:text-ink border border-hairline transition-all flex items-center justify-center shadow-sm hover:scale-105"
                    title={uploadTooltip ?? t("card.upload")}
                    aria-label={uploadTooltip ?? t("card.upload")}
                  >
                    <Icon.upload size={16} strokeWidth={ICON_STROKE} />
                  </button>
                )}
                {onChooseExisting && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onChooseExisting();
                    }}
                    className="w-9 h-9 rounded-full bg-surface-2 hover:bg-surface-2/80 text-ink-dim hover:text-ink border border-hairline transition-all flex items-center justify-center shadow-sm hover:scale-105"
                    title={chooseExistingTooltip ?? t("card.addFromLibrary")}
                    aria-label={chooseExistingTooltip ?? t("card.addFromLibrary")}
                  >
                    <Icon.plus size={16} strokeWidth={ICON_STROKE} />
                  </button>
                )}
              </div>
            ) : placeholderLabel ? (
              <span className="text-xs text-ink-faint font-sans">{placeholderLabel}</span>
            ) : showPlaceholderIcon ? (
              <div className="w-9 h-9 rounded-full bg-surface-2/60 border border-hairline flex items-center justify-center text-ink-faint">
                <Icon.image size={16} strokeWidth={ICON_STROKE} />
              </div>
            ) : null}
          </div>
        )}

        {mediaMissing && (videoSrc || imgSrc) && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-surface-1 text-ink-dim text-xs">
            <span>{t("card.fileUnavailable")}</span>
            {deleteItem && (
              <button
                type="button"
                aria-label={t("card.deleteUnavailable")}
                title={t("card.deleteUnavailable")}
                className="rounded-full p-2 bg-surface-2 text-fail hover:bg-fail/20"
                onClick={(event) => {
                  event.stopPropagation();
                  deleteItem.onClick?.(event);
                }}
              >
                <Icon.delete size={16} strokeWidth={ICON_STROKE} />
              </button>
            )}
          </div>
        )}

        {referenceThumbs && referenceThumbs.length > 0 && (
          <div
            className={`absolute left-2.5 bottom-10 z-10 flex -space-x-1.5 pointer-events-none ${ON_HOVER}`}
            aria-label={t(referenceThumbs.length === 1 ? "card.attachedReferences_one" : "card.attachedReferences_other", {
              count: referenceThumbs.length,
            })}
          >
            {referenceThumbs.slice(0, 4).map((reference, index) => (
              <div
                key={`${reference.url || reference.label || reference.kind || "reference"}-${index}`}
                className="w-8 h-8 rounded-lg overflow-hidden border border-white/20 bg-surface-2 shadow-md flex items-center justify-center"
                title={reference.label || t("card.attachedReference")}
              >
                {reference.url && !reference.isMissing && !brokenRefs.has(reference.url) ? (
                  // A reference deleted since the take was made fails to load; it then shows as missing.
                  <img
                    src={reference.url}
                    alt=""
                    className="w-full h-full object-cover"
                    onError={() => setBrokenRefs((prev) => new Set(prev).add(reference.url!))}
                  />
                ) : reference.kind === "audio" ? (
                  <Icon.audio size={13} strokeWidth={ICON_STROKE} className="text-ink-dim" />
                ) : (
                  <Icon.image
                    size={13}
                    strokeWidth={ICON_STROKE}
                    className={reference.isMissing || (reference.url && brokenRefs.has(reference.url)) ? "text-warn" : "text-ink-dim"}
                  />
                )}
              </div>
            ))}
            {referenceThumbs.length > 4 && (
              <span className="h-8 min-w-8 px-1 rounded-lg border border-white/20 bg-black/70 text-white text-2xs flex items-center justify-center shadow-md">
                +{referenceThumbs.length - 4}
              </span>
            )}
          </div>
        )}

        {/* Top Badges (Left) */}
        <div className="absolute top-2.5 left-2.5 z-10 flex items-center gap-1.5 pointer-events-none max-w-[70%]">
          {typeof reviewScore === "number" && (
            <span
              className={`px-2 py-0.5 rounded-full bg-black/80 backdrop-blur-md text-2xs font-mono shadow ${reviewScore >= REVIEW_PASS ? `text-white ${ON_HOVER}` : "text-warn"}`}
              title={
                reviewScore >= REVIEW_PASS
                  ? t("card.reviewPassed", { score: reviewScore })
                  : t("card.reviewUnder", { score: reviewScore, pass: REVIEW_PASS })
              }
            >
              {reviewScore}
            </span>
          )}

          {dragHandle && (
            <div
              className={`p-1 rounded-full bg-black/50 backdrop-blur-md text-white/90 hover:text-white cursor-grab active:cursor-grabbing pointer-events-auto shadow ${ON_HOVER}`}
              title={t("card.dragToReorderShot")}
            >
              <Icon.grip size={12} strokeWidth={ICON_STROKE} />
            </div>
          )}

          {cornerBadge && cornerBadge !== "Favorite" && (
            <span className="px-2 py-0.5 rounded-full bg-accent text-bg text-2xs font-sans font-medium shadow">{cornerBadge}</span>
          )}

          {badge && typeof badge === "string" ? (
            <span
              className={`px-2 py-0.5 rounded-full bg-black/60 backdrop-blur-md text-2xs text-white shadow truncate ${badgeAtRest || audioSrc ? "" : ON_HOVER}`}
            >
              {badge}
            </span>
          ) : (
            badge
          )}

          {secondaryBadge && typeof secondaryBadge === "string" ? (
            <span className={`px-2 py-0.5 rounded-full bg-black/60 backdrop-blur-md text-2xs text-white shadow truncate ${ON_HOVER}`}>
              {secondaryBadge}
            </span>
          ) : (
            secondaryBadge
          )}
        </div>

        {/* Top Right: Google Flow Style White Hover Action Floater */}
        <div
          className={`absolute top-2.5 right-2.5 z-20 flex items-center gap-1.5 transition-opacity duration-150 ${
            menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {topMeta && (
            <span className="px-2 py-0.5 rounded-full bg-black/60 backdrop-blur-md text-2xs text-white/90 shadow pointer-events-none">
              {topMeta}
            </span>
          )}

          {(onToggleFavorite || onLockChange || onReusePrompt || menuItems.length > 0) && (
            <div className="flex items-center gap-0.5 rounded-full bg-menu text-menu-ink p-1 shadow-lg border border-menu-line">
              {(onToggleFavorite || onLockChange) && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onToggleFavorite) {
                      onToggleFavorite(!isFavorite);
                    } else if (onLockChange) {
                      onLockChange(!isLocked);
                    }
                  }}
                  className="p-1 rounded-full text-menu-ink hover:bg-menu-hover transition-colors"
                  title={isFavorite || isLocked ? t("card.favorited") : t("card.markFavorite")}
                  aria-label={isFavorite || isLocked ? t("card.unfavorite") : t("card.favorite")}
                >
                  <Icon.favorite
                    size={13}
                    strokeWidth={ICON_STROKE}
                    className={isFavorite || isLocked ? "fill-menu-ink text-menu-ink" : "text-menu-ink"}
                  />
                </button>
              )}

              {onReusePrompt && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onReusePrompt(e);
                  }}
                  className="p-1 rounded-full text-menu-ink hover:bg-menu-hover transition-colors"
                  title={reusePromptTooltip || t("card.reusePrompt")}
                  aria-label={reusePromptTooltip || t("card.reusePrompt")}
                >
                  <Icon.reuse size={12} strokeWidth={ICON_STROKE} />
                </button>
              )}

              {menuItems.length > 0 && (
                <div className="relative" ref={menuRef}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (menuOpen) setMenuOpen(false);
                      else openMenu(e.currentTarget);
                    }}
                    aria-haspopup="true"
                    aria-expanded={menuOpen}
                    className={`p-1 rounded-full transition-colors ${
                      menuOpen ? "bg-menu-press text-menu-ink" : "text-menu-ink hover:bg-menu-hover"
                    }`}
                    title={t("card.options")}
                    aria-label={t("card.options")}
                  >
                    <Icon.more size={13} strokeWidth={ICON_STROKE} />
                  </button>

                  {menuOpen &&
                    createPortal(
                      <div
                        ref={menuPanelRef}
                        style={menuPlace}
                        className="fixed min-w-44 max-w-72 overflow-y-auto rounded-xl bg-menu text-menu-ink border border-menu-line shadow-2xl z-50 p-1 text-xs font-sans animate-in fade-in zoom-in-95 duration-100"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {menuItems.map((item, idx) => {
                          const IconComponent = item.icon;
                          const isDanger = item.tone === "danger";

                          if (item.href) {
                            return (
                              <a
                                key={idx}
                                href={item.href}
                                download={item.download || undefined}
                                onClick={() => setMenuOpen(false)}
                                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg transition-colors text-left ${
                                  isDanger ? "text-fail-ink hover:bg-fail/10" : "text-menu-ink hover:bg-menu-hover"
                                }`}
                              >
                                {IconComponent && <IconComponent size={12} strokeWidth={ICON_STROKE} />}
                                <span className="truncate">{item.label}</span>
                              </a>
                            );
                          }

                          return (
                            <button
                              key={idx}
                              type="button"
                              disabled={item.disabled}
                              title={item.title}
                              onClick={(e) => {
                                setMenuOpen(false);
                                item.onClick?.(e);
                              }}
                              className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg transition-colors text-left disabled:opacity-40 disabled:cursor-not-allowed ${
                                isDanger ? "text-fail-ink hover:bg-fail/10" : "text-menu-ink hover:bg-menu-hover"
                              }`}
                            >
                              {IconComponent && <IconComponent size={12} strokeWidth={ICON_STROKE} />}
                              <span className="truncate">{item.label}</span>
                            </button>
                          );
                        })}
                      </div>,
                      document.body,
                    )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Bottom Minimal Asset Name Overlay (Google Flow Style) */}
        {title && (
          <div
            className={`absolute inset-x-0 bottom-0 p-3 bg-gradient-to-t from-black/80 via-black/40 to-transparent pointer-events-none z-10 ${selectable ? "pr-12" : ""}`}
          >
            <p className="text-xs text-white font-medium truncate drop-shadow-sm" title={title}>
              {title}
            </p>
          </div>
        )}

        {/* Bottom Right: Clear Square Bulk Mode Checkbox (Heart icon size) */}
        {selectable && (
          <div className="absolute bottom-2.5 right-2.5 z-20 flex items-center" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleCheck?.(!isChecked);
              }}
              className={`w-5 h-5 rounded-[4px] flex items-center justify-center cursor-pointer transition-all shadow-md border ${
                isChecked
                  ? "bg-white border-white text-black scale-105"
                  : "bg-black/60 backdrop-blur-sm border-white/80 hover:border-white hover:bg-black/80 text-transparent"
              }`}
              title={isChecked ? t("card.deselect") : t("card.select")}
              aria-label={isChecked ? t("card.deselect") : t("card.select")}
            >
              <Icon.check
                size={11}
                strokeWidth={2.5}
                className={isChecked ? "text-black opacity-100" : "opacity-0 hover:opacity-40 text-white"}
              />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
