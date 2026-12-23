"use client";

import React, { useEffect, useRef, useState } from "react";
import { Icon } from "../../ui/icons";
import { callOp } from "../../ui/ops";
import { mediaRequestUrl } from "@/src/media/media-url";
import {
  clock as formatClock,
  fileLabel,
  hasVersions,
  languageLabel,
  parseClock,
  type Bus,
  type Camera,
  type ClipSound,
  type Grade,
  type Selection,
  type Timeline,
  type Voice,
} from "./model";
import { translateCameraName, translateDeliveryName, translateLookName } from "@/components/ui/media-names";
import type { MessageKey } from "@/src/i18n";
import { t, useT } from "@/src/i18n";

/*
  What is selected, and the few settings a person checks by hand; the film
  agent has the rest through the API. A shot's settings sit under Video, Audio and
  Color tabs, as CapCut's do. A field commits on Enter or when it loses focus,
  a slider when it is released, each as one op; an empty field clears the
  setting back to its default where the format allows it. Split and Delete
  live on the timeline's toolbar and keys, not here.
*/

export type RunOp = (name: string, input: Record<string, unknown>) => Promise<boolean>;
export type InspectorTab = "video" | "audio" | "color";

const LABEL = "text-2xs text-ink-faint";
const INPUT =
  "w-full rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink font-mono outline-none focus:border-accent/60";
const BUTTON =
  "inline-flex items-center gap-1 rounded-full border border-hairline px-3 py-1 text-xs text-ink hover:bg-surface-2 disabled:opacity-50 cursor-pointer";
const GRID = "grid grid-cols-2 gap-x-3 gap-y-2";

/** A number field: seconds as m:ss.s or plain, or a plain number. Commits on Enter or blur; empty commits null. */
export function NumberField({
  label,
  value,
  onCommit,
  unit,
  time = false,
  allowEmpty = true,
}: {
  label: string;
  value: number | undefined | null;
  onCommit: (value: number | null) => void;
  unit?: string;
  time?: boolean;
  allowEmpty?: boolean;
}) {
  const shown = value === undefined || value === null ? "" : time ? formatClock(value) : String(Math.round(value * 1000) / 1000);
  const [text, setText] = useState(shown);
  const [error, setError] = useState(false);
  useEffect(() => {
    setText(shown);
    setError(false);
  }, [shown]);
  const commit = () => {
    if (text === shown) return;
    if (!text.trim()) {
      if (allowEmpty) onCommit(null);
      else setText(shown);
      return;
    }
    const parsed = time ? parseClock(text) : Number(text);
    if (parsed === null || !Number.isFinite(parsed)) {
      setError(true);
      return;
    }
    onCommit(parsed);
  };
  return (
    <label className="block space-y-1">
      <span className={LABEL}>
        {label}
        {unit && <span className="ml-1">({unit})</span>}
      </span>
      <input
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setError(false);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
          if (event.key === "Escape") {
            setText(shown);
            (event.target as HTMLInputElement).blur();
          }
        }}
        aria-invalid={error}
        className={`${INPUT} ${error ? "border-fail" : ""}`}
      />
    </label>
  );
}

/*
  A colour well. React's onChange fires on every step of the picker's drag,
  which would send an op per step; this follows the drag locally and sends
  one edit when the picker settles (the native change event).
*/
function ColorInput({
  value,
  onCommit,
  label,
  className,
}: {
  value: string;
  onCommit: (color: string) => void;
  label: string;
  className: string;
}) {
  const [draft, setDraft] = useState(value);
  const input = useRef<HTMLInputElement>(null);
  const commit = useRef(onCommit);
  useEffect(() => {
    commit.current = onCommit;
  }, [onCommit]);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const settle = () => {
      const color = el.value.toUpperCase();
      if (color !== value.toUpperCase()) commit.current(color);
    };
    el.addEventListener("change", settle);
    return () => el.removeEventListener("change", settle);
  }, [value]);
  return (
    <input
      ref={input}
      type="color"
      aria-label={label}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      className={className}
    />
  );
}

function TextField({ label, value, onCommit }: { label: string; value: string | undefined; onCommit: (value: string | null) => void }) {
  const [text, setText] = useState(value ?? "");
  useEffect(() => setText(value ?? ""), [value]);
  return (
    <label className="block space-y-1">
      <span className={LABEL}>{label}</span>
      <input
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          if (text !== (value ?? "")) onCommit(text.trim() ? text : null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        }}
        className={`${INPUT} font-sans`}
      />
    </label>
  );
}

