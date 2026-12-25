"use client";

import React, { useEffect, useRef } from "react";
import type { PlayClock } from "./clock";
import { dbToGain, mediaUrl, type LayerClip, type Timeline, type TimelineItem } from "./model";
import { GradeCanvas, type Layer } from "./grade-gl";
import { holdMedia, releaseMedia, useReleaseOnUnmount } from "../../ui/media-hold";
import { useT } from "@/src/i18n";

/*
  The cut played live from its own files, for editing: the picture items in
  order on two video elements that take turns (the next shot loaded and parked
  at its in point while the current one plays), dissolves as a cross-fade of
  the two, stills and title cards, layer clips over the picture, cues at the
  levels and fades the render mixes them at, and the subtitle lines. Every
  frame is placed from the clock imperatively; React only builds the elements
  when the timeline changes. Sounds and layer clips hold their files only
  while the playhead is near them, and the hidden player holds none: a
  17-minute film has hundreds, and loading them all left every other request
  waiting behind them.

  Sound plays at the gains the render levels each clip to, all lowered by the
  loudest clip's gain so none has to play above full volume: the balance is
  the render's, the overall level is not. A clip set to its clean voice plays
  that file beside its silent picture. When the cut is graded, the pictures
  are drawn on a WebGL canvas through the same LUT files the render applies
  (grade-gl.ts); Compare leaves the left half ungraded. It previews, it does
  not render: music is not ducked and the delivery loudness is not applied.
  Render makes the film.
*/

/** How far a playing element may drift from the clock before it is moved back. */
const DRIFT_S = 0.15;
/** How long before it plays a sound or layer clip is loaded, and how long after it is kept, for a step back. */
const LOAD_AHEAD_S = 10;
const KEEP_BEHIND_S = 3;

/** Hold a clip's file while the playhead is near its stretch of film, else let it go. */
function holdNear(el: HTMLMediaElement | HTMLImageElement, src: string, t: number, start: number, length: number) {
  if (t >= start - LOAD_AHEAD_S && t < start + length + KEEP_BEHIND_S) holdMedia(el, src);
  else releaseMedia(el);
}

type Slot = { el: HTMLVideoElement; item: TimelineItem | null };

function itemsAt(items: TimelineItem[], t: number) {
  return items.filter((item) => t >= item.start_s - 1e-4 && t < item.start_s + item.duration_s);
}

/** Where a shot item is in its take `into` seconds after it starts: at its speed, held on its last frame through freeze_s. */
function takeTime(item: TimelineItem, into: number): { at: number; moving: boolean } {
  const speed = item.edit.speed ?? 1;
  const moving = item.duration_s - (item.edit.freeze_s ?? 0);
  return { at: (item.edit.in_s ?? 0) + Math.min(into, moving) * speed, moving: into < moving };
}

function sync(el: HTMLMediaElement, at: number, playing: boolean) {
  if (Math.abs(el.currentTime - at) > (playing ? DRIFT_S : 0.02)) {
    try {
      el.currentTime = at;
    } catch {
      /* not loaded yet */
    }
  }
  if (playing && el.paused) void el.play().catch(() => {});
  if (!playing && !el.paused) el.pause();
}

/** 0 to 1: a fade in over `fadeIn` from 0 and out over `fadeOut` to `length`. */
function envelope(t: number, length: number, fadeIn = 0, fadeOut = 0) {
  let level = 1;
  if (fadeIn > 0 && t < fadeIn) level = Math.min(level, t / fadeIn);
  if (fadeOut > 0 && t > length - fadeOut) level = Math.min(level, (length - t) / fadeOut);
  return Math.max(0, Math.min(1, level));
}

