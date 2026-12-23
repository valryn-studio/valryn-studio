"use client";

import React, { useEffect, useState } from "react";
import { peaksOf, waveBars } from "./peaks";

const BARS = 56;

/** An audio card's picture: the file's own waveform, flat until it is measured. */
export function CardWaveform({ src, shown, playing }: { src: string; shown: boolean; playing: boolean }) {
  const [bars, setBars] = useState<number[] | null>(null);
  useEffect(() => {
    if (!shown) return;
    let live = true;
    setBars(null);
    void peaksOf(`${src}${src.includes("?") ? "&" : "?"}peaks=1`).then((data) => {
      if (live && Array.isArray(data?.peaks)) setBars(waveBars(data.peaks, BARS));
    });
    return () => {
      live = false;
    };
  }, [src, shown]);
  return (
    <svg
      aria-hidden
      data-waveform={bars ? "measured" : "pending"}
      viewBox={`0 0 ${BARS * 2} 100`}
      preserveAspectRatio="none"
      className={`absolute inset-x-6 top-[18%] h-[52%] w-[calc(100%-3rem)] pointer-events-none fill-accent transition-opacity ${playing ? "opacity-80" : "opacity-40 group-hover:opacity-60"}`}
    >
      {(bars ?? Array<number>(BARS).fill(0)).map((bar, index) => {
        const height = Math.max(2, bar * 100);
        return <rect key={index} x={index * 2 + 0.4} width={1.2} y={(100 - height) / 2} height={height} />;
      })}
    </svg>
  );
}