/** A slider with its value, committed when released. */
function Slider({
  label,
  value,
  min,
  max,
  step,
  format,
  title,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  title?: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft !== value) onCommit(Math.round(draft * 1000) / 1000);
  };
  return (
    <label className="grid grid-cols-[72px_minmax(0,1fr)_52px] items-center gap-2" title={title}>
      <span className={LABEL}>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={draft}
        aria-label={label}
        onChange={(event) => setDraft(Number(event.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
        className="w-full accent-[var(--text)]"
      />
      <span className="text-right text-2xs font-mono text-ink-dim">{format(draft)}</span>
    </label>
  );
}

const signed = (digits: number) => (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
const db = (value: number) => `${signed(1)(value)} dB`;
const BUS_KEYS: Record<Bus, MessageKey> = {
  dialogue: "timeline.dialogue",
  narration: "timeline.narration",
  effects: "timeline.effects",
  music: "timeline.music",
};
const TAB_KEYS: Record<InspectorTab, MessageKey> = {
  video: "inspector.tab.video",
  audio: "inspector.tab.audio",
  color: "inspector.tab.color",
};
const count = (n: number, one: MessageKey, other: MessageKey) => t(n === 1 ? one : other, { count: n });

/** Volume over the level the clip is measured to; what it measured is on hover. */
function Volume({ sound, gain, onCommit }: { sound: ClipSound; gain: number | undefined; onCommit: (gain: number | null) => void }) {
  const t = useT();
  const measured =
    sound.measured_lufs === null ? t("inspector.levelUnavailable") : t("inspector.measured", { lufs: sound.measured_lufs.toFixed(1) });
  return (
    <Slider
      label={t("inspector.volume")}
      value={gain ?? 0}
      min={-40}
      max={12}
      step={0.5}
      format={db}
      title={t("inspector.volumeTitle", { bus: t(BUS_KEYS[sound.bus]), measured, level: db(sound.level_db), mixed: db(sound.gain_db) })}
      onCommit={(value) => onCommit(value || null)}
    />
  );
}

/**
 * Isolate voice: the clip plays its clean voice. The first time, the voice is
 * separated (enhance_voice, a queued job) and then chosen; afterwards it is
 * only a switch.
 */
function IsolateVoice({
  sound,
  voice,
  onVoice,
  onEnhance,
}: {
  sound: ClipSound;
  voice: Voice | undefined;
  onVoice: (voice: Voice) => Promise<boolean>;
  onEnhance: (path: string) => Promise<boolean>;
}) {
  const t = useT();
  const [making, setMaking] = useState(false);
  const on = voice === "clean";
  const toggle = async () => {
    if (on) {
      await onVoice("original");
      return;
    }
    if (sound.clean_path) {
      await onVoice("clean");
      return;
    }
    setMaking(true);
    try {
      if (await onEnhance(sound.path)) await onVoice("clean");
    } finally {
      setMaking(false);
    }
  };
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2 text-xs text-ink-dim" title={t("inspector.isolateTitle")}>
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={making}
          onChange={() => void toggle()}
          className="accent-[var(--text)]"
        />
        {t("inspector.isolateVoice")}
        {making && (
          <>
            <Icon.spinner size={11} className="animate-spin" />
            <span className={LABEL}>{t("inspector.separating")}</span>
          </>
        )}
      </label>
      {voice === "effects" && <p className={LABEL}>{t("inspector.effectsOnly")}</p>}
    </div>
  );
}

/** A button that runs a queued job and shows it running until it lands. */
function JobButton({ label, busyLabel, title, run }: { label: string; busyLabel: string; title?: string; run: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      title={title}
      onClick={() => {
        setBusy(true);
        void run().finally(() => setBusy(false));
      }}
      className={BUTTON}
    >
      {busy && <Icon.spinner size={11} className="animate-spin" />}
      {busy ? busyLabel : label}
    </button>
  );
}

/**
 * A grade's sliders. Each change sends the whole grade (set_grade replaces it),
 * so a look or lift/gamma/gain the agent set is kept and named, not shown as controls.
 */
/** The fade a layer clip gets when Fade is on, in and out. */
const CLIP_FADE_S = 0.3;
const CELL_KEYS: MessageKey[][] = [
  ["inspector.cellTopLeft", "inspector.cellTop", "inspector.cellTopRight"],
  ["inspector.cellLeft", "inspector.cellCentre", "inspector.cellRight"],
  ["inspector.cellBottomLeft", "inspector.cellBottom", "inspector.cellBottomRight"],
];
/** Where a clip of this size sits in a cell of the 3×3 grid: centred, or against that edge with a small margin. */
function cellPlace(row: number, col: number, scale: number) {
  const reach = Math.max(0, (1 - scale) / 2 - 0.03);
  return { x: Math.round((0.5 + (col - 1) * reach) * 1000) / 1000, y: Math.round((0.5 + (row - 1) * reach) * 1000) / 1000 };
}
/** The grid cell nearest a clip's place, so exact values the agent set still show where they are. */
function nearestCell(x: number, y: number, scale: number) {
  // Centre wins a tie, as when a full-size clip has nowhere to move.
  const centre = cellPlace(1, 1, scale);
  let best = { row: 1, col: 1, d: (centre.x - x) ** 2 + (centre.y - y) ** 2 };
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 3; col++) {
      const place = cellPlace(row, col, scale);
      const d = (place.x - x) ** 2 + (place.y - y) ** 2;
      if (d < best.d) best = { row, col, d };
    }
  return best;
}

export interface MatchSummary {
  matched: Array<{ item_id: string; grade: Grade | null }>;
  skipped: Array<{ item_id: string; label: string; reason: string }>;
}

/** A grade's sliders on top of the film's, for one clip or several. Any edit makes it the user's own, so Match clips leaves it alone. */
function GradeControl({
  grade,
  onChange,
  title,
}: {
  grade: Grade | null | undefined;
  onChange: (grade: Grade | null) => void;
  title?: string;
}) {
  const t = useT();
  const current: Grade = grade ?? {};
  const set = (patch: Partial<Grade>) => {
    const next: Grade = { ...current, ...patch };
    delete next.match;
    for (const key of Object.keys(next) as Array<keyof Grade>) if (next[key] === 0 || next[key] === null) delete next[key];
    if (!next.look) delete next.look_strength;
    else if (next.look_strength === 1) delete next.look_strength;
    onChange(Object.keys(next).length ? next : null);
  };
  const agent = [
    current.lut && t("inspector.lookNamed", { name: current.lut.split("/").pop() ?? "" }),
    ...(["lift", "gamma", "gain"] as const).filter((key) => current[key]?.some((entry) => entry)),
  ].filter(Boolean);
  const slider = (
    key: "exposure" | "contrast" | "highlights" | "shadows" | "saturation" | "temperature" | "tint",
    label: string,
    min: number,
    max: number,
    step: number,
  ) => (
    <Slider
      label={label}
      value={current[key] ?? 0}
      min={min}
      max={max}
      step={step}
      format={signed(2)}
      onCommit={(value) => set({ [key]: value })}
    />
  );
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        {title ? (
          <p className={LABEL}>
            {title}
            {current.match ? t("inspector.matched") : ""}
          </p>
        ) : (
          <span />
        )}
        {grade && (
          <button type="button" onClick={() => onChange(null)} className="text-2xs text-ink-faint hover:text-ink cursor-pointer">
            {t("inspector.reset")}
          </button>
        )}
      </div>
      {current.look && (
        <Slider
          label={t("inspector.strength")}
          value={current.look_strength ?? 1}
          min={0}
          max={1}
          step={0.05}
          format={(value) => `${Math.round(value * 100)}%`}
          onCommit={(value) => set({ look_strength: value })}
        />
      )}
      {slider("exposure", t("inspector.exposure"), -2, 2, 0.05)}
      {slider("contrast", t("inspector.contrast"), -1, 1, 0.02)}
      {slider("highlights", t("inspector.highlights"), -1, 1, 0.02)}
      {slider("shadows", t("inspector.shadows"), -1, 1, 0.02)}
      {slider("saturation", t("inspector.saturation"), -1, 1, 0.02)}
      {slider("temperature", t("inspector.temperature"), -1, 1, 0.02)}
      {slider("tint", t("inspector.tint"), -1, 1, 0.02)}
      {agent.length > 0 && <p className={LABEL}>{t("inspector.also", { list: agent.join(", ") })}</p>}
    </div>
  );
}