export function Player({
  projectId,
  timeline,
  clock,
  aspectRatio,
  compare = false,
  hidden = false,
}: {
  projectId: string;
  timeline: Timeline;
  clock: PlayClock;
  aspectRatio: string;
  compare?: boolean;
  /** Out of sight behind the drafts: every file is let go until it is shown again. */
  hidden?: boolean;
}) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const graded = timeline.items.some((item) => item.lut);
  const videoA = useRef<HTMLVideoElement>(null);
  const videoB = useRef<HTMLVideoElement>(null);
  const still = useRef<HTMLImageElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLDivElement>(null);
  const subtitle = useRef<HTMLDivElement>(null);
  const layerEls = useRef(new Map<string, HTMLVideoElement | HTMLImageElement>());
  const cueEls = useRef(new Map<string, HTMLAudioElement>());
  const voiceEls = useRef(new Map<number, HTMLAudioElement>());
  /** Clips whose sound is another file than their picture (a clean voice). */
  useReleaseOnUnmount(videoA);
  useReleaseOnUnmount(videoB);
  const voiced = timeline.items.filter((item) => item.sound && item.path && item.sound.path !== item.path);

  /*
    The grade's WebGL program and loaded LUTs live as long as the cut is graded,
    not one edit: rebuilding them on every timeline change refetched each LUT.
  */
  const gradeRef = useRef<GradeCanvas | null>(null);
  useEffect(() => {
    if (!graded || !canvas.current) return;
    let made: GradeCanvas | null = null;
    try {
      made = GradeCanvas.create(canvas.current);
    } catch {
      made = null;
    }
    gradeRef.current = made;
    return () => {
      made?.dispose();
      if (gradeRef.current === made) gradeRef.current = null;
    };
  }, [graded]);

  useEffect(() => {
    if (hidden) {
      for (const el of [
        videoA.current,
        videoB.current,
        ...layerEls.current.values(),
        ...cueEls.current.values(),
        ...voiceEls.current.values(),
      ])
        if (el) releaseMedia(el);
      return;
    }
    // The loudest clip plays at full volume and every other at its distance below it.
    const headroom = Math.max(0, ...timeline.items.map((item) => item.sound?.gain_db ?? 0), ...timeline.cues.map((cue) => cue.mix.gain_db));
    const volume = (db: number) => Math.max(0, Math.min(1, dbToGain(db - headroom)));
    const slots: Slot[] = [
      { el: videoA.current!, item: null },
      { el: videoB.current!, item: null },
    ];
    const shots = timeline.items.filter((item) => item.kind === "shot" && item.path);
    const load = (slot: Slot, item: TimelineItem) => {
      if (slot.item?.index === item.index) return;
      slot.item = item;
      holdMedia(slot.el, mediaUrl(projectId, item.path!));
      try {
        slot.el.currentTime = item.edit.in_s ?? 0;
      } catch {
        /* set once metadata loads */
      }
    };

    // The registries are Maps filled in place and never replaced, so holding them here still pauses whatever plays at cleanup.
    const cues = cueEls.current;
    const voices = voiceEls.current;
    const grade = graded ? (gradeRef.current ?? null) : null;
    const layers = layerEls.current;
    const voicedItems = timeline.items.filter((item) => item.sound && item.path && item.sound.path !== item.path);
    const frame = (t: number, playing: boolean) => {
      const drawn: Array<Layer & { z: number }> = [];
      for (const item of voicedItems) {
        const el = voices.get(item.index);
        if (el) holdNear(el, mediaUrl(projectId, item.sound!.path), t, item.start_s, item.duration_s);
      }
      const visible = itemsAt(timeline.items, t);
      // Picture: the shot items playing now, else the next one parked in a free slot.
      const visibleShots = visible.filter((item) => item.kind === "shot" && item.path);
      for (const item of visibleShots) {
        const slot =
          slots.find((entry) => entry.item?.index === item.index) ??
          slots.find((entry) => !visibleShots.some((shot) => shot.index === entry.item?.index))!;
        load(slot, item);
      }
      const next = shots.find((item) => item.start_s > t && !visibleShots.some((shot) => shot.index === item.index));
      const free = slots.find((entry) => !visibleShots.some((shot) => shot.index === entry.item?.index));
      if (next && free) load(free, next);
      for (const slot of slots) {
        const item = slot.item;
        const on = !!item && visibleShots.some((shot) => shot.index === item.index);
        if (!on || !item) {
          slot.el.style.opacity = "0";
          if (!slot.el.paused) slot.el.pause();
          if (item) {
            try {
              if (Math.abs(slot.el.currentTime - (item.edit.in_s ?? 0)) > 0.02) slot.el.currentTime = item.edit.in_s ?? 0;
            } catch {
              /* not loaded */
            }
          }
          continue;
        }
        const into = t - item.start_s;
        // An item dissolving in rises over the one under it; the sound crosses with the picture.
        const rise = item.dissolve_s > 0 && into < item.dissolve_s ? into / item.dissolve_s : 1;
        // A backdrop shows in place of the take's picture; the take still plays for its sound.
        const shown = item.edit.backdrop;
        slot.el.style.opacity = grade || shown ? "0" : String(rise);
        slot.el.style.zIndex = String(item.index);
        if (!shown) drawn.push({ source: slot.el, lut: item.lut, alpha: rise, z: item.index });
        const level = item.edit.mute ? 0 : volume(item.sound?.gain_db ?? 0);
        const next = timeline.items[item.index + 1];
        const fall = next && next.dissolve_s > 0 && t > next.start_s ? 1 - (t - next.start_s) / next.dissolve_s : 1;
        const voice = voiceEls.current.get(item.index);
        slot.el.volume = voice ? 0 : Math.max(0, Math.min(1, level * rise * fall));
        // A retimed item plays at its speed and holds still, silent, through its freeze.
        const place = takeTime(item, into);
        slot.el.playbackRate = voice ? 1 : (item.edit.speed ?? 1);
        if (!place.moving) slot.el.volume = 0;
        sync(slot.el, place.at, playing && place.moving);
        if (voice) {
          voice.playbackRate = item.edit.speed ?? 1;
          voice.volume = place.moving ? Math.max(0, Math.min(1, level * rise * fall)) : 0;
          sync(voice, place.at, playing && place.moving);
        }
      }
      for (const [index, el] of voiceEls.current) {
        if (!visibleShots.some((shot) => shot.index === index) && !el.paused) el.pause();
      }
      if (backdrop.current) {
        const behind = visibleShots.find((item) => item.edit.backdrop)?.edit.backdrop;
        backdrop.current.style.display = behind ? "block" : "none";
        if (behind) {
          backdrop.current.style.backgroundColor = "color" in behind ? behind.color : "black";
          backdrop.current.style.backgroundImage = "image" in behind ? `url("${mediaUrl(projectId, behind.image)}")` : "none";
        }
      }
      // Stills and title cards, on top of the picture when they play.
      const stillItem = visible.find((item) => item.kind === "image");
      const titleItem = visible.find((item) => item.kind === "title");
      if (still.current) {
        if (stillItem?.path) {
          const src = mediaUrl(projectId, stillItem.path);
          if (!still.current.src.endsWith(src)) still.current.src = src;
          const rise =
            stillItem.dissolve_s > 0 && t - stillItem.start_s < stillItem.dissolve_s ? (t - stillItem.start_s) / stillItem.dissolve_s : 1;
          still.current.style.opacity = grade ? "0" : String(rise);
          still.current.style.display = "block";
          drawn.push({ source: still.current, lut: stillItem.lut, alpha: rise, z: stillItem.index });
        } else still.current.style.display = "none";
      }
      grade?.draw(
        drawn.sort((a, b) => a.z - b.z),
        compare ? 0.5 : 0,
      );
      if (title.current) {
        title.current.style.display = titleItem ? "flex" : "none";
        if (titleItem) {
          title.current.dataset.title = titleItem.edit.title ?? "";
          title.current.querySelector("[data-line=title]")!.textContent = titleItem.edit.title ?? "";
          title.current.querySelector("[data-line=subtitle]")!.textContent = titleItem.edit.subtitle ?? "";
        }
      }
      // Layers: each clip shown, timed and faded over its own stretch.
      for (const layer of timeline.layers)
        for (const clip of layer.clips) {
          const el = layerEls.current.get(clip.id);
          if (!el) continue;
          holdNear(el, mediaUrl(projectId, clip.path), t, clip.start_s, clip.play_s);
          const into = t - clip.start_s;
          const on = into >= 0 && into < clip.play_s;
          el.style.display = on ? "block" : "none";
          if (!on) {
            if (el instanceof HTMLVideoElement && !el.paused) el.pause();
            continue;
          }
          el.style.opacity = String((clip.opacity ?? 1) * envelope(into, clip.play_s, clip.fade_in_s, clip.fade_out_s));
          if (el instanceof HTMLVideoElement) {
            el.muted = true;
            sync(el, (clip.in_s ?? 0) + into, playing);
          }
        }
      // Cues at the render's level and fades.
      for (const cue of timeline.cues) {
        const el = cueEls.current.get(cue.id);
        if (!el) continue;
        holdNear(el, mediaUrl(projectId, cue.sound?.path ?? cue.path), t, cue.start_s, cue.play_s);
        const into = t - cue.start_s;
        if (into < 0 || into >= cue.play_s) {
          if (!el.paused) el.pause();
          continue;
        }
        el.volume = Math.max(0, Math.min(1, volume(cue.mix.gain_db) * envelope(into, cue.play_s, cue.mix.fade_in_s, cue.mix.fade_out_s)));
        sync(el, (cue.in_s ?? 0) + into, playing);
      }
      // Subtitles: the line on screen now.
      if (subtitle.current) {
        const line = timeline.subtitles?.lines.find((entry) => t >= entry.start && t < entry.end);
        subtitle.current.textContent = line?.text ?? "";
        subtitle.current.style.display = line ? "block" : "none";
      }
    };
    const stop = clock.subscribe(frame);
    // A paused picture is drawn again once a seek lands or a still loads.
    const redraw = () => {
      if (!clock.playing) frame(clock.time, false);
    };
    if (grade) grade.onReady = redraw;
    const sources: Array<HTMLVideoElement | HTMLImageElement> = [
      ...slots.map((slot) => slot.el),
      ...(still.current ? [still.current] : []),
    ];
    for (const el of sources) {
      el.addEventListener("seeked", redraw);
      el.addEventListener("loadeddata", redraw);
      el.addEventListener("load", redraw);
    }
    return () => {
      stop();
      for (const el of sources) {
        el.removeEventListener("seeked", redraw);
        el.removeEventListener("loadeddata", redraw);
        el.removeEventListener("load", redraw);
      }
      if (grade) grade.onReady = () => {};
      for (const slot of slots) slot.el.pause();
      for (const el of layers.values()) if (el instanceof HTMLVideoElement) el.pause();
      for (const el of cues.values()) el.pause();
      for (const el of voices.values()) el.pause();
    };
  }, [timeline, clock, projectId, graded, compare, hidden]);

  const [w, h] = aspectRatio.split(":").map(Number);
  return (
    <div className="relative h-full w-full flex items-center justify-center overflow-hidden rounded-block bg-black">
      {/* isolate: the frame's layer z-indices (999 to 2000) order its own layers and never rise above dialogs. */}
      <div
        className="relative isolate max-h-full max-w-full overflow-hidden bg-black"
        style={{ aspectRatio: `${w || 16} / ${h || 9}`, height: "100%" }}
      >
        <video ref={videoA} playsInline preload="auto" className="absolute inset-0 h-full w-full object-contain" style={{ opacity: 0 }} />
        <video ref={videoB} playsInline preload="auto" className="absolute inset-0 h-full w-full object-contain" style={{ opacity: 0 }} />
        {graded && (
          <canvas
            key="grade"
            ref={canvas}
            aria-label={t("player.graded")}
            className="absolute inset-0 h-full w-full"
            style={{ zIndex: 999 }}
          />
        )}
        <div
          ref={backdrop}
          aria-hidden
          className="absolute inset-0 bg-contain bg-center bg-no-repeat"
          style={{ display: "none", zIndex: 1000 }}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img ref={still} alt="" className="absolute inset-0 h-full w-full object-contain" style={{ display: "none", zIndex: 1000 }} />
        <div
          ref={title}
          className="absolute inset-0 flex-col items-center justify-center gap-2 bg-black text-center text-white"
          style={{ display: "none", zIndex: 1001 }}
        >
          <span data-line="title" className="text-lg" />
          <span data-line="subtitle" className="text-xs text-white/80" />
        </div>
        {timeline.layers.map((layer, layerIndex) =>
          layer.clips.map((clip) => (
            <LayerElement
              key={clip.id}
              clip={clip}
              z={1100 + layerIndex}
              register={(el) => {
                if (el) layerEls.current.set(clip.id, el);
                else layerEls.current.delete(clip.id);
              }}
            />
          )),
        )}
        <div
          ref={subtitle}
          className="absolute inset-x-[6%] bottom-[6%] text-center text-sm text-white"
          style={{ display: "none", zIndex: 2000, textShadow: "0 0 3px black, 0 0 3px black" }}
        />
      </div>
      {timeline.cues.map((cue) => (
        <SoundElement
          key={cue.id}
          register={(el) => {
            if (el) cueEls.current.set(cue.id, el);
            else cueEls.current.delete(cue.id);
          }}
        />
      ))}
      {voiced.map((item) => (
        <SoundElement
          key={`${item.index}-${item.sound!.path}`}
          register={(el) => {
            if (el) voiceEls.current.set(item.index, el);
            else voiceEls.current.delete(item.index);
          }}
        />
      ))}
    </div>
  );
}

