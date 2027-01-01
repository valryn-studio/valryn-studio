"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, ICON_STROKE } from "./icons";
import { useDialogFocus } from "./useDialogFocus";
import { REVIEW_PASS } from "@/src/media/review";
import { useT } from "@/src/i18n";

export interface CompareTake {
  id: string;
  src: string;
  thumb: string | null;
  label: string;
  reviewScore?: number | null;
  /** The shot's current take: its pinned take, else its newest. */
  current?: boolean;
  /** Pinned by a person or the agent. */
  pinned?: boolean;
}

/** The most takes shown at once: four still read at a laptop's width. */
export const COMPARE_MAX = 4;
export const FRAME = 1 / 24;

/** Which takes open first: the ones asked for, else the current take and the newest others. */
export function initialCompareIds(takes: CompareTake[], wanted: string[] = []): string[] {
  const asked = wanted.filter((id) => takes.some((take) => take.id === id)).slice(0, COMPARE_MAX);
  if (asked.length >= 2) return asked;
  const current = takes.find((take) => take.current);
  const rest = takes.filter((take) => take.id !== current?.id);
  return [...(current ? [current.id] : []), ...rest.map((take) => take.id)].slice(0, Math.min(2, takes.length));
}

/**
 * Takes of one shot side by side, played as one: one clock drives every
 * player, so a scrub, a frame step or a loop lands on the same moment in each.
 * A take shorter than the longest holds its last frame. One take is heard at a
 * time. Pinning here is the same explicit action as the card's heart.
 */