type LookTile = { look: string | null; label: string; path: string };

/** The film's color: Match clips, the looks as tiles of one frame, then the sliders. */
function FilmColor({
  projectId,
  timeline,
  runOp,
  onMatchClips,
}: {
  projectId: string;
  timeline: Timeline;
  runOp: RunOp;
  onMatchClips: () => Promise<MatchSummary | null>;
}) {
  const t = useT();
  const [tiles, setTiles] = useState<LookTile[] | null>(null);
  const [matching, setMatching] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const first = timeline.items.find((item) => item.kind !== "title" && item.path);
  useEffect(() => {
    let live = true;
    if (!first) {
      setTiles(null);
      return;
    }
    callOp<{ tiles: LookTile[] }>(projectId, "preview_looks", { item_id: first.item_id })
      .then((answer) => {
        if (live) setTiles(answer.tiles);
      })
      .catch(() => {
        if (live) setTiles(null);
      });
    return () => {
      live = false;
    };
  }, [projectId, first?.item_id, first?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  const grade = timeline.grade ?? {};
  const choose = (look: string | null) => {
    const next: Grade = { ...grade, look };
    delete next.look_strength;
    if (!look) delete next.look;
    void runOp("set_grade", { grade: Object.keys(next).length ? next : null });
  };
  const match = async () => {
    setMatching(true);
    const answer = await onMatchClips();
    setMatching(false);
    if (!answer) return;
    const own = answer.skipped.filter((entry) => entry.reason === "has its own grade").length;
    setSummary(
      `${t("inspector.matchSummary", { count: answer.matched.length })}${own ? ` · ${t("inspector.matchKept", { count: own })}` : ""}`,
    );
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className={LABEL}>{t("inspector.colorGrading")}</p>
        <button type="button" onClick={() => void match()} disabled={matching || !first} className={BUTTON}>
          {matching && <Icon.spinner size={12} className="animate-spin" />}
          {t("inspector.matchClips")}
        </button>
      </div>
      {summary && <p className="text-2xs text-ink-faint">{summary}</p>}
      <div role="radiogroup" aria-label={t("inspector.look")} className="grid grid-cols-3 gap-1.5">
        {(
          tiles ?? [{ look: null, label: "", path: "" }, ...timeline.looks.map((look) => ({ look: look.id, label: look.label, path: "" }))]
        ).map((tile) => {
          const on = (grade.look ?? null) === tile.look;
          const label = tile.look === null ? t("common.none") : translateLookName(tile.look, tile.label, t);
          return (
            <button
              key={tile.look ?? "none"}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={label}
              onClick={() => choose(tile.look)}
              className={`overflow-hidden rounded-block border text-left cursor-pointer ${on ? "border-accent" : "border-hairline hover:border-ink-faint"}`}
            >
              {tile.path ? (
                <img src={mediaRequestUrl(`/project-media/${projectId}/${tile.path}`)} alt="" className="h-20 w-full object-cover" />
              ) : (
                <span className="block h-20 w-full bg-surface-2" />
              )}
              <span className={`block truncate px-1.5 py-0.5 text-2xs ${on ? "text-ink font-medium" : "text-ink-dim"}`}>{label}</span>
            </button>
          );
        })}
      </div>
      <GradeControl grade={timeline.grade} onChange={(next) => void runOp("set_grade", { grade: next })} />
    </div>
  );
}

type CameraTile = { camera: string | null; label: string; path: string };

/** The film's camera finish: the finishes as tiles of one frame's middle at 1:1, then its strength. */
function FilmCamera({ projectId, timeline, runOp }: { projectId: string; timeline: Timeline; runOp: RunOp }) {
  const t = useT();
  const [tiles, setTiles] = useState<CameraTile[] | null>(null);
  const first = timeline.items.find((item) => item.kind !== "title" && item.path);
  useEffect(() => {
    let live = true;
    if (!first) {
      setTiles(null);
      return;
    }
    callOp<{ tiles: CameraTile[] }>(projectId, "preview_cameras", { item_id: first.item_id })
      .then((answer) => {
        if (live) setTiles(answer.tiles);
      })
      .catch(() => {
        if (live) setTiles(null);
      });
    return () => {
      live = false;
    };
  }, [projectId, first?.item_id, first?.path, first?.lut]); // eslint-disable-line react-hooks/exhaustive-deps
  const chosen = timeline.camera?.preset ?? null;
  const choose = (preset: string | null) => void runOp("set_camera", { camera: preset ? { preset } : null });
  return (
    <div className="space-y-2 border-t border-hairline pt-3">
      <p className={LABEL}>{t("inspector.cameraFinish")}</p>
      <div role="radiogroup" aria-label={t("inspector.cameraFinish")} className="grid grid-cols-3 gap-1.5">
        {(
          tiles ?? [
            { camera: null, label: "", path: "" },
            ...timeline.cameras.map((camera) => ({ camera: camera.id, label: camera.label, path: "" })),
          ]
        ).map((tile) => {
          const on = chosen === tile.camera;
          const label = tile.camera === null ? t("common.none") : translateCameraName(tile.camera, tile.label, t);
          return (
            <button
              key={tile.camera ?? "none"}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={label}
              onClick={() => choose(tile.camera)}
              className={`overflow-hidden rounded-block border text-left cursor-pointer ${on ? "border-accent" : "border-hairline hover:border-ink-faint"}`}
            >
              {tile.path ? (
                <img src={mediaRequestUrl(`/project-media/${projectId}/${tile.path}`)} alt="" className="h-20 w-full object-cover" />
              ) : (
                <span className="block h-20 w-full bg-surface-2" />
              )}
              <span className={`block truncate px-1.5 py-0.5 text-2xs ${on ? "text-ink font-medium" : "text-ink-dim"}`}>{label}</span>
            </button>
          );
        })}
      </div>
      {/* The chosen finish larger, where grain and halation can be seen. */}
      {tiles &&
        (() => {
          const tile = tiles.find((entry) => entry.camera === chosen);
          return tile ? (
            <img
              src={mediaRequestUrl(`/project-media/${projectId}/${tile.path}`)}
              alt=""
              className="w-full rounded-block border border-hairline"
            />
          ) : null;
        })()}
      {chosen && (
        <Slider
          label={t("inspector.strength")}
          value={timeline.camera?.strength ?? 1}
          min={0}
          max={1}
          step={0.05}
          format={(value) => `${Math.round(value * 100)}%`}
          onCommit={(value) => void runOp("set_camera", { camera: { preset: chosen, ...(value === 1 ? {} : { strength: value }) } })}
        />
      )}
      <p className="text-2xs text-ink-faint">{t("inspector.cameraNote")}</p>
    </div>
  );
}

/**
 * A clip's own camera finish, or the film's: "film's" removes its own, None
 * turns the film's off for it, a finish replaces the film's.
 */
function ItemCamera({
  timeline,
  camera,
  onChange,
}: {
  timeline: Timeline;
  camera: Camera | undefined;
  onChange: (camera: Camera | null) => void;
}) {
  const t = useT();
  const film = timeline.camera?.preset ? timeline.cameras.find((entry) => entry.id === timeline.camera!.preset) : null;
  const value = camera === undefined ? "film" : (camera.preset ?? "none");
  return (
    <div className="space-y-1.5 border-t border-hairline pt-3">
      <label className="block space-y-1">
        <span className={LABEL}>{t("inspector.cameraOwn")}</span>
        <select
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            onChange(next === "film" ? null : { preset: next === "none" ? null : next });
          }}
          className="w-full rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink outline-none focus:border-accent/60"
        >
          <option value="film">
            {film ? t("inspector.cameraOfFilm", { name: translateCameraName(film.id, film.label, t) }) : t("inspector.cameraOfFilmNone")}
          </option>
          <option value="none">{t("common.none")}</option>
          {timeline.cameras.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {translateCameraName(entry.id, entry.label, t)}
            </option>
          ))}
        </select>
      </label>
      {camera?.preset && (
        <Slider
          label={t("inspector.strength")}
          value={camera.strength ?? 1}
          min={0}
          max={1}
          step={0.05}
          format={(entry) => `${Math.round(entry * 100)}%`}
          onCommit={(strength) => onChange({ preset: camera.preset, ...(strength === 1 ? {} : { strength }) })}
        />
      )}
    </div>
  );
}

