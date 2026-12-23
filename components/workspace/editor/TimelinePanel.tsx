"use client";

import { peaksCache, peaksOf, remember } from "../../ui/peaks";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import type { PlayClock } from "./clock";
import {
  fileLabel,
  lanesOf,
  mediaUrl,
  type LayerTrack,
  selectedParts,
  snapFrame,
  type CueKind,
  type LayerClip,
  type Selection,
  type SubtitleLine,
  type Timeline,
  type TimelineCue,
  type TimelineItem,
} from "./model";
import { useT } from "@/src/i18n";

/*
  The cut as tracks on one clock, CapCut's way: layers above, the picture on
  one magnetic main track (no gaps; trimming ripples), each take's own sound
  linked below it, then sound separated from its picture (dialogue, effects),
  narration, music and subtitles. Clips of a sound track may overlap; they
  stack in lanes. Ctrl- or Shift-click adds to the selection. Every gesture is one op on
  release; while dragging, the panel only previews. Drawings come from the
  server: a filmstrip per take and a waveform per sound, cached there.
*/

export type TimelineEdit =
  | { op: "trim"; item_id: string; in_s?: number | null; out_s?: number | null; duration_s?: number }
  | { op: "move_items"; item_ids: string[]; to_index: number }
  | { op: "update_cue"; cue_id: string; start_s?: number; duration_s?: number }
  | { op: "update_layer_clip"; clip_id: string; start_s?: number; duration_s?: number }
  | { op: "update_subtitle_line"; index: number; start_s?: number; end_s?: number }
  | { op: "drop"; media: DraggedMedia; row: Row; at_s: number };

/** What the bin hands the timeline when a file is dragged onto it. */
export interface DraggedMedia {
  path: string;
  kind: "video" | "image" | "audio";
  duration_s: number | null;
  audio_kind?: string;
}
export const DRAG_TYPE = "application/x-valryn-media";

export type Row = { kind: "layer"; track: LayerTrack | null } | { kind: "main" } | { kind: "cue"; cue_kind: CueKind };

const LABEL_W = 92;
const RULER_H = 30;
const HEIGHTS = { layer: 34, main: 60, sound: 32, cue: 32, subtitles: 24 } as const;
const SNAP_PX = 8;
/** The most the picture track grows to fill a tall timeline; past it the space stays below the tracks. */
const MAIN_GROW_MAX = 90;

/** How much taller the picture track is drawn so the tracks fill the view: what is left, up to the cap. */
export function mainGrowth(viewHeight: number, tracksHeight: number) {
  return Math.max(0, Math.min(MAIN_GROW_MAX, Math.floor(viewHeight - tracksHeight - 2)));
}

/** A scene band's words at its width: number and name, the number alone, or nothing, never cut into each other. */
export function sceneBandLabel(number: number | string, name: string, widthPx: number) {
  const full = `${number} ${name}`;
  // About 6px a character at the 2xs size, and 8px of padding.
  if (widthPx >= full.length * 6 + 8) return full;
  if (widthPx >= String(number).length * 6 + 8) return String(number);
  return "";
}

/** A clip shows its label only where it fits a few characters; its title always has it. */
export const CLIP_LABEL_MIN_PX = 36;

type Drag =
  | { kind: "trim"; item: TimelineItem; edge: "in" | "out"; x0: number; delta: number }
  | { kind: "reorder"; item: TimelineItem; x0: number; x: number }
  | { kind: "cue"; cue: TimelineCue; mode: "move" | "length"; x0: number; delta: number }
  | { kind: "clip"; clip: LayerClip; mode: "move" | "length"; x0: number; delta: number }
  | { kind: "subtitle"; line: SubtitleLine; mode: "move" | "start" | "end"; x0: number; delta: number };

/* One filmstrip per take and one waveform per sound, fetched once (`components/ui/peaks.ts`). */
export { peaksCache, peaksOf };
const stripCache = new Map<string, Promise<HTMLImageElement | null>>();
function stripOf(url: string) {
  return remember(
    stripCache,
    url,
    () =>
      new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = url;
      }),
  );
}

