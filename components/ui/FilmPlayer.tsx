"use client";

import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { useT } from "@/src/i18n";
import { FilmVideo } from "./FilmVideo";
import { Icon, ICON_STROKE } from "./icons";
import { FRAME } from "./TakeCompare";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const BUTTON = "flex-none rounded-full p-1.5 text-white/70 hover:bg-white/10 hover:text-white cursor-pointer";

/**
 * A finished film with Valryn's own controls under the picture, never over it. `children` are its subtitle tracks.
 * With `keys`, the page's Space plays it and its arrows step a frame, or a second with Shift.
 */
export function FilmPlayer({
  ref,
  src,
  children,
  keys = false,
  ...props
}: Omit<React.ComponentProps<typeof FilmVideo>, "className" | "controls"> & { keys?: boolean }) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const scrub = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => video.current!, []);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [sound, setSound] = useState({ volume: 1, muted: false });
  const [full, setFull] = useState(false);

  useEffect(() => {
    const el = video.current!;
    const read = () => {
      setPlaying(!el.paused);
      setTime(el.currentTime || 0);
      setLength(Number.isFinite(el.duration) ? el.duration : 0);
      setSound({ volume: el.volume, muted: el.muted });
    };
    const events = [
      "play",
      "pause",
      "ended",
      "timeupdate",
      "seeking",
      "seeked",
      "loadedmetadata",
      "durationchange",
      "volumechange",
      "emptied",
    ];
    events.forEach((name) => el.addEventListener(name, read));
    const onFull = () => setFull(document.fullscreenElement === frame.current);
    document.addEventListener("fullscreenchange", onFull);
    return () => {
      events.forEach((name) => el.removeEventListener(name, read));
      document.removeEventListener("fullscreenchange", onFull);
    };
  }, []);

  const toggle = () => {
    const el = video.current!;
    // A play cut short by a pause or another film is not an error.
    if (el.paused) void el.play()?.catch(() => {});
    else el.pause();
  };
  useEffect(() => {
    if (!keys) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // A field takes its own keys, except the film's own position bar; so does an open dialog.
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (target !== scrub.current && target.closest?.("input:not([type=checkbox]), textarea, select, [contenteditable=true]")) ||
        document.querySelector("[role=dialog]")
      )
        return;
      const el = video.current!;
      if (event.key === " ") {
        // Space ticks a focused checkbox.
        if (target !== scrub.current && target.closest?.("input")) return;
        event.preventDefault();
        if (!event.repeat) toggle();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        el.pause();
        const step = event.shiftKey ? 1 : FRAME;
        const to = el.currentTime + (event.key === "ArrowLeft" ? -step : step);
        el.currentTime = Math.max(0, Number.isFinite(el.duration) ? Math.min(to, el.duration) : to);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keys]);
  const silent = sound.muted || sound.volume === 0;
  return (
    <div ref={frame} className="flex h-full w-full min-w-0 flex-col bg-black">
      <FilmVideo {...props} ref={video} src={src} onClick={toggle} className="min-h-0 w-full flex-1 object-contain">
        {children}
      </FilmVideo>
      <div className="flex-none px-3 pb-2 pt-1 text-white">
        <input
          ref={scrub}
          type="range"
          min={0}
          max={length}
          step={0.1}
          value={Math.min(time, length)}
          onChange={(event) => {
            video.current!.currentTime = Number(event.target.value);
            setTime(Number(event.target.value));
          }}
          aria-label={t("compare.scrub")}
          title={keys ? t("player.keysTitle") : undefined}
          aria-valuetext={clock(time)}
          className="film-range block w-full"
        />
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={toggle}
            aria-label={t(playing ? "card.pause" : "compare.play")}
            title={t(playing ? "card.pause" : "compare.play")}
            className={BUTTON}
          >
            {playing ? <Icon.pause size={16} strokeWidth={ICON_STROKE} /> : <Icon.play size={16} strokeWidth={ICON_STROKE} />}
          </button>
          <span className="flex-none font-mono text-2xs tabular-nums text-white/70">
            {clock(time)} / {clock(length)}
          </span>
          <span className="flex-1" />
          <button
            type="button"
            aria-pressed={silent}
            onClick={() => {
              const el = video.current!;
              if (silent && el.volume === 0) el.volume = 1;
              el.muted = !silent;
            }}
            aria-label={t("inspector.mute")}
            title={t("inspector.mute")}
            className={BUTTON}
          >
            {silent ? <Icon.muted size={14} strokeWidth={ICON_STROKE} /> : <Icon.volume size={14} strokeWidth={ICON_STROKE} />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={silent ? 0 : sound.volume}
            onChange={(event) => {
              video.current!.volume = Number(event.target.value);
              video.current!.muted = false;
            }}
            aria-label={t("inspector.volume")}
            className="film-range w-16 min-w-0"
          />
          <button
            type="button"
            onClick={() => void (full ? document.exitFullscreen() : frame.current!.requestFullscreen()).catch(() => {})}
            aria-label={t(full ? "player.exitFullScreen" : "player.fullScreen")}
            title={t(full ? "player.exitFullScreen" : "player.fullScreen")}
            className={BUTTON}
          >
            {full ? <Icon.exitFullScreen size={14} strokeWidth={ICON_STROKE} /> : <Icon.fullScreen size={14} strokeWidth={ICON_STROKE} />}
          </button>
        </div>
      </div>
    </div>
  );
}