/** The film's loudness: a profile names a value; typing another makes it Custom. */
function VolumeControl({ mix, runOp }: { mix: Timeline["mix"]; runOp: RunOp }) {
  const t = useT();
  return (
    <div className="grid grid-cols-[1fr_6.5rem] items-end gap-2 border-t border-hairline pt-3">
      <label className="block space-y-1">
        <span className={LABEL}>{t("inspector.volume")}</span>
        <select
          value={mix.profile ?? ""}
          onChange={(event) => {
            const profile = mix.profiles.find((entry) => entry.name === event.target.value);
            if (profile) void runOp("set_mix", { lufs: profile.lufs });
          }}
          className="w-full rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink outline-none focus:border-accent/60"
        >
          {mix.profiles.map((profile) => (
            <option key={profile.name} value={profile.name}>
              {translateDeliveryName(profile.name, profile.label, t)}
            </option>
          ))}
          {!mix.profile && <option value="">{t("inspector.custom")}</option>}
        </select>
      </label>
      <NumberField
        label="LUFS"
        value={mix.lufs}
        allowEmpty={false}
        onCommit={(value) => {
          if (value === null) return;
          void runOp("set_mix", { lufs: Math.max(mix.lufs_range.min, Math.min(mix.lufs_range.max, value)) });
        }}
      />
    </div>
  );
}

function Tabs({ tabs, tab, onTab }: { tabs: InspectorTab[]; tab: InspectorTab; onTab: (tab: InspectorTab) => void }) {
  const t = useT();
  return (
    <div role="tablist" className="flex rounded-full bg-surface-2 p-0.5 text-xs">
      {tabs.map((name) => (
        <button
          key={name}
          type="button"
          role="tab"
          aria-selected={tab === name}
          onClick={() => onTab(name)}
          className={`flex-1 rounded-full px-2.5 py-0.5 cursor-pointer ${tab === name ? "bg-surface-1 text-ink font-medium" : "text-ink-dim hover:text-ink"}`}
        >
          {t(TAB_KEYS[name])}
        </button>
      ))}
    </div>
  );
}