export function TakeCompare({
  takes,
  initialIds,
  onClose,
  onPin,
  title,
  subject = "take",
}: {
  takes: CompareTake[];
  initialIds?: string[];
  onClose: () => void;
  onPin?: (id: string, pinned: boolean) => void;
  /** What is compared, when it is not takes. */
  title?: string;
  subject?: "take" | "draft";
}) {
  const t = useT();
  const [shown, setShown] = useState<string[]>(() => initialCompareIds(takes, initialIds));
  const [audible, setAudible] = useState<string | null>(() => initialCompareIds(takes, initialIds)[0] ?? null);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [time, setTime] = useState(0);
  const [durations, setDurations] = useState<Record<string, number>>({});
  const players = useRef<Record<string, HTMLVideoElement | null>>({});
  const clock = useRef({ origin: 0, offset: 0 });
  const timeRef = useRef(0);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  const length = Math.max(0, ...shown.map((id) => durations[id] ?? 0));

  // Every player follows the one clock; a drift past a frame is corrected by a seek.
  const sync = useCallback(
    (at: number, force = false) => {
      for (const id of shown) {
        const el = players.current[id];
        if (!el) continue;
        const target = Math.min(at, Math.max(0, (el.duration || 0) - 0.01));
        if (force || Math.abs(el.currentTime - target) > FRAME * 2) {
          try {
            el.currentTime = target;
          } catch {}
        }
      }
    },
    [shown],
  );

  const seek = useCallback(
    (at: number) => {
      const next = Math.max(0, Math.min(at, length || at));
      timeRef.current = next;
      clock.current = { origin: performance.now(), offset: next };
      setTime(next);
      sync(next, true);
    },
    [length, sync],
  );

  useEffect(() => {
    for (const id of shown) {
      const el = players.current[id];
      if (!el) continue;
      el.muted = id !== audible;
      if (playing && timeRef.current < (el.duration || Infinity)) el.play().catch(() => {});
      else el.pause();
    }
  }, [playing, shown, audible]);

  useEffect(() => {
    if (!playing) return;
    clock.current = { origin: performance.now(), offset: timeRef.current };
    let frame = 0;
    const tick = () => {
      let at = clock.current.offset + (performance.now() - clock.current.origin) / 1000;
      if (length > 0 && at >= length) {
        if (!loop) {
          timeRef.current = length;
          setTime(length);
          setPlaying(false);
          return;
        }
        at = 0;
        clock.current = { origin: performance.now(), offset: 0 };
        sync(0, true);
        for (const id of shown) players.current[id]?.play().catch(() => {});
      }
      timeRef.current = at;
      setTime(at);
      sync(at);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, loop, length, shown, sync]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" && (event.target as HTMLInputElement).type !== "range") return;
      if (event.key === " ") {
        event.preventDefault();
        if (!playing && length > 0 && timeRef.current >= length) seek(0);
        setPlaying((value) => !value);
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        setPlaying(false);
        const step = event.shiftKey ? 1 : FRAME;
        seek(timeRef.current + (event.key === "ArrowLeft" ? -step : step));
      } else if (/^[1-4]$/.test(event.key)) {
        const id = shown[Number(event.key) - 1];
        if (id) setAudible(id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [playing, length, seek, shown]);

  const toggleShown = (id: string) => {
    setShown((current) => {
      if (current.includes(id)) return current.length > 1 ? current.filter((item) => item !== id) : current;
      if (current.length >= COMPARE_MAX) return current;
      return [...current, id];
    });
    setAudible((current) => current ?? id);
  };

  useEffect(() => {
    if (audible && !shown.includes(audible)) setAudible(shown[0] ?? null);
    // A take that joins mid-play starts at the shared moment.
    sync(timeRef.current, true);
  }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps

  const shownTakes = shown.map((id) => takes.find((take) => take.id === id)).filter(Boolean) as CompareTake[];
  const grid = shownTakes.length <= 2 ? "grid-cols-1 md:grid-cols-2" : "grid-cols-2";

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={title ?? t("compare.title")}
      className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col font-sans select-none animate-in fade-in duration-150"
    >
      <div className="flex items-center justify-between gap-3 px-4 md:px-6 py-3 border-b border-white/10 flex-none">
        <div className="flex items-center gap-2 text-xs text-white">
          <Icon.compare size={14} strokeWidth={ICON_STROKE} />
          <span className="font-medium">{title ?? t("compare.title")}</span>
        </div>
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

      <div className={`flex-1 min-h-0 grid ${grid} gap-3 p-4 md:p-6 auto-rows-fr`}>
        {shownTakes.map((take, index) => (
          <div key={take.id} className="relative min-h-0 flex flex-col rounded-2xl overflow-hidden bg-white/5">
            <div className="relative flex-1 min-h-0 flex items-center justify-center bg-black">
              <video
                ref={(el) => {
                  players.current[take.id] = el;
                }}
                src={take.src}
                poster={take.thumb || undefined}
                preload="auto"
                playsInline
                muted={take.id !== audible}
                onLoadedMetadata={(event) => {
                  const duration = event.currentTarget.duration;
                  setDurations((current) => ({ ...current, [take.id]: Number.isFinite(duration) ? duration : 0 }));
                  try {
                    event.currentTarget.currentTime = Math.min(timeRef.current, duration);
                  } catch {}
                }}
                className="max-h-full max-w-full object-contain"
              />
              <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                <span className="px-2 py-0.5 rounded-full bg-black/80 text-2xs text-white font-mono">{index + 1}</span>
                {take.current && (
                  <span className="px-2 py-0.5 rounded-full bg-accent text-bg text-2xs font-medium">{t("videos.current")}</span>
                )}
                {typeof take.reviewScore === "number" && (
                  <span
                    className={`px-2 py-0.5 rounded-full bg-black/80 text-2xs font-mono ${take.reviewScore >= REVIEW_PASS ? "text-white" : "text-warn"}`}
                  >
                    {take.reviewScore}
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-white flex-none">
              <span className="truncate">{take.label}</span>
              <div className="flex items-center gap-1 flex-none">
                <button
                  type="button"
                  onClick={() => setAudible(take.id)}
                  aria-pressed={take.id === audible}
                  className={`p-1.5 rounded-full transition-colors cursor-pointer ${take.id === audible ? "text-white bg-white/15" : "text-white/50 hover:text-white hover:bg-white/10"}`}
                  title={
                    take.id === audible
                      ? t("compare.heard")
                      : t(subject === "draft" ? "compare.hearDraft" : "compare.hear", { number: index + 1 })
                  }
                  aria-label={
                    take.id === audible
                      ? t("compare.heard")
                      : t(subject === "draft" ? "compare.hearDraft" : "compare.hear", { number: index + 1 })
                  }
                >
                  {take.id === audible ? (
                    <Icon.volume size={14} strokeWidth={ICON_STROKE} />
                  ) : (
                    <Icon.muted size={14} strokeWidth={ICON_STROKE} />
                  )}
                </button>
                {onPin && (
                  <button
                    type="button"
                    onClick={() => onPin(take.id, !take.pinned)}
                    aria-pressed={Boolean(take.pinned)}
                    className="p-1.5 rounded-full text-white/70 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                    title={take.pinned ? t("compare.unpin") : t("compare.pin")}
                    aria-label={take.pinned ? t("compare.unpin") : t("compare.pin")}
                  >
                    <Icon.favorite size={14} strokeWidth={2} className={take.pinned ? "fill-white text-white" : ""} />
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="flex-none px-4 md:px-6 pb-3 space-y-3">
        <div className="flex items-center gap-3 text-white">
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              seek(time - FRAME);
            }}
            className="p-1.5 rounded-full text-white/70 hover:text-white hover:bg-white/10 cursor-pointer"
            title={t("compare.frameBack")}
            aria-label={t("compare.frameBack")}
          >
            <Icon.stepBack size={16} strokeWidth={ICON_STROKE} />
          </button>
          <button
            type="button"
            onClick={() => {
              if (!playing && length > 0 && time >= length) seek(0);
              setPlaying((value) => !value);
            }}
            className="w-9 h-9 rounded-full bg-white text-black flex items-center justify-center cursor-pointer"
            title={playing ? t("card.pause") : t("compare.play")}
            aria-label={playing ? t("card.pause") : t("compare.play")}
          >
            {playing ? (
              <Icon.pause size={16} strokeWidth={ICON_STROKE} />
            ) : (
              <Icon.play size={16} strokeWidth={ICON_STROKE} className="ml-0.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              seek(time + FRAME);
            }}
            className="p-1.5 rounded-full text-white/70 hover:text-white hover:bg-white/10 cursor-pointer"
            title={t("compare.frameForward")}
            aria-label={t("compare.frameForward")}
          >
            <Icon.stepForward size={16} strokeWidth={ICON_STROKE} />
          </button>
          <input
            type="range"
            min={0}
            max={length || 0}
            step={FRAME}
            value={Math.min(time, length || 0)}
            onChange={(event) => {
              setPlaying(false);
              seek(Number(event.target.value));
            }}
            className="flex-1 accent-white"
            aria-label={t("compare.scrub")}
          />
          <span className="text-2xs font-mono tabular-nums text-white/70 w-24 text-right">
            {time.toFixed(2)} / {length.toFixed(2)}s
          </span>
          <button
            type="button"
            onClick={() => setLoop((value) => !value)}
            aria-pressed={loop}
            className={`p-1.5 rounded-full transition-colors cursor-pointer ${loop ? "text-white bg-white/15" : "text-white/50 hover:text-white hover:bg-white/10"}`}
            title={t("compare.loop")}
            aria-label={t("compare.loop")}
          >
            <Icon.loop size={14} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        {takes.length > 2 && (
          <div
            className="flex items-center gap-2 overflow-x-auto pb-1"
            aria-label={subject === "draft" ? t("compare.chooseDrafts") : t("compare.choose")}
          >
            {takes.map((take) => {
              const on = shown.includes(take.id);
              const full = !on && shown.length >= COMPARE_MAX;
              return (
                <button
                  key={take.id}
                  type="button"
                  onClick={() => toggleShown(take.id)}
                  disabled={full}
                  aria-pressed={on}
                  title={full ? t("compare.full", { max: COMPARE_MAX }) : take.label}
                  className={`relative flex-none w-28 rounded-lg overflow-hidden border-2 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${on ? "border-white" : "border-transparent hover:border-white/40"}`}
                >
                  <div className="aspect-video bg-white/5">
                    {take.thumb && <img src={take.thumb} alt="" loading="lazy" className="w-full h-full object-cover" />}
                  </div>
                  <span className="absolute inset-x-0 bottom-0 bg-black/75 text-2xs text-white truncate px-1.5 py-0.5 text-left">
                    {take.label}
                  </span>
                  {take.current && <span className="absolute top-1 left-1 w-2 h-2 rounded-full bg-accent" aria-hidden />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
