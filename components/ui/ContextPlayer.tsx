"use client";

import React, { useEffect, useRef, useState } from "react";
import { useT } from "@/src/i18n";

export interface ContextClip {
  src: string;
  label: string;
  duration_s?: number | null;
}

/** How much of the neighbouring shots plays around the take: enough to feel the cut. */
export const CONTEXT_SECONDS = 2;

interface Segment {
  src: string;
  label: string;
  /** Where it starts; a previous shot's tail is resolved once its length is known. */
  from: "start" | "tail";
  /** Seconds it plays; null plays to the end. */
  span: number | null;
}

export function contextSegments(take: ContextClip, before?: ContextClip | null, after?: ContextClip | null): Segment[] {
  return [
    ...(before ? [{ src: before.src, label: before.label, from: "tail" as const, span: CONTEXT_SECONDS }] : []),
    { src: take.src, label: take.label, from: "start" as const, span: null },
    ...(after ? [{ src: after.src, label: after.label, from: "start" as const, span: CONTEXT_SECONDS }] : []),
  ];
}

/**
 * A take played between the end of the shot before and the start of the shot
 * after, as the cut will carry it. Every segment is mounted and seeked ahead of
 * time so a cut never shows black; the sequence loops.
 */
export function ContextPlayer({ take, before, after }: { take: ContextClip; before?: ContextClip | null; after?: ContextClip | null }) {
  const t = useT();
  const segments = contextSegments(take, before, after);
  const [index, setIndex] = useState(0);
  const players = useRef<Array<HTMLVideoElement | null>>([]);
  const starts = useRef<number[]>([]);

  const startOf = (el: HTMLVideoElement, segment: Segment) =>
    segment.from === "tail" && segment.span !== null ? Math.max(0, (el.duration || 0) - segment.span) : 0;

  useEffect(() => {
    const el = players.current[index];
    if (!el) return;
    const start = starts.current[index] ?? 0;
    try {
      el.currentTime = start;
    } catch {}
    el.play().catch(() => {});
    // The next one waits on its first frame.
    const nextIndex = (index + 1) % segments.length;
    const next = players.current[nextIndex];
    if (next && nextIndex !== index) {
      next.pause();
      try {
        next.currentTime = starts.current[nextIndex] ?? 0;
      } catch {}
    }
  }, [index, segments.length]);

  const advance = () => setIndex((current) => (current + 1) % segments.length);

  return (
    <div className="relative w-full h-full flex items-center justify-center">
      {segments.map((segment, i) => (
        <video
          key={`${i}:${segment.src}`}
          ref={(el) => {
            players.current[i] = el;
          }}
          src={segment.src}
          preload="auto"
          playsInline
          muted={false}
          onLoadedMetadata={(event) => {
            starts.current[i] = startOf(event.currentTarget, segment);
            if (i !== index) {
              try {
                event.currentTarget.currentTime = starts.current[i];
              } catch {}
            }
          }}
          onTimeUpdate={(event) => {
            if (i !== index || segment.span === null) return;
            if (event.currentTarget.currentTime >= (starts.current[i] ?? 0) + segment.span) advance();
          }}
          onEnded={() => {
            if (i === index) advance();
          }}
          className={`absolute max-h-full max-w-full rounded-2xl object-contain shadow-2xl bg-black/60 ${i === index ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        />
      ))}
      <span className="absolute top-2 left-1/2 -translate-x-1/2 px-2.5 py-0.5 rounded-full bg-black/80 text-2xs text-white">
        {segments[index]?.src === take.src ? t("lightbox.contextThis") : segments[index]?.label}
      </span>
    </div>
  );
}