export function Inspector({
  projectId,
  timeline,
  selection,
  runOp,
  fps,
  tab,
  onTab,
  onEnhance,
  onRemoveBackground,
  onMatchClips,
}: {
  projectId: string;
  timeline: Timeline;
  selection: Selection;
  runOp: RunOp;
  fps: number;
  /** Match each scene's clips; the answer, or null when it failed. */
  onMatchClips: () => Promise<MatchSummary | null>;
  /** The tab a picture item opens on; it stays as the selection changes. */
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  /** Queue a clean voice for a file and wait for it; false when it failed. */
  onEnhance: (path: string) => Promise<boolean>;
  /** Queue a cutout of a video and wait for it; false when it failed. */
  onRemoveBackground: (path: string) => Promise<boolean>;
}) {
  const t = useT();
  const panel = (title: string, body: React.ReactNode) => (
    <div className="flex h-full min-h-0 flex-col">
      <p className="flex-none truncate border-b border-hairline px-3 py-2 text-xs text-ink" title={title}>
        {title}
      </p>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">{body}</div>
    </div>
  );

  if (selection?.kind === "item") {
    const items = timeline.items.filter((item) => item.item_id && selection.ids.includes(item.item_id));
    if (items.length !== 1) {
      const pictures = items.filter((item) => item.kind !== "title");
      const shots = items.filter((item) => item.kind === "shot" && !item.edit.mute);
      return panel(
        t("inspector.itemsCount", { count: items.length }),
        <>
          {shots.length > 0 && (
            <button
              type="button"
              onClick={() => void runOp("separate_audio", { item_ids: shots.map((item) => item.item_id) })}
              title={t("inspector.separateManyTitle")}
              className={BUTTON}
            >
              {count(shots.length, "inspector.separateShots_one", "inspector.separateShots_other")}
            </button>
          )}
          {pictures.length > 0 && (
            <GradeControl
              title={t("inspector.colorOfPictures", { count: pictures.length })}
              grade={pictures[0].edit.grade}
              onChange={(grade) => void runOp("set_grade", { item_ids: pictures.map((item) => item.item_id), grade })}
            />
          )}
          {pictures.length > 0 && (
            <ItemCamera
              timeline={timeline}
              camera={pictures[0].edit.camera}
              onChange={(camera) => void runOp("set_camera", { item_ids: pictures.map((item) => item.item_id), camera })}
            />
          )}
        </>,
      );
    }
    const item = items[0];
    const id = item.item_id!;
    const span = (
      <p className="text-2xs font-mono text-ink-faint">
        {formatClock(item.start_s, fps)} → {formatClock(item.start_s + item.duration_s, fps)} · {item.duration_s.toFixed(2)} s
      </p>
    );
    const dissolve = item.index > 0 && (
      <NumberField
        label={t("inspector.dissolveIn")}
        unit={t("inspector.unitS")}
        value={item.edit.dissolve_s}
        onCommit={(value) => void runOp("update_item", { item_id: id, dissolve_s: value || null })}
      />
    );

    if (item.kind === "title") {
      return panel(
        t("inspector.titleCard", { title: item.edit.title ?? "" }),
        <>
          {span}
          <TextField
            label={t("inspector.titleField")}
            value={item.edit.title}
            onCommit={(value) => value && void runOp("update_item", { item_id: id, title: value })}
          />
          <TextField
            label={t("inspector.subtitleField")}
            value={item.edit.subtitle}
            onCommit={(value) => void runOp("update_item", { item_id: id, subtitle: value })}
          />
          <div className={GRID}>
            <NumberField
              label={t("inspector.length")}
              unit={t("inspector.unitS")}
              value={item.duration_s}
              allowEmpty={false}
              onCommit={(value) => value && void runOp("trim", { item_id: id, duration_s: value })}
            />
            {dissolve}
          </div>
        </>,
      );
    }

    const tabs: InspectorTab[] = item.kind === "shot" ? ["video", "audio", "color"] : ["video", "color"];
    const shown = tabs.includes(tab) ? tab : tabs[0];
    const sound = item.sound;
    return panel(
      item.label,
      <>
        <Tabs tabs={tabs} tab={shown} onTab={onTab} />
        {shown === "video" && (
          <>
            {span}
            {item.kind === "shot" && (
              <p className="truncate text-2xs text-ink-dim" title={item.path ?? ""}>
                {item.path ? fileLabel(item.path) : ""}
                {item.source_s ? ` · ${t("inspector.takeLength", { seconds: item.source_s.toFixed(2) })}` : ""}
              </p>
            )}
            <div className={GRID}>
              {item.kind === "shot" ? (
                <>
                  <NumberField
                    label={t("inspector.in")}
                    unit={t("inspector.unitInTake")}
                    value={item.edit.in_s ?? 0}
                    onCommit={(value) => void runOp("trim", { item_id: id, in_s: value ?? 0 })}
                  />
                  <NumberField
                    label={t("inspector.out")}
                    unit={t("inspector.unitInTake")}
                    value={item.edit.out_s ?? item.source_s}
                    onCommit={(value) => void runOp("trim", { item_id: id, out_s: value })}
                  />
                  <NumberField
                    label={t("inspector.speed")}
                    unit="×"
                    value={item.edit.speed ?? 1}
                    allowEmpty={false}
                    onCommit={(value) => value && void runOp("update_item", { item_id: id, speed: value })}
                  />
                  <NumberField
                    label={t("inspector.freeze")}
                    unit={t("inspector.unitS")}
                    value={item.edit.freeze_s ?? 0}
                    onCommit={(value) => void runOp("update_item", { item_id: id, freeze_s: value || null })}
                  />
                </>
              ) : (
                <NumberField
                  label={t("inspector.length")}
                  unit={t("inspector.unitS")}
                  value={item.duration_s}
                  allowEmpty={false}
                  onCommit={(value) => value && void runOp("trim", { item_id: id, duration_s: value })}
                />
              )}
              {dissolve}
            </div>
            {item.kind === "shot" &&
              item.path &&
              (item.edit.backdrop ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-ink-dim">{t("inspector.backgroundRemoved")}</span>
                  {"color" in item.edit.backdrop && (
                    <ColorInput
                      label={t("inspector.backdropColour")}
                      value={item.edit.backdrop.color}
                      onCommit={(color) => void runOp("update_item", { item_id: id, backdrop: { color } })}
                      className="h-7 w-10 cursor-pointer rounded-full border border-hairline bg-surface-2"
                    />
                  )}
                  <button type="button" onClick={() => void runOp("update_item", { item_id: id, backdrop: null })} className={BUTTON}>
                    {t("inspector.showTake")}
                  </button>
                </div>
              ) : (
                <JobButton
                  label={t("inspector.removeBackground")}
                  busyLabel={t("inspector.removing")}
                  title={t("inspector.removeBackgroundTitle")}
                  run={async () => {
                    if (item.cutout || (await onRemoveBackground(item.path!))) await runOp("use_cutout", { item_id: id });
                  }}
                />
              ))}
          </>
        )}
        {shown === "audio" &&
          (sound ? (
            <>
              <Volume
                sound={sound}
                gain={item.edit.gain_db}
                onCommit={(gain) => void runOp("update_item", { item_id: id, gain_db: gain })}
              />
              <label className="flex items-center gap-2 text-xs text-ink-dim">
                <input
                  type="checkbox"
                  checked={!!item.edit.mute}
                  onChange={(event) => void runOp("update_item", { item_id: id, mute: event.target.checked || null })}
                  className="accent-[var(--text)]"
                />
                {t("inspector.mute")}
              </label>
              <IsolateVoice
                sound={sound}
                voice={item.edit.voice}
                onEnhance={onEnhance}
                onVoice={(voice) => runOp("update_item", { item_id: id, voice })}
              />
              {!item.edit.mute && (
                <button
                  type="button"
                  onClick={() => void runOp("separate_audio", { item_ids: [id] })}
                  title={t("inspector.separateOneTitle")}
                  className={BUTTON}
                >
                  {t("inspector.separateAudio")}
                </button>
              )}
            </>
          ) : (
            <p className="text-xs text-ink-faint">{t("inspector.noSound")}</p>
          ))}
        {shown === "color" && (
          <>
            <GradeControl
              title={t("inspector.overFilmColor")}
              grade={item.edit.grade}
              onChange={(grade) => void runOp("set_grade", { item_ids: [id], grade })}
            />
            <ItemCamera
              timeline={timeline}
              camera={item.edit.camera}
              onChange={(camera) => void runOp("set_camera", { item_ids: [id], camera })}
            />
          </>
        )}
      </>,
    );
  }

  if (selection?.kind === "mixed" || ((selection?.kind === "cue" || selection?.kind === "clip") && selection.ids.length > 1)) {
    const parts =
      selection.kind === "mixed"
        ? selection
        : { items: [], cues: selection.kind === "cue" ? selection.ids : [], clips: selection.kind === "clip" ? selection.ids : [] };
    const total = parts.items.length + parts.cues.length + parts.clips.length;
    const named = [
      parts.items.length ? count(parts.items.length, "inspector.pictureItems_one", "inspector.pictureItems_other") : null,
      parts.cues.length ? count(parts.cues.length, "inspector.soundClips_one", "inspector.soundClips_other") : null,
      parts.clips.length ? count(parts.clips.length, "inspector.layerClips_one", "inspector.layerClips_other") : null,
    ]
      .filter(Boolean)
      .join(", ");
    return panel(t("inspector.selectedCount", { count: total }), <p className="text-xs text-ink-dim">{named}.</p>);
  }

  if (selection?.kind === "clip") {
    const clip = timeline.layers.flatMap((layer) => layer.clips).find((entry) => entry.id === selection.ids[0]);
    if (!clip) return panel(t("inspector.layerClip"), <p className="text-xs text-ink-faint">{t("inspector.notPlaced")}</p>);
    const track =
      clip.track === "graphics"
        ? t("timeline.layer.graphics")
        : clip.track === "overlay"
          ? t("timeline.layer.overlay")
          : (timeline.layers.find((layer) => layer.id === clip.track)?.name ?? clip.track);
    const update = (fields: Record<string, unknown>) => void runOp("update_layer_clip", { clip_id: clip.id, ...fields });
    const scale = clip.scale ?? 1;
    const cell = nearestCell(clip.x ?? 0.5, clip.y ?? 0.5, scale);
    // A clip that fills the frame has nowhere to move; Size comes first so making it smaller frees the grid.
    const movable = cellPlace(0, 0, scale).x < 0.5;
    const faded = !!(clip.fade_in_s || clip.fade_out_s);
    return panel(
      clip.note || fileLabel(clip.path),
      <>
        <p className="text-2xs font-mono text-ink-faint">
          {track} · {formatClock(clip.start_s, fps)} · {t("inspector.plays", { seconds: clip.play_s.toFixed(2) })}
        </p>
        <Slider
          label={t("inspector.size")}
          value={scale}
          min={0.1}
          max={1}
          step={0.05}
          format={(value) => `${Math.round(value * 100)}%`}
          onCommit={(value) => update({ scale: value, ...cellPlace(cell.row, cell.col, value) })}
        />
        <div className="space-y-1">
          <span className={LABEL}>{t("inspector.position")}</span>
          <div
            role="radiogroup"
            aria-label={t("inspector.position")}
            aria-disabled={!movable}
            className={`grid w-24 grid-cols-3 gap-1 rounded-block border border-hairline bg-surface-2 p-1.5 ${movable ? "" : "opacity-40"}`}
          >
            {[0, 1, 2].flatMap((row) =>
              [0, 1, 2].map((col) => {
                const on = cell.row === row && cell.col === col;
                return (
                  <button
                    key={`${row}-${col}`}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    aria-label={t(CELL_KEYS[row][col])}
                    disabled={!movable}
                    onClick={() => update(cellPlace(row, col, scale))}
                    className="flex h-5 items-center justify-center cursor-pointer disabled:cursor-default"
                  >
                    <span className={`block rounded-full ${on ? "h-2.5 w-2.5 bg-accent" : "h-1.5 w-1.5 bg-ink-faint hover:bg-ink"}`} />
                  </button>
                );
              }),
            )}
          </div>
        </div>
        <Slider
          label={t("inspector.opacity")}
          value={clip.opacity ?? 1}
          min={0}
          max={1}
          step={0.05}
          format={(value) => `${Math.round(value * 100)}%`}
          onCommit={(value) => update({ opacity: value })}
        />
        <label className="flex items-center gap-1.5 text-xs text-ink-dim">
          <input
            type="checkbox"
            checked={faded}
            onChange={(event) =>
              update(event.target.checked ? { fade_in_s: CLIP_FADE_S, fade_out_s: CLIP_FADE_S } : { fade_in_s: null, fade_out_s: null })
            }
            className="accent-[var(--text)]"
          />
          {t("inspector.fadeInOut")}
        </label>
      </>,
    );
  }

  if (selection?.kind === "cue") {
    const cue = timeline.cues.find((entry) => entry.id === selection.ids[0]);
    if (!cue) return panel(t("inspector.cue"), <p className="text-xs text-ink-faint">{t("inspector.notPlaced")}</p>);
    const set = (field: string) => (value: number | null) => void runOp("update_cue", { cue_id: cue.id, [field]: value });
    // Narration and music are clean already; a take's separated sound may carry noise.
    const voiced = cue.kind === "dialogue" || cue.kind === "effects" || (cue.voice && cue.voice !== "original");
    return panel(
      cue.note || fileLabel(cue.path),
      <>
        <p className="text-2xs font-mono text-ink-faint">
          {t(BUS_KEYS[cue.kind as Bus] ?? "inspector.cue")} · {formatClock(cue.start_s, fps)} ·{" "}
          {t("inspector.plays", { seconds: cue.play_s.toFixed(1) })}
        </p>
        <Volume sound={cue.sound} gain={cue.gain_db} onCommit={set("gain_db")} />
        {voiced && (
          <IsolateVoice
            sound={cue.sound}
            voice={cue.voice}
            onEnhance={onEnhance}
            onVoice={(voice) => runOp("update_cue", { cue_id: cue.id, voice })}
          />
        )}
        <div className={GRID}>
          <NumberField
            label={t("inspector.fadeIn")}
            unit={t("inspector.unitS")}
            value={cue.fade_in_s ?? cue.mix.fade_in_s}
            onCommit={set("fade_in_s")}
          />
          <NumberField
            label={t("inspector.fadeOut")}
            unit={t("inspector.unitS")}
            value={cue.fade_out_s ?? cue.mix.fade_out_s}
            onCommit={set("fade_out_s")}
          />
          <NumberField label={t("inspector.start")} time value={cue.start_s} allowEmpty={false} onCommit={set("start_s")} />
          <NumberField label={t("inspector.in")} unit={t("inspector.unitInFile")} value={cue.in_s} onCommit={set("in_s")} />
          <NumberField
            label={t("inspector.length")}
            unit={t("inspector.unitS")}
            value={cue.duration_s ?? cue.play_s}
            onCommit={set("duration_s")}
          />
        </div>
        {hasVersions(timeline) && (
          <label className="block space-y-1">
            <span className={LABEL}>{t("inspector.language")}</span>
            <select
              value={cue.language ?? ""}
              onChange={(event) => void runOp("update_cue", { cue_id: cue.id, language: event.target.value || null })}
              className="w-full rounded-md border border-hairline bg-surface-2 px-2 py-1 text-xs text-ink"
            >
              <option value="">{t("inspector.everyLanguage")}</option>
              {timeline.languages.map((tag) => (
                <option key={tag} value={tag}>
                  {languageLabel(tag)}
                </option>
              ))}
            </select>
          </label>
        )}
        <TextField
          label={t("inspector.note")}
          value={cue.note}
          onCommit={(value) => void runOp("update_cue", { cue_id: cue.id, note: value })}
        />
      </>,
    );
  }

  if (selection?.kind === "subtitle") {
    const line = timeline.subtitles?.lines.find((entry) => entry.index === selection.index);
    if (!line) return panel(t("inspector.subtitle"), <p className="text-xs text-ink-faint">{t("inspector.notOnFilm")}</p>);
    const issues = timeline.subtitles!.issues.filter((issue) => issue.index === line.index);
    const next = timeline.subtitles!.lines.some((entry) => entry.index === line.index + 1);
    return panel(
      t("inspector.subtitleNumber", { number: line.index + 1 }),
      <>
        <label className="block space-y-1">
          <span className={LABEL}>{t("inspector.text")}</span>
          <SubtitleText value={line.text} onCommit={(text) => void runOp("update_subtitle_line", { index: line.index, text })} />
        </label>
        <div className={GRID}>
          <NumberField
            label={t("inspector.start")}
            time
            value={line.start}
            allowEmpty={false}
            onCommit={(value) => value !== null && void runOp("update_subtitle_line", { index: line.index, start_s: value })}
          />
          <NumberField
            label={t("inspector.end")}
            time
            value={line.end}
            allowEmpty={false}
            onCommit={(value) => value !== null && void runOp("update_subtitle_line", { index: line.index, end_s: value })}
          />
        </div>
        {issues.map((issue, index) => (
          <p key={index} className="text-2xs text-warn">
            {issue.message}
          </p>
        ))}
        {next && (
          <button type="button" onClick={() => void runOp("merge_subtitles", { index: line.index })} className={BUTTON}>
            {t("inspector.mergeNext")}
          </button>
        )}
        <SubtitleStyleControl timeline={timeline} runOp={runOp} />
      </>,
    );
  }

  if (selection?.kind === "scene") {
    const blocks = timeline.scenes.filter((scene) => scene.scene_id === selection.id);
    const scene = blocks[0];
    if (!scene) return panel(t("inspector.scene"), null);
    return panel(
      t("inspector.sceneNamed", { number: scene.number, name: scene.name }),
      <>
        <p className="text-2xs font-mono text-ink-faint">
          {scene.skipped
            ? t("inspector.leftOutShots", { count: scene.shots })
            : `${formatClock(scene.start_s)} · ${scene.duration_s.toFixed(1)} s · ${t("inspector.sceneItems", { count: blocks.reduce((sum, block) => sum + block.shots, 0) })}`}
        </p>
        <button
          type="button"
          onClick={() => void runOp("skip_scene", { scene_id: scene.scene_id, skipped: !scene.skipped })}
          className={BUTTON}
        >
          {scene.skipped ? t("inspector.bringBackIntoCut") : t("inspector.leaveOut")}
        </button>
      </>,
    );
  }

  // Nothing selected: the film's color, the scenes left out, and what could not be placed.
  const left = timeline.scenes.filter((scene) => scene.skipped);
  return panel(
    t("inspector.theCut"),
    <>
      {!timeline.has_cut_file && <p className={LABEL}>{t("inspector.defaultCut")}</p>}
      <FilmColor projectId={projectId} timeline={timeline} runOp={runOp} onMatchClips={onMatchClips} />
      <FilmCamera projectId={projectId} timeline={timeline} runOp={runOp} />
      <VolumeControl mix={timeline.mix} runOp={runOp} />
      {left.length > 0 && (
        <div className="space-y-1">
          <p className={LABEL}>{t("inspector.leftOut")}</p>
          {left.map((scene) => (
            <button
              key={scene.scene_id}
              type="button"
              onClick={() => void runOp("skip_scene", { scene_id: scene.scene_id, skipped: false })}
              className="block w-full truncate rounded-full px-2 py-0.5 text-left text-xs text-ink-dim line-through hover:bg-surface-2 cursor-pointer"
              title={t("inspector.bringBack")}
            >
              {scene.number} · {scene.name}
            </button>
          ))}
        </div>
      )}
      {(timeline.issues.length > 0 || timeline.missing_shots.length > 0) && (
        <div className="space-y-1 text-2xs text-warn">
          {timeline.missing_shots.length > 0 && (
            <p>{t("inspector.missingShots", { shots: timeline.missing_shots.map((shot) => shot.label).join(", ") })}</p>
          )}
          {timeline.issues.map((issue, index) => (
            <p key={index}>
              {issue.item_id || (issue.cue_id && /voice/.test(issue.message)) ? "" : t("inspector.notPlacedPrefix")}
              {issue.message}
            </p>
          ))}
        </div>
      )}
    </>,
  );
}