/** A layer clip, fitted inside the frame (or filling it, cropped, with fit cover), scaled, centred at its x and y, as the render places it. */
function LayerElement({
  clip,
  z,
  register,
}: {
  clip: LayerClip;
  z: number;
  register: (el: HTMLVideoElement | HTMLImageElement | null) => void;
}) {
  const style: React.CSSProperties = {
    position: "absolute",
    left: `${(clip.x ?? 0.5) * 100}%`,
    top: `${(clip.y ?? 0.5) * 100}%`,
    width: `${(clip.scale ?? 1) * 100}%`,
    height: `${(clip.scale ?? 1) * 100}%`,
    transform: "translate(-50%, -50%)",
    objectFit: clip.fit === "cover" ? "cover" : "contain",
    display: "none",
    zIndex: z,
    pointerEvents: "none",
  };
  const element = useRef<HTMLVideoElement | HTMLImageElement | null>(null);
  useReleaseOnUnmount(element);
  const set = (el: HTMLVideoElement | HTMLImageElement | null) => {
    element.current = el;
    register(el);
  };
  // The player gives each its file when the playhead nears it (holdNear).
  // eslint-disable-next-line @next/next/no-img-element
  return clip.kind === "image" ? (
    <img ref={set} alt="" style={style} />
  ) : (
    <video ref={set} muted playsInline preload="auto" style={style} />
  );
}

/** A cue's or a clean voice's sound; the player gives it its file when the playhead nears it (holdNear). */
function SoundElement({ register }: { register: (el: HTMLAudioElement | null) => void }) {
  const element = useRef<HTMLAudioElement | null>(null);
  useReleaseOnUnmount(element);
  return (
    <audio
      ref={(el) => {
        element.current = el;
        register(el);
      }}
      preload="auto"
    />
  );
}