/** A sound's waveform from `from` seconds into its file, drawn over `seconds` at `zoom` px/s. */
function Waveform({
  url,
  from,
  seconds,
  zoom,
  height,
  shown,
}: {
  url: string;
  from: number;
  seconds: number;
  zoom: number;
  height: number;
  shown: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const width = Math.max(1, Math.round(seconds * zoom));
  useEffect(() => {
    if (!shown) return;
    let live = true;
    void peaksOf(url).then((data) => {
      const el = canvas.current;
      if (!live || !el || !data) return;
      const ctx = el.getContext("2d")!;
      ctx.clearRect(0, 0, el.width, el.height);
      ctx.fillStyle = getComputedStyle(el).color;
      for (let x = 0; x < el.width; x++) {
        const at = Math.floor((from + x / zoom) * data.rate);
        const peak = data.peaks[at] ?? 0;
        const bar = Math.max(1, Math.round(Math.sqrt(peak) * (el.height - 2)));
        ctx.fillRect(x, (el.height - bar) / 2, 1, bar);
      }
    });
    return () => {
      live = false;
    };
  }, [url, from, zoom, width, height, shown]);
  if (!shown) return <div style={{ width, height }} aria-hidden />;
  return <canvas ref={canvas} width={width} height={height} className="block text-ink-faint" style={{ width, height }} aria-hidden />;
}

/** A take's frames across a picture item, each at its own aspect, as CapCut tiles them. */
function Filmstrip({
  url,
  from,
  seconds,
  zoom,
  height,
  tiles,
  shown,
}: {
  url: string;
  from: number;
  seconds: number;
  zoom: number;
  height: number;
  tiles: number;
  shown: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const width = Math.max(1, Math.round(seconds * zoom));
  useEffect(() => {
    if (!shown) return;
    let live = true;
    void stripOf(url).then((img) => {
      const el = canvas.current;
      if (!live || !el || !img) return;
      const ctx = el.getContext("2d")!;
      ctx.clearRect(0, 0, el.width, el.height);
      // One tile per second of the take (as the server makes them); each drawn at its own aspect, showing the second it falls on.
      const tileW = img.naturalWidth / tiles;
      const drawW = (tileW / img.naturalHeight) * el.height;
      for (let x = 0; x < el.width; x += drawW) {
        const second = Math.min(Math.floor(from + (x + drawW / 2) / zoom), tiles - 1);
        ctx.drawImage(img, Math.max(0, second) * tileW, 0, tileW, img.naturalHeight, x, 0, drawW, el.height);
      }
    });
    return () => {
      live = false;
    };
  }, [url, from, zoom, width, height, tiles, shown]);
  if (!shown) return <div style={{ width, height }} aria-hidden />;
  return <canvas ref={canvas} width={width} height={height} className="block" style={{ width, height }} aria-hidden />;
}
export function TimelinePanel({
  projectId,
  timeline,
  clock,
  zoom,
  selection,
  snapping,
  marks,
  onSelect,
  onEdit,
  onZoom,
}: {
  projectId: string;
  timeline: Timeline;
  clock: PlayClock;
  zoom: number;
  selection: Selection;
  snapping: boolean;
  marks: { in: number | null; out: number | null };
  /** `audio` when the click was on a take's sound, so the inspector opens its Audio tab. */
  onSelect: (selection: Selection, additive?: boolean, tab?: "audio") => void;
  onEdit: (edit: TimelineEdit) => void;
  onZoom: (zoom: number, anchorTime: number) => void;
}) {
  const t = useT();
  const scroller = useRef<HTMLDivElement>(null);
  /** Ends a ruler scrub; called again on unmount so its window listeners never outlive the panel. */
  const rulerDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => rulerDrag.current?.(), []);
  const playhead = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** The drag as it stands, for the release handler: an edit is sent from there, never from inside a state update. */
  const dragRef = useRef<Drag | null>(null);
  useEffect(() => {
    dragRef.current = drag;
  }, [drag]);
  const [dropAt, setDropAt] = useState<{ row: string; x: number } | null>(null);
  const width = Math.max(timeline.total_s * zoom + 240, 600);
  const fps = timeline.fps;

  /*
    The seconds in view, with one view's width either side. Filmstrips and
    waveforms are fetched and drawn only there: a zoomed-in cut of a hundred
    and fifty takes draws the dozen on screen, not every one.
  */
  // Nothing until the view is measured, which is in this same commit: the clips' own effects run before this panel's.
  const [span, setSpan] = useState({ from: 0, to: -1 });
  const [viewHeight, setViewHeight] = useState(0);
  const [grow, setGrow] = useState(0);
  useEffect(() => {
    const view = scroller.current;
    if (!view) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      setViewHeight(view.clientHeight);
      const seen = Math.max(0, view.clientWidth - LABEL_W) / zoom;
      const start = view.scrollLeft / zoom;
      setSpan((current) => {
        const next = { from: start - seen, to: start + seen * 2 };
        return Math.abs(next.from - current.from) < 1e-3 && Math.abs(next.to - current.to) < 1e-3 ? current : next;
      });
    };
    const later = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    view.addEventListener("scroll", later, { passive: true });
    const resize = new ResizeObserver(later);
    resize.observe(view);
    return () => {
      view.removeEventListener("scroll", later);
      resize.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [zoom]);
  const inView = (start: number, seconds: number) => start + seconds >= span.from && start <= span.to;

  // The playhead follows the clock without re-rendering, and the view follows it while playing.
  useEffect(
    () =>
      clock.subscribe((time, playing) => {
        if (playhead.current) playhead.current.style.transform = `translateX(${time * zoom}px)`;
        const view = scroller.current;
        if (playing && view) {
          const x = time * zoom;
          if (x > view.scrollLeft + view.clientWidth - LABEL_W - 40 || x < view.scrollLeft) view.scrollLeft = Math.max(0, x - 80);
        }
      }),
    [clock, zoom],
  );

  /** Every edge an edit can snap to: cuts, the playhead, marks, cue and clip starts and ends. */
  const snapPoints = useMemo(() => {
    const points = new Set<number>([0, timeline.total_s]);
    for (const item of timeline.items) {
      points.add(item.start_s);
      points.add(item.start_s + item.duration_s);
    }
    for (const cue of timeline.cues) {
      points.add(cue.start_s);
      points.add(cue.start_s + cue.play_s);
    }
    for (const layer of timeline.layers)
      for (const clip of layer.clips) {
        points.add(clip.start_s);
        points.add(clip.start_s + clip.play_s);
      }
    if (marks.in !== null) points.add(marks.in);
    if (marks.out !== null) points.add(marks.out);
    return [...points];
  }, [timeline, marks]);
  const snap = useCallback(
    (time: number, ignore: number[] = []) => {
      let at = snapFrame(time, fps);
      if (!snapping) return at;
      const candidates = [...snapPoints.filter((point) => !ignore.some((skip) => Math.abs(skip - point) < 1e-6)), clock.time];
      let best = SNAP_PX / zoom;
      for (const point of candidates)
        if (Math.abs(point - time) < best) {
          best = Math.abs(point - time);
          at = point;
        }
      return at;
    },
    [snapPoints, snapping, zoom, fps, clock],
  );

  const timeAt = (clientX: number) => {
    // A pointer event can land after the panel unmounted.
    const view = scroller.current;
    if (!view) return clock.time;
    return Math.max(0, (clientX - view.getBoundingClientRect().left - LABEL_W + view.scrollLeft) / zoom);
  };

  // Ctrl+wheel zooms. React's onWheel is passive, where preventDefault cannot stop the page zooming too.
  useEffect(() => {
    const view = scroller.current;
    if (!view) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const anchor = Math.max(0, (event.clientX - view.getBoundingClientRect().left - LABEL_W + view.scrollLeft) / zoom);
      onZoom(Math.max(2, Math.min(400, zoom * (event.deltaY < 0 ? 1.2 : 1 / 1.2))), anchor);
    };
    view.addEventListener("wheel", wheel, { passive: false });
    return () => view.removeEventListener("wheel", wheel);
  }, [zoom, onZoom]);

  // Drags: the pointer is captured on the window, the edit sent on release.
  useEffect(() => {
    if (!drag) return;
    const move = (event: PointerEvent) => {
      setDrag((current) => {
        if (!current) return current;
        if (current.kind === "reorder") return { ...current, x: event.clientX };
        const raw = (event.clientX - current.x0) / zoom;
        if (current.kind === "trim") {
          // Never onto its own other edge: that would trim the clip away.
          const start = current.item.start_s,
            end = start + current.item.duration_s;
          const edge = current.edge === "in" ? start : end;
          return { ...current, delta: snap(edge + raw, [start, end]) - edge };
        }
        if (current.kind === "cue") {
          const edge = current.mode === "move" ? current.cue.start_s : current.cue.start_s + current.cue.play_s;
          return { ...current, delta: snap(edge + raw, [current.cue.start_s, current.cue.start_s + current.cue.play_s]) - edge };
        }
        if (current.kind === "subtitle") {
          const edge = current.mode === "end" ? current.line.end : current.line.start;
          return { ...current, delta: snap(edge + raw, [current.line.start, current.line.end]) - edge };
        }
        const edge = current.mode === "move" ? current.clip.start_s : current.clip.start_s + current.clip.play_s;
        return { ...current, delta: snap(edge + raw, [edge]) - edge };
      });
    };
    const up = () => {
      const current = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (current) finish(current);
    };
    // A cancelled pointer (a touch taken by the system, a lost capture) drops the drag without an edit.
    const cancel = () => {
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", cancel, { once: true });
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag?.kind, zoom, snap]);

  const finish = (done: Drag) => {
    if (done.kind === "trim") {
      if (Math.abs(done.delta) < 0.5 / fps || !done.item.item_id) return;
      const item = done.item;
      if (item.kind !== "shot") {
        onEdit({
          op: "trim",
          item_id: item.item_id!,
          duration_s: Math.max(1 / fps, item.duration_s + (done.edge === "out" ? done.delta : -done.delta)),
        });
        return;
      }
      // A drag is in film time; a retimed item's in and out are in its take's time, at its speed.
      const start = item.edit.in_s ?? 0;
      const speed = item.edit.speed ?? 1;
      const moving = item.duration_s - (item.edit.freeze_s ?? 0);
      if (done.edge === "in") onEdit({ op: "trim", item_id: item.item_id!, in_s: Math.max(0, snapFrame(start + done.delta * speed, fps)) });
      else onEdit({ op: "trim", item_id: item.item_id!, out_s: snapFrame(start + (moving + done.delta) * speed, fps) });
      return;
    }
    if (done.kind === "reorder") {
      if (Math.abs(done.x - done.x0) < 4 || !done.item.item_id) return;
      const at = timeAt(done.x);
      const rest = timeline.items.filter((item) => item.item_id && item.item_id !== done.item.item_id);
      const to = rest.filter((item) => item.start_s + item.duration_s / 2 < at).length;
      const from = rest.filter((item) => item.index < done.item.index).length;
      if (to !== from) onEdit({ op: "move_items", item_ids: [done.item.item_id], to_index: to });
      return;
    }
    if (done.kind === "cue") {
      if (Math.abs(done.delta) < 0.5 / fps) return;
      if (done.mode === "move") onEdit({ op: "update_cue", cue_id: done.cue.id, start_s: Math.max(0, done.cue.start_s + done.delta) });
      else onEdit({ op: "update_cue", cue_id: done.cue.id, duration_s: Math.max(1 / fps, done.cue.play_s + done.delta) });
      return;
    }
    if (done.kind === "subtitle") {
      if (Math.abs(done.delta) < 0.5 / fps) return;
      const { line, delta } = done;
      if (done.mode === "move")
        onEdit({
          op: "update_subtitle_line",
          index: line.index,
          start_s: Math.max(0, line.start + delta),
          end_s: Math.max(0, line.start + delta) + (line.end - line.start),
        });
      else if (done.mode === "start")
        onEdit({ op: "update_subtitle_line", index: line.index, start_s: Math.max(0, Math.min(line.end - 1 / fps, line.start + delta)) });
      else onEdit({ op: "update_subtitle_line", index: line.index, end_s: Math.max(line.start + 1 / fps, line.end + delta) });
      return;
    }
    if (Math.abs(done.delta) < 0.5 / fps) return;
    if (done.mode === "move")
      onEdit({ op: "update_layer_clip", clip_id: done.clip.id, start_s: Math.max(0, done.clip.start_s + done.delta) });
    else onEdit({ op: "update_layer_clip", clip_id: done.clip.id, duration_s: Math.max(1 / fps, done.clip.play_s + done.delta) });
  };

  const parts = selectedParts(selection);
  /** Enter or Space on a focused clip selects it, as a click does; the timeline's own keys (S, Delete) then act on it. */
  const keySelect = (select: () => void) => (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    select();
  };
  const selected = (kind: "item" | "cue" | "clip", id: string | null) => !!id && parts[`${kind}s`].includes(id);
  /** A click on a clip: it alone is selected, or with Ctrl/Shift it is added or taken out; true when a drag may start. */
  const pick = (next: Selection, event: React.PointerEvent, tab?: "audio") => {
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    onSelect(next, additive, tab);
    return !additive;
  };

  // Media dropped from the bin onto a row.
  const rowDrop = (row: Row, key: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
      event.preventDefault();
      setDropAt({ row: key, x: snap(timeAt(event.clientX)) * zoom });
    },
    onDragLeave: () => setDropAt(null),
    onDrop: (event: React.DragEvent) => {
      const raw = event.dataTransfer.getData(DRAG_TYPE);
      setDropAt(null);
      if (!raw) return;
      event.preventDefault();
      let media: DraggedMedia;
      try {
        media = JSON.parse(raw) as DraggedMedia;
      } catch {
        return;
      }
      onEdit({ op: "drop", media, row, at_s: snap(timeAt(event.clientX)) });
    },
  });

  // Media being dragged out of the bin. The rows change a moment after the drag starts: a browser ends a drag whose page moves under it at once.
  const [placing, setPlacing] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const start = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes(DRAG_TYPE)) timer = setTimeout(() => setPlacing(true), 0);
    };
    const end = () => {
      if (timer) clearTimeout(timer);
      setPlacing(false);
    };
    window.addEventListener("dragstart", start);
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => {
      end();
      window.removeEventListener("dragstart", start);
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
    };
  }, []);

  const scenesRow = (
    <div className="relative" style={{ height: RULER_H, width }}>
      {timeline.scenes
        .filter((scene) => !scene.skipped)
        .map((scene, index) => (
          <button
            key={`${scene.scene_id}-${index}`}
            type="button"
            title={`${scene.number} · ${scene.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onSelect({ kind: "scene", id: scene.scene_id });
              clock.seek(scene.start_s);
            }}
            className={`absolute top-0 h-3 truncate rounded-sm px-1 text-left text-2xs leading-3 cursor-pointer ${selection?.kind === "scene" && selection.id === scene.scene_id ? "bg-accent/25 text-ink" : index % 2 ? "bg-surface-2 text-ink-dim" : "bg-surface-2/60 text-ink-dim"}`}
            style={{ left: scene.start_s * zoom, width: Math.max(2, scene.duration_s * zoom - 1) }}
          >
            {sceneBandLabel(scene.number, scene.name, scene.duration_s * zoom - 1)}
          </button>
        ))}
      <Ruler total={timeline.total_s} zoom={zoom} />
    </div>
  );

  const itemBox = (item: TimelineItem) => {
    let left = item.start_s * zoom;
    let w = item.duration_s * zoom;
    if (drag?.kind === "trim" && drag.item.index === item.index) {
      if (drag.edge === "in") {
        w -= drag.delta * zoom;
      } else w += drag.delta * zoom;
    }
    if (drag?.kind === "reorder" && drag.item.index === item.index) left += drag.x - drag.x0;
    return { left, w: Math.max(2, w) };
  };

  const rows: Array<{ key: string; label: React.ReactNode; height: number; drop?: Row; body: React.ReactNode }> = [];
  // A track shows once it holds something, and every one of them while media is being dragged, to drop it on.
  // The two tracks over the picture, Graphics on top.
  for (const layer of [...timeline.layers].reverse()) {
    if (!layer.clips.length && !placing) continue;
    rows.push({
      key: `layer-${layer.id}`,
      label: (
        <span className="truncate">
          {layer.id === "graphics" ? t("timeline.layer.graphics") : layer.id === "overlay" ? t("timeline.layer.overlay") : layer.name}
        </span>
      ),
      height: HEIGHTS.layer,
      drop: { kind: "layer", track: layer.id },
      body: layer.clips.map((clip) => {
        const isDrag = drag?.kind === "clip" && drag.clip.id === clip.id;
        const left = (clip.start_s + (isDrag && drag.mode === "move" ? drag.delta : 0)) * zoom;
        const w = Math.max(4, (clip.play_s + (isDrag && drag.mode === "length" ? drag.delta : 0)) * zoom);
        return (
          <div
            key={clip.id}
            role="button"
            tabIndex={0}
            onKeyDown={keySelect(() => onSelect({ kind: "clip", ids: [clip.id] }))}
            aria-label={t("timeline.layerClip", { name: fileLabel(clip.path) })}
            title={clip.note || undefined}
            onPointerDown={(event) => {
              event.stopPropagation();
              if (pick({ kind: "clip", ids: [clip.id] }, event)) setDrag({ kind: "clip", clip, mode: "move", x0: event.clientX, delta: 0 });
            }}
            className={`absolute top-1 bottom-1 overflow-hidden rounded-md border text-2xs cursor-grab ${selected("clip", clip.id) ? "border-accent bg-surface-2" : "border-hairline bg-surface-2/70 hover:bg-surface-2"}`}
            style={{ left, width: w }}
          >
            <span className="absolute inset-0 flex items-center gap-1 px-1.5 truncate text-ink-dim">
              <Icon.layers size={11} strokeWidth={ICON_STROKE} />
              {fileLabel(clip.path)}
            </span>
            <span
              onPointerDown={(event) => {
                event.stopPropagation();
                onSelect({ kind: "clip", ids: [clip.id] });
                setDrag({ kind: "clip", clip, mode: "length", x0: event.clientX, delta: 0 });
              }}
              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-accent/40"
              aria-hidden
            />
          </div>
        );
      }),
    });
  }
  // The picture: one magnetic track.
  const mainHeight = HEIGHTS.main + grow;
  rows.push({
    key: "main",
    label: (
      <span className="flex items-center gap-1">
        <Icon.film size={12} strokeWidth={ICON_STROKE} />
        {t("timeline.picture")}
      </span>
    ),
    height: mainHeight,
    drop: { kind: "main" },
    body: timeline.items.map((item) => {
      const { left, w } = itemBox(item);
      const isSelected = selected("item", item.item_id);
      return (
        <div
          key={`${item.index}-${item.item_id ?? ""}`}
          role="button"
          tabIndex={0}
          onKeyDown={keySelect(() => onSelect(item.item_id ? { kind: "item", ids: [item.item_id] } : null))}
          aria-label={t("timeline.itemAria", { label: item.label, seconds: item.duration_s.toFixed(2) })}
          title={item.kind === "title" ? item.edit.title : item.label}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            if (pick(item.item_id ? { kind: "item", ids: [item.item_id] } : null, event))
              setDrag({ kind: "reorder", item, x0: event.clientX, x: event.clientX });
          }}
          className={`absolute top-0 bottom-0 overflow-hidden rounded-md border cursor-grab ${isSelected ? "border-accent z-10" : "border-hairline"} ${item.kind === "title" ? "bg-surface-2" : "bg-surface-1"}`}
          style={{ left, width: w }}
        >
          {item.kind === "shot" && item.edit.backdrop && "color" in item.edit.backdrop && (
            <div className="absolute inset-0" style={{ backgroundColor: item.edit.backdrop.color }} />
          )}
          {item.kind === "shot" && item.path && !item.edit.backdrop && (
            <Filmstrip
              url={mediaUrl(projectId, item.path, "?strip=1")}
              from={item.edit.in_s ?? 0}
              seconds={item.duration_s}
              zoom={zoom}
              height={mainHeight - 2}
              shown={inView(item.start_s, item.duration_s)}
              tiles={Math.max(1, Math.ceil((item.source_s ?? item.duration_s) - 0.001))}
            />
          )}
          {item.kind === "image" && item.path && inView(item.start_s, item.duration_s) && (
            // The still's small preview, as in the libraries: the full render is many times the bytes for a 60px tile.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={mediaUrl(projectId, item.path, /\.(png|jpe?g|webp)$/i.test(item.path) ? "?thumbnail=1" : "")}
              alt=""
              className="h-full w-auto object-cover opacity-80"
            />
          )}
          {w >= CLIP_LABEL_MIN_PX && (
            <span className="absolute left-0 right-0 bottom-0 truncate bg-black/55 px-1 text-2xs text-white">
              {item.dissolve_s > 0 && "◇ "}
              {item.kind === "title" ? item.edit.title : item.label}
            </span>
          )}
          <span
            onPointerDown={(event) => {
              event.stopPropagation();
              onSelect(item.item_id ? { kind: "item", ids: [item.item_id] } : null);
              setDrag({ kind: "trim", item, edge: "in", x0: event.clientX, delta: 0 });
            }}
            className="absolute left-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-white/0 hover:bg-white/60"
            aria-label={t("timeline.trimStart")}
          />
          <span
            onPointerDown={(event) => {
              event.stopPropagation();
              onSelect(item.item_id ? { kind: "item", ids: [item.item_id] } : null);
              setDrag({ kind: "trim", item, edge: "out", x0: event.clientX, delta: 0 });
            }}
            className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-white/0 hover:bg-white/60"
            aria-label={t("timeline.trimEnd")}
          />
        </div>
      );
    }),
  });
  // Each take's own sound, linked to its picture above: one clip per item, selecting that item.
  const sounding = timeline.items.filter((item) => item.kind === "shot" && item.path);
  if (sounding.length)
    rows.push({
      key: "sound",
      label: (
        <span className="flex items-center gap-1">
          <Icon.audio size={12} strokeWidth={ICON_STROKE} />
          {t("timeline.sound")}
        </span>
      ),
      height: HEIGHTS.sound,
      body: sounding.map((item) => {
        const { left, w } = itemBox(item);
        const muted = !!item.edit.mute;
        return (
          <div
            key={`s-${item.index}`}
            role="button"
            tabIndex={0}
            onKeyDown={keySelect(() => onSelect(item.item_id ? { kind: "item", ids: [item.item_id] } : null, false, "audio"))}
            aria-label={t(muted ? "timeline.soundOfOff" : "timeline.soundOf", { label: item.label })}
            title={muted ? t("timeline.soundOffTitle", { label: item.label }) : t("timeline.soundOnTitle", { label: item.label })}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              pick(item.item_id ? { kind: "item", ids: [item.item_id] } : null, event, "audio");
            }}
            className={`absolute top-0.5 bottom-0.5 overflow-hidden rounded-md border cursor-pointer ${selected("item", item.item_id) ? "border-accent bg-surface-2" : "border-ink/15 bg-surface-2 hover:border-ink/30"} ${muted ? "opacity-30" : ""}`}
            style={{ left: left + 1, width: Math.max(2, w - 2) }}
          >
            <Waveform
              url={mediaUrl(projectId, item.path!, "?peaks=1")}
              from={item.edit.in_s ?? 0}
              seconds={item.duration_s}
              zoom={zoom}
              height={HEIGHTS.sound - 6}
              shown={inView(item.start_s, item.duration_s)}
            />
          </div>
        );
      }),
    });
  // Sound tracks; overlapping clips stack in lanes. Dialogue and effects are filled by separating a sound, never by a drop.
  const CUE_TRACKS: Array<{ kind: CueKind; label: string; drop: boolean }> = [
    { kind: "dialogue", label: t("timeline.dialogue"), drop: false },
    { kind: "effects", label: t("timeline.effects"), drop: false },
    { kind: "narration", label: t("timeline.narration"), drop: true },
    { kind: "music", label: t("timeline.music"), drop: true },
  ];
  for (const track of CUE_TRACKS) {
    const kind = track.kind;
    const cues = timeline.cues.filter((cue) => cue.kind === kind);
    if (!cues.length && !(placing && track.drop)) continue;
    const { lane, count } = lanesOf(cues);
    rows.push({
      key: `cue-${kind}`,
      label: (
        <span className="flex items-center gap-1">
          <Icon.audio size={12} strokeWidth={ICON_STROKE} />
          {track.label}
        </span>
      ),
      height: HEIGHTS.cue * count,
      drop: { kind: "cue", cue_kind: kind },
      body: cues.map((cue) => {
        const isDrag = drag?.kind === "cue" && drag.cue.id === cue.id;
        const left = (cue.start_s + (isDrag && drag.mode === "move" ? drag.delta : 0)) * zoom;
        const w = Math.max(4, (cue.play_s + (isDrag && drag.mode === "length" ? drag.delta : 0)) * zoom);
        return (
          <div
            key={cue.id}
            role="button"
            tabIndex={0}
            onKeyDown={keySelect(() => onSelect({ kind: "cue", ids: [cue.id] }))}
            aria-label={t("timeline.cueAria", { track: track.label, name: cue.note || fileLabel(cue.path) })}
            onPointerDown={(event) => {
              event.stopPropagation();
              if (pick({ kind: "cue", ids: [cue.id] }, event)) setDrag({ kind: "cue", cue, mode: "move", x0: event.clientX, delta: 0 });
            }}
            className={`absolute overflow-hidden rounded-md border cursor-grab ${selected("cue", cue.id) ? "border-accent bg-surface-2" : "border-ink/15 bg-surface-2 hover:border-ink/30"}`}
            style={{ left, width: w, top: (lane.get(cue.id) ?? 0) * HEIGHTS.cue + 2, height: HEIGHTS.cue - 4 }}
          >
            <div className="absolute inset-0 opacity-70">
              <Waveform
                url={mediaUrl(projectId, cue.sound.path, "?peaks=1")}
                from={cue.in_s ?? 0}
                seconds={cue.play_s}
                zoom={zoom}
                height={HEIGHTS.cue - 6}
                shown={inView(cue.start_s, cue.play_s)}
              />
            </div>
            <span className="absolute left-1 top-0 truncate text-2xs text-ink">{cue.note || fileLabel(cue.path)}</span>
            <span
              onPointerDown={(event) => {
                event.stopPropagation();
                onSelect({ kind: "cue", ids: [cue.id] });
                setDrag({ kind: "cue", cue, mode: "length", x0: event.clientX, delta: 0 });
              }}
              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-accent/40"
              aria-label={t("timeline.trimEnd")}
            />
          </div>
        );
      }),
    });
  }
  if (timeline.subtitles?.lines.length)
    rows.push({
      key: "subtitles",
      label: (
        <span className="flex items-center gap-1">
          <Icon.subtitles size={12} strokeWidth={ICON_STROKE} />
          {t("timeline.subtitles")}
        </span>
      ),
      height: HEIGHTS.subtitles,
      body: (timeline.subtitles?.lines ?? []).map((line) => {
        const isDrag = drag?.kind === "subtitle" && drag.line.index === line.index;
        const start = line.start + (isDrag && drag.mode !== "end" ? drag.delta : 0);
        const end = line.end + (isDrag && drag.mode !== "start" ? drag.delta : 0);
        const flagged = timeline.subtitles?.issues.some((issue) => issue.index === line.index);
        const isSelected = selection?.kind === "subtitle" && selection.index === line.index;
        const grab = (mode: "move" | "start" | "end") => (event: React.PointerEvent) => {
          event.stopPropagation();
          onSelect({ kind: "subtitle", index: line.index });
          setDrag({ kind: "subtitle", line, mode, x0: event.clientX, delta: 0 });
        };
        return (
          <div
            key={line.index}
            role="button"
            tabIndex={0}
            onKeyDown={keySelect(() => onSelect({ kind: "subtitle", index: line.index }))}
            aria-label={t("timeline.subtitleAria", { number: line.index + 1, text: line.text })}
            title={line.text}
            onPointerDown={grab("move")}
            className={`absolute top-0.5 bottom-0.5 overflow-hidden rounded-sm border px-1 text-2xs leading-5 truncate cursor-grab ${isSelected ? "border-accent bg-surface-2 text-ink" : flagged ? "border-warn/60 bg-surface-2 text-ink-dim" : "border-transparent bg-surface-2 text-ink-dim"}`}
            style={{ left: start * zoom, width: Math.max(2, (end - start) * zoom - 1) }}
          >
            {line.text}
            <span
              onPointerDown={grab("start")}
              className="absolute left-0 top-0 bottom-0 w-1 cursor-ew-resize hover:bg-accent/40"
              aria-hidden
            />
            <span
              onPointerDown={grab("end")}
              className="absolute right-0 top-0 bottom-0 w-1 cursor-ew-resize hover:bg-accent/40"
              aria-hidden
            />
          </div>
        );
      }),
    });

  // The tracks fill a tall view: the picture track takes what is left, measured without its own growth.
  const tracksHeight = RULER_H + rows.reduce((sum, row) => sum + row.height + 1, 0) - grow;
  const wantedGrow = mainGrowth(viewHeight, tracksHeight);
  useEffect(() => {
    if (wantedGrow !== grow) setGrow(wantedGrow);
  }, [wantedGrow, grow]);

  const dropIndicator =
    drag?.kind === "reorder" && Math.abs(drag.x - drag.x0) >= 4
      ? (() => {
          const at = timeAt(drag.x);
          const after = timeline.items.filter((item) => item.item_id !== drag.item.item_id && item.start_s + item.duration_s / 2 < at);
          const last = after[after.length - 1];
          return last ? last.start_s + last.duration_s : 0;
        })()
      : null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-block border border-hairline bg-surface-1 select-none">
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto">
        <div className="relative" style={{ width: width + LABEL_W }}>
          {/* Ruler: seek by clicking or dragging. */}
          <div className="sticky top-0 z-20 flex border-b border-hairline bg-surface-1">
            <div className="sticky left-0 z-30 flex-none bg-surface-1" style={{ width: LABEL_W, height: RULER_H }} />
            <div
              className="relative cursor-pointer"
              style={{ width }}
              onPointerDown={(event) => {
                clock.seek(timeAt(event.clientX));
                rulerDrag.current?.();
                const move = (e: PointerEvent) => clock.seek(timeAt(e.clientX));
                const end = () => {
                  window.removeEventListener("pointermove", move);
                  window.removeEventListener("pointerup", end);
                  window.removeEventListener("pointercancel", end);
                  rulerDrag.current = null;
                };
                rulerDrag.current = end;
                window.addEventListener("pointermove", move);
                window.addEventListener("pointerup", end);
                window.addEventListener("pointercancel", end);
              }}
            >
              {scenesRow}
            </div>
          </div>
          {rows.map((row) => (
            <div key={row.key} className="flex border-b border-hairline" style={{ height: row.height }}>
              <div
                className="sticky left-0 z-10 flex flex-none items-center border-r border-hairline bg-surface-1 px-2 text-2xs text-ink-dim"
                style={{ width: LABEL_W }}
              >
                {row.label}
              </div>
              <div
                className="relative"
                style={{ width }}
                {...(row.drop ? rowDrop(row.drop, row.key) : {})}
                onPointerDown={(event) => {
                  if (event.button === 0) {
                    onSelect(null);
                    clock.seek(timeAt(event.clientX));
                  }
                }}
              >
                {row.body}
                {dropAt?.row === row.key && (
                  <div className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-accent" style={{ left: dropAt.x }} />
                )}
              </div>
            </div>
          ))}
          {/* Marks, the reorder drop point, and the playhead over every row. */}
          {marks.in !== null && marks.out !== null && marks.out > marks.in && (
            <div
              className="pointer-events-none absolute bottom-0 bg-accent/10"
              style={{ top: RULER_H, left: LABEL_W + marks.in * zoom, width: (marks.out - marks.in) * zoom }}
            />
          )}
          {dropIndicator !== null && (
            <div
              className="pointer-events-none absolute bottom-0 w-0.5 bg-accent"
              style={{ top: RULER_H, left: LABEL_W + dropIndicator * zoom }}
            />
          )}
          <div ref={playhead} className="pointer-events-none absolute top-0 bottom-0 z-20" style={{ left: LABEL_W }}>
            <div className="absolute -left-[5px] top-0 h-2.5 w-2.5 rotate-45 bg-accent" />
            <div className="absolute left-0 top-0 bottom-0 w-px bg-accent" />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Time marks along the top, spaced to stay readable at any zoom. */
function Ruler({ total, zoom }: { total: number; zoom: number }) {
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120].find((value) => value * zoom >= 70) ?? 300;
  const marks: number[] = [];
  for (let at = 0; at <= total + step; at += step) marks.push(at);
  return (
    <div className="absolute left-0 right-0 bottom-0 h-4">
      {marks.map((at) => (
        <div
          key={at}
          className="absolute bottom-0 h-full border-l border-hairline pl-1 text-2xs font-mono leading-4 text-ink-faint"
          style={{ left: at * zoom }}
        >
          {Math.floor(at / 60)}:{String(Math.floor(at % 60)).padStart(2, "0")}
          {at % 1 ? ".5" : ""}
        </div>
      ))}
    </div>
  );
}