/** A subtitle's words; Enter commits, Shift+Enter breaks the line on screen. */
function SubtitleText({ value, onCommit }: { value: string; onCommit: (text: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <textarea
      value={text}
      rows={2}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => {
        if (text.trim() && text !== value) onCommit(text);
        else setText(value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          (event.target as HTMLTextAreaElement).blur();
        }
        if (event.key === "Escape") {
          setText(value);
          (event.target as HTMLTextAreaElement).blur();
        }
      }}
      className="w-full resize-y rounded-block border border-hairline bg-surface-2 px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent/60"
    />
  );
}

/** How every subtitle looks and ships: size, colour, place, outline, the longest line allowed, burned in or as a stream. */
function SubtitleStyleControl({ timeline, runOp }: { timeline: Timeline; runOp: RunOp }) {
  const t = useT();
  const subtitles = timeline.subtitles!;
  const style = subtitles.style;
  const set = (patch: Record<string, unknown>) => void runOp("set_subtitles", { style: { ...stylePatch(style), ...patch } });
  return (
    <div className="space-y-1.5 border-t border-hairline pt-3">
      <p className={LABEL}>{t("inspector.styleOfEveryLine")}</p>
      <div className={GRID}>
        <NumberField
          label={t("inspector.size")}
          value={style.size}
          allowEmpty={false}
          onCommit={(value) => value && set({ size: value })}
        />
        <NumberField
          label={t("inspector.outline")}
          value={style.outline}
          allowEmpty={false}
          onCommit={(value) => value !== null && set({ outline: value })}
        />
        <NumberField
          label={t("inspector.margin")}
          unit={t("inspector.unitFromEdge")}
          value={style.margin_v}
          allowEmpty={false}
          onCommit={(value) => value !== null && set({ margin_v: Math.round(value) })}
        />
        <NumberField
          label={t("inspector.longestLine")}
          unit={t("inspector.unitCharacters")}
          value={style.max_chars}
          onCommit={(value) => set({ max_chars: value === null ? undefined : Math.round(value) })}
        />
        <label className="block space-y-1">
          <span className={LABEL}>{t("inspector.colour")}</span>
          <ColorInput
            value={style.color}
            onCommit={(color) => set({ color })}
            label={t("inspector.subtitleColour")}
            className="h-7 w-full cursor-pointer rounded-full border border-hairline bg-surface-2"
          />
        </label>
        <label className="block space-y-1">
          <span className={LABEL}>{t("inspector.place")}</span>
          <select
            value={style.position}
            onChange={(event) => set({ position: event.target.value })}
            className="w-full rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink outline-none focus:border-accent/60"
          >
            <option value="bottom">{t("inspector.bottom")}</option>
            <option value="top">{t("inspector.top")}</option>
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-3 text-xs text-ink-dim">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={subtitles.burn}
            onChange={(event) => void runOp("set_subtitles", { burn: event.target.checked })}
            className="accent-[var(--text)]"
          />
          {t("inspector.burn")}
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={subtitles.soft}
            onChange={(event) => void runOp("set_subtitles", { soft: event.target.checked })}
            className="accent-[var(--text)]"
          />
          {t("inspector.stream")}
        </label>
      </div>
    </div>
  );
}

/** A style as set_subtitles takes it: only what differs from nothing, so defaults stay defaults. */
function stylePatch(style: object) {
  return Object.fromEntries(Object.entries(style).filter(([, value]) => value !== undefined && value !== null));
}
