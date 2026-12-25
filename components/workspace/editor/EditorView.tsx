"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { mediaRequestUrl } from "@/src/media/media-url";
import { callOp, waitForJob } from "../../ui/ops";
import { FilterTabs } from "../../ui/FilterTabs";
import { FilmVideo } from "../../ui/FilmVideo";
import { dropDrawings, holdDrawings } from "../../ui/peaks";
import { PlayClock } from "./clock";
import { Player } from "./Player";
import { TimelinePanel, type DraggedMedia, type Row, type TimelineEdit } from "./TimelinePanel";
import { Inspector, type InspectorTab, type MatchSummary } from "./Inspector";
import { MediaBin } from "./MediaBin";
import { CaptionsBin } from "./CaptionsBin";
import { DraftsView } from "./DraftsView";
import { ExportDialog, type ExportChoice } from "./ExportDialog";
import {
  clock as formatClock,
  parseClock,
  fromParts,
  hasVersions,
  languageLabel,
  selectedParts,
  toggleSelection,
  type CueKind,
  type CutState,
  type Selection,
} from "./model";
import { useT } from "@/src/i18n";

/*
  The Assembly view is the editor: the project's media on the left, the cut
  playing live in the middle, the selection's settings on the right, and the
  cut as tracks below. It reads cut.json through `get_cut` and changes it only
  through the cut's ops, each sent with the `base` it read: when the film
  agent changed the cut meanwhile, the edit is refused, the cut read again,
  and the user told. Every edit can be undone. Export is one button whose
  dialog chooses the film, the upscaled film or the stems zip.

  Keys: Space play/pause; ← → a frame (with Shift a second); Home End; S or
  Ctrl+B split at the playhead; Delete removes the selection and closes the
  gap; I and O mark, Shift+Delete removes the marked stretch; Ctrl+Z undo,
  Ctrl+Shift+Z or Ctrl+Y redo; N snapping; + and - zoom; J back a second,
  K pause, L play; Shift+L loops the marked stretch.
*/

/** The share of the editor's height the player row takes; the timeline has the rest. Remembered per browser. */
const SPLIT_KEY = "valryn.editor.split";
const SPLIT_MIN = 0.25;
const SPLIT_MAX = 0.7;
export function clampSplit(value: number) {
  return Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, value));
}
function readSplit() {
  try {
    const stored = Number(window.localStorage.getItem(SPLIT_KEY));
    return stored ? clampSplit(stored) : 0.46;
  } catch {
    return 0.46;
  }
}

/** Where a marked stretch sends the playhead once it passes the out mark: back to the in mark. */
export function loopedTime(time: number, marks: { in: number | null; out: number | null }) {
  if (marks.in === null || marks.out === null || marks.out <= marks.in) return null;
  return time >= marks.out || time < marks.in - 1e-3 ? marks.in : null;
}

/** The ops that read or change one version's subtitles: sent with the language being viewed. */
const VERSION_OPS = new Set([
  "set_subtitles",
  "export_srt",
  "update_subtitle_line",
  "split_subtitle",
  "merge_subtitles",
  "add_subtitle_line",
  "remove_subtitle_line",
]);

/** Seconds a still lasts when it is put into the cut. */
const STILL_SECONDS = 3;

export function EditorView({
  projectId,
  aspectRatio = "16:9",
  refreshTrigger,
}: {
  projectId: string;
  aspectRatio?: string;
  refreshTrigger?: number;
}) {
  const t = useT();
  const [data, setData] = useState<CutState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  // Below the lg breakpoint the bin and inspector do not fit beside the player; each opens as a drawer over it.
  const [drawer, setDrawer] = useState<"bin" | "inspector" | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const [snapping, setSnapping] = useState(true);
  const [marks, setMarks] = useState<{ in: number | null; out: number | null }>({ in: null, out: null });
  const [busy, setBusy] = useState(false);
  const [rendering, setRendering] = useState<ExportChoice | null>(null);
  const [exporting, setExporting] = useState(false);
  /** The films in exports/ in place of the editor: what Assembly opens on, since a film is mostly watched and noted here. */
  const [drafts, setDrafts] = useState(true);
  /** Until the films are first listed or the user picks a view: with no whole film to watch, the cut opens instead. */
  const undecided = useRef(true);
  const filmsListed = useCallback((hasFilm: boolean) => {
    if (undecided.current && !hasFilm) setDrafts(false);
    undecided.current = false;
  }, []);
  // The timeline's drawings wait while the drafts cover it, and are forgotten when Assembly is left.
  useEffect(() => holdDrawings(drafts), [drafts]);
  useEffect(() => dropDrawings, []);
  /** The editor is built the first time it is shown, so opening the drafts at once loads nothing of the cut's. */
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (data && !drafts) setShown(true);
  }, [data, drafts]);
  const [tab, setTab] = useState<InspectorTab>("video");
  const [view, setView] = useState<"edit" | "render">("edit");
  const [compare, setCompare] = useState(false);
  /** The version being viewed and edited; null is the film's main language. */
  const [language, setLanguage] = useState<string | null>(null);
  const [loopMarks, setLoopMarks] = useState(false);
  const [playerShare, setPlayerShare] = useState(0.46);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setPlayerShare(readSplit());
  }, []);
  const clock = useMemo(() => new PlayClock(), []);
  const timelineArea = useRef<HTMLDivElement>(null);
  /** The cut as last read, so an edit chained after a job is sent with the base read after it. */
  const latest = useRef<CutState | null>(null);

  const asked = useRef(0);
  const load = useCallback(async () => {
    const request = ++asked.current;
    try {
      const next = await callOp<CutState>(projectId, "get_cut", language ? { language } : {});
      // An earlier read landing late never replaces the version now being viewed.
      if (request !== asked.current) return;
      latest.current = next;
      setData(next);
      setError(null);
      clock.total = next.timeline.total_s;
      if (clock.time > clock.total) clock.seek(clock.total);
    } catch (err: any) {
      // The version viewed was taken off the film: back to the main one.
      if (language && err?.status === 400) setLanguage(null);
      else setError(err?.message || t("editor.readFailed"));
    }
  }, [projectId, clock, language, t]);
  useEffect(() => {
    void load();
  }, [load, refreshTrigger]);
  useEffect(() => () => clock.dispose(), [clock]);

  // Fit the whole film into the timeline the first time it is shown.
  useEffect(() => {
    if (zoom !== null || !data || !timelineArea.current) return;
    const available = timelineArea.current.clientWidth - 140;
    setZoom(Math.max(2, Math.min(200, available / Math.max(1, data.timeline.total_s))));
  }, [data, zoom, shown]);

  // A selection whose item the agent removed is dropped.
  useEffect(() => {
    if (!data || !selection) return;
    const t = data.timeline;
    if (selection.kind === "subtitle" || selection.kind === "scene") {
      const exists =
        selection.kind === "subtitle"
          ? !!t.subtitles?.lines.some((line) => line.index === selection.index)
          : t.scenes.some((scene) => scene.scene_id === selection.id);
      if (!exists) setSelection(null);
      return;
    }
    // What is still on the cut stays selected.
    const parts = selectedParts(selection);
    const kept = {
      items: parts.items.filter((id) => t.items.some((item) => item.item_id === id)),
      cues: parts.cues.filter((id) => t.cues.some((cue) => cue.id === id)),
      clips: parts.clips.filter((id) => t.layers.some((layer) => layer.clips.some((clip) => clip.id === id))),
    };
    if (kept.items.length + kept.cues.length + kept.clips.length !== parts.items.length + parts.cues.length + parts.clips.length)
      setSelection(fromParts(kept));
  }, [data, selection]);

  /** One edit: sent with the base it read, then the cut read again. A refused edit says why. */
  /** An edit op against the cut as read, then the cut read again; its answer, or null when it failed. */
  const editOp = useCallback(
    async <T,>(name: string, input: Record<string, unknown>): Promise<T | null> => {
      const read = latest.current;
      if (!read) return null;
      setBusy(true);
      setNotice(null);
      try {
        const result = await callOp<T>(projectId, name, {
          ...input,
          ...(read.timeline.language && VERSION_OPS.has(name) ? { language: read.timeline.language } : {}),
          base: read.base,
        });
        await load();
        return result;
      } catch (err: any) {
        const message = String(err?.message || t("editor.editFailed"));
        if (/changed since it was read/.test(message)) {
          await load();
          setNotice(t("editor.cutChanged"));
        } else setError(message);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [projectId, load, t],
  );
  const runOp = useCallback(async (name: string, input: Record<string, unknown>) => !!(await editOp(name, input)), [editOp]);

  const timeline = data?.timeline;
  const fps = timeline?.fps ?? 24;

  /** Put a file into the cut: picture to the main track or a layer, sound as a cue. */
  const place = useCallback(
    async (media: DraggedMedia, row: Row, at: number) => {
      if (!timeline) return;
      const cueKind = (media.audio_kind === "music" ? "music" : "narration") as CueKind;
      if (media.kind === "audio") {
        const kind = row.kind === "cue" ? row.cue_kind : cueKind;
        // Speech belongs to the version being viewed; music and effects play in every one.
        const spoken = hasVersions(timeline) && (kind === "narration" || kind === "dialogue");
        await runOp("add_cue", {
          kind,
          path: media.path,
          start_s: Math.min(at, Math.max(0, timeline.total_s - 0.1)),
          ...(spoken ? { language: timeline.language } : {}),
        });
        return;
      }
      if (row.kind === "cue") {
        setNotice(t("editor.soundTakesAudio"));
        return;
      }
      if (row.kind === "main") {
        const item = media.kind === "video" ? { take: media.path } : { image: media.path, duration_s: STILL_SECONDS };
        await runOp("insert_items", at >= timeline.total_s - 1e-3 ? { items: [item] } : { items: [item], at_s: at });
        return;
      }
      const clip = { path: media.path, start_s: at, ...(media.kind === "image" ? { duration_s: STILL_SECONDS } : {}) };
      await runOp("add_layer_clip", { ...clip, ...(row.track ? { track: row.track } : {}) });
    },
    [timeline, runOp, t],
  );

  /**
   * A catalog block as an overlay: copied into its own composition in
   * cut/motion/, rendered on this machine (free), and laid on a new layer at
   * the playhead. Its HTML stays in the project to edit and render again.
   */
  const addMotion = useCallback(
    async (item: { name: string }, values: Record<string, string>, photo?: string) => {
      const at = clock.time;
      let composition = "";
      for (let attempt = 1; attempt < 50 && !composition; attempt++) {
        const candidate = `cut/motion/${item.name}${attempt > 1 ? `-${attempt}` : ""}`;
        try {
          await callOp(projectId, "add_motion_item", { composition: candidate, item: item.name, photo });
          composition = candidate;
        } catch (err: any) {
          if (!/already exists/.test(String(err?.message))) throw err;
        }
      }
      if (!composition) throw new Error(t("editor.noCompositionName"));
      const rendered = await callOp<{ status: string; job_id: string | null; paths?: string[] }>(projectId, "render_motion", {
        composition,
        target: "overlay",
        variables: values,
      });
      const job = rendered.job_id ? await waitForJob(projectId, rendered.job_id) : null;
      const path = job?.output_path ?? (rendered.paths?.[0] ? `${rendered.paths[0]}.webm` : null);
      if (!path) throw new Error(t("editor.noOverlay"));
      await load();
      await place({ path, kind: "video", duration_s: null }, { kind: "layer", track: "graphics" }, at);
    },
    [projectId, clock, load, place, t],
  );

  const onEdit = useCallback(
    (edit: TimelineEdit) => {
      if (edit.op === "drop") {
        void place(edit.media, edit.row, edit.at_s);
        return;
      }
      const { op, ...input } = edit;
      void runOp(op, input);
    },
    [place, runOp],
  );

  /*
    S splits what is selected at the playhead: a subtitle line, sound clips,
    layer clips, or (with nothing else selected) the picture. A mixed
    selection splits its sound and layer clips, then its picture.
  */
  const split = useCallback(async () => {
    if (selection?.kind === "subtitle") {
      void runOp("split_subtitle", { index: selection.index, at_s: clock.time });
      return;
    }
    const cue_ids = selection?.kind === "cue" ? selection.ids : selection?.kind === "mixed" ? selection.cues : [];
    const clip_ids = selection?.kind === "clip" ? selection.ids : selection?.kind === "mixed" ? selection.clips : [];
    if (cue_ids.length || clip_ids.length) {
      const ok = await runOp("split", { at_s: clock.time, cue_ids, clip_ids });
      if (!ok || !(selection?.kind === "mixed" && selection.items.length)) return;
    }
    void runOp("split", { at_s: clock.time });
  }, [runOp, clock, selection]);

  /**
   * Queue a job for a file (a cutout, a clean voice), wait for it, and read the
   * cut again; true when it landed. A cutout's FAL charge, unknown before it runs, was the click's consent.
   */
  const runJob = useCallback(
    async (op: "remove_background" | "enhance_voice", path: string, failure: string) => {
      let ok = true;
      try {
        const queued = await callOp<{ status: string; job_id: string | null }>(projectId, op, {
          media: path,
          ...(op === "remove_background" ? { allow_unknown_cost: true } : {}),
        });
        if (queued.job_id) await waitForJob(projectId, queued.job_id);
      } catch (err: any) {
        setError(err?.message || failure);
        ok = false;
      }
      await load();
      return ok;
    },
    [projectId, load],
  );

  const removeSelection = useCallback(() => {
    if (!selection || selection.kind === "scene") return;
    if (selection.kind === "subtitle") {
      void runOp("remove_subtitle_line", { index: selection.index });
      setSelection(null);
      return;
    }
    // Everything selected goes in one step, so one undo brings it all back.
    const parts = selectedParts(selection);
    void runOp("ripple_delete", {
      ...(parts.items.length ? { item_ids: parts.items } : {}),
      ...(parts.cues.length ? { cue_ids: parts.cues } : {}),
      ...(parts.clips.length ? { clip_ids: parts.clips } : {}),
    });
  }, [selection, runOp]);

  const zoomAround = useCallback((next: number) => setZoom(Math.max(2, Math.min(400, next))), []);

  // Loop the marked stretch while it plays: past the out mark, back to the in mark.
  useEffect(() => {
    if (!loopMarks) return;
    return clock.subscribe((time, playing) => {
      if (!playing) return;
      const back = loopedTime(time, marks);
      if (back !== null) clock.seek(back);
    });
  }, [loopMarks, marks, clock]);
  useEffect(() => {
    if (marks.in === null || marks.out === null) setLoopMarks(false);
  }, [marks]);

  /** Drag the bar between the player and the timeline to share the height between them. */
  const startSplitDrag = (event: React.PointerEvent) => {
    const box = body.current?.getBoundingClientRect();
    if (!box) return;
    event.preventDefault();
    let last = playerShare;
    const move = (e: PointerEvent) => {
      last = clampSplit((e.clientY - box.top) / box.height);
      setPlayerShare(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      try {
        window.localStorage.setItem(SPLIT_KEY, String(last));
      } catch {}
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // Keyboard, while the editor is open and no field has focus.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // A field takes its own keys, and an open dialog keeps the timeline behind it from being edited.
      if (
        target.closest?.("input, textarea, select, [contenteditable=true]") ||
        document.querySelector("[role=dialog]") ||
        !timeline ||
        drafts
      )
        return;
      const mod = event.ctrlKey || event.metaKey;
      const step = event.shiftKey ? 1 : 1 / fps;
      if (event.key === " ") {
        event.preventDefault();
        clock.toggle();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        clock.pause();
        clock.seek(clock.time + step);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        clock.pause();
        clock.seek(clock.time - step);
      } else if (event.key === "Home") clock.seek(0);
      else if (event.key === "End") clock.seek(timeline.total_s);
      else if (mod && event.key.toLowerCase() === "z") {
        event.preventDefault();
        void runOp(event.shiftKey ? "redo" : "undo", {});
      } else if (mod && event.key.toLowerCase() === "y") {
        event.preventDefault();
        void runOp("redo", {});
      } else if ((mod && event.key.toLowerCase() === "b") || (!mod && event.key.toLowerCase() === "s")) {
        event.preventDefault();
        void split();
      } else if ((event.key === "Delete" || event.key === "Backspace") && event.shiftKey) {
        if (marks.in !== null && marks.out !== null && marks.out > marks.in) {
          event.preventDefault();
          void runOp("ripple_delete", { from_s: marks.in, to_s: marks.out }).then((ok) => ok && setMarks({ in: null, out: null }));
        }
      } else if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        removeSelection();
      } else if (!mod && event.key.toLowerCase() === "i") setMarks((current) => ({ ...current, in: clock.time }));
      else if (!mod && event.key.toLowerCase() === "o") setMarks((current) => ({ ...current, out: clock.time }));
      else if (!mod && event.key.toLowerCase() === "n") setSnapping((current) => !current);
      else if (!mod && event.key.toLowerCase() === "j") {
        event.preventDefault();
        clock.seek(clock.time - 1);
      } else if (!mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        clock.pause();
      } else if (!mod && event.shiftKey && event.key.toLowerCase() === "l") {
        // Turning the loop on starts it from the in mark; turning it off leaves the playhead where it is.
        if (marks.in !== null && marks.out !== null && marks.out > marks.in) {
          setLoopMarks(!loopMarks);
          if (!loopMarks) {
            clock.seek(marks.in);
            clock.play();
          }
        }
      } else if (!mod && event.key.toLowerCase() === "l") {
        event.preventDefault();
        clock.play();
      } else if (event.key === "+" || event.key === "=") zoomAround((zoom ?? 20) * 1.25);
      else if (event.key === "-") zoomAround((zoom ?? 20) / 1.25);
      else if (event.key === "Escape") setSelection(null);
      else if (mod && event.key.toLowerCase() === "a") {
        event.preventDefault();
        setSelection(
          fromParts({
            items: timeline.items.flatMap((item) => (item.item_id ? [item.item_id] : [])),
            cues: timeline.cues.map((cue) => cue.id),
            clips: timeline.layers.flatMap((layer) => layer.clips.map((clip) => clip.id)),
          }),
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [timeline, fps, clock, runOp, split, removeSelection, marks, loopMarks, zoom, zoomAround, drafts]);

  /** The film or the stems zip (the agent's assemble job), at preview or a final target (1080p/1440p/2160p). */
  const exportCut = async (choice: ExportChoice) => {
    const zip = choice.format === "zip";
    setRendering(choice);
    setError(null);
    const version = { language: choice.language, versions: choice.versions };
    try {
      const { job_id } =
        choice.size === "share"
          ? await callOp<{ job_id: string }>(projectId, "assemble", {
              cut: true,
              target: "preview",
              zip: false,
              delivery: choice.share,
              ...version,
            })
          : choice.size !== "preview"
            ? await callOp<{ job_id: string }>(projectId, "assemble", {
                cut: true,
                target: choice.size,
                zip,
                upscaler: choice.upscaler,
                detail: choice.detail,
                ...version,
              })
            : await callOp<{ job_id: string }>(projectId, "assemble", { cut: true, target: "preview", zip, ...version });
      const job = await waitForJob(projectId, job_id);
      if (zip && job.output_path) {
        const link = document.createElement("a");
        link.href = mediaRequestUrl(`/project-media/${projectId}/${job.output_path}`);
        link.download = job.output_path.split("/").pop() || "export.zip";
        link.click();
      }
      await load();
      if (!zip) setView("render");
    } catch (err: any) {
      setError(err?.message || t("editor.exportFailed"));
    } finally {
      setRendering(null);
    }
  };

  const uploadSubtitles = async (file: File) => {
    const form = new FormData();
    form.append("file", file);
    if (timeline?.language) form.append("language", timeline.language);
    const res = await fetch(`/api/projects/${projectId}/cut/subtitles`, { method: "POST", body: form });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) setError(body.error || t("editor.uploadSubtitlesFailed"));
    await load();
  };

  // A cut that returns to a scene has a block for each visit; the header counts scenes.
  const total = new Set(timeline?.scenes.map((scene) => scene.scene_id)).size;
  const kept = new Set(timeline?.scenes.filter((scene) => !scene.skipped).map((scene) => scene.scene_id)).size;
  const tool =
    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-ink-dim hover:bg-surface-2 hover:text-ink disabled:opacity-30 cursor-pointer";
  const marked = marks.in !== null && marks.out !== null && marks.out > marks.in;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <header className="flex flex-none flex-wrap items-center gap-2">
        <h1 className="text-lg text-ink">{t("editor.title")}</h1>
        {/* Minutes and seconds, as the ruler counts; the frame count is in the title. */}
        {timeline && (
          <span className="text-xs font-mono text-ink-faint" title={t("editor.lengthTitle", { time: formatClock(timeline.total_s, fps) })}>
            {formatLength(timeline.total_s)} · {t("editor.scenesKept", { kept, total })}
          </span>
        )}
        <div className="flex-1" />
        <FilterTabs
          label={t("editor.view")}
          tabs={[
            { value: "review", label: t("drafts.button") },
            { value: "cut", label: t("drafts.backToCut") },
          ]}
          value={drafts ? "review" : "cut"}
          onChange={(next) => {
            clock.pause();
            undecided.current = false;
            setDrafts(next === "review");
          }}
        />
        <button
          type="button"
          onClick={() => setExporting(true)}
          disabled={!!rendering || !timeline}
          className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-bg hover:bg-accent-hover disabled:opacity-40 cursor-pointer"
        >
          {rendering ? <Icon.spinner size={13} className="animate-spin" /> : <Icon.download size={13} strokeWidth={ICON_STROKE} />}
          {!rendering
            ? t("export.title")
            : rendering.size === "share"
              ? t("editor.rendering")
              : rendering.size !== "preview"
                ? t("editor.upscaling")
                : rendering.format === "zip"
                  ? t("editor.exporting")
                  : t("editor.rendering")}
        </button>
      </header>
      {exporting && timeline && (
        <ExportDialog
          projectId={projectId}
          languages={timeline.languages}
          viewed={timeline.language}
          onExport={(choice) => void exportCut(choice)}
          onClose={() => setExporting(false)}
        />
      )}

      {error && (
        <p role="alert" className="flex-none rounded-block border border-fail/20 bg-fail-soft p-2.5 text-2xs text-fail">
          {error}
          <button type="button" onClick={() => setError(null)} className="ml-2 underline cursor-pointer">
            {t("editor.dismiss")}
          </button>
        </p>
      )}
      {notice && (
        <p role="status" className="flex-none rounded-block border border-warn/20 bg-warn-soft p-2.5 text-2xs text-warn">
          {notice}
        </p>
      )}

      {/* Opened without waiting for the cut, which a long film takes a while to read. */}
      {drafts && <DraftsView projectId={projectId} refreshTrigger={refreshTrigger} onListed={filmsListed} onDeleted={load} />}
      {!timeline && !drafts && !error && <p className="text-xs text-ink-faint">{t("editor.reading")}</p>}
      {/* Kept mounted and hidden under the drafts, so its zoom, selection and playhead are as they were. */}
      {data && timeline && shown && (
        <div ref={body} className={drafts ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
          <div
            className="relative grid min-h-0 grid-cols-1 gap-3 lg:grid-cols-[240px_minmax(0,1fr)_280px]"
            style={{ flex: `0 0 ${Math.round(playerShare * 100)}%` }}
          >
            <div
              className={`${drawer === "bin" ? "absolute inset-y-0 left-0 z-20 w-60 shadow-lg" : "hidden"} min-h-0 overflow-hidden rounded-block border border-hairline bg-surface-1 lg:static lg:z-auto lg:block lg:w-auto lg:shadow-none`}
            >
              <MediaBin
                projectId={projectId}
                onMotion={addMotion}
                onAdd={(media) =>
                  void place(
                    media,
                    media.kind === "audio"
                      ? { kind: "cue", cue_kind: media.audio_kind === "music" ? "music" : "narration" }
                      : { kind: "main" },
                    clock.time,
                  )
                }
                captions={
                  <CaptionsBin
                    timeline={timeline}
                    runOp={runOp}
                    playhead={() => clock.time}
                    listFiles={async () => (await callOp<{ files: string[] }>(projectId, "list_subtitle_files")).files}
                    upload={uploadSubtitles}
                  />
                }
              />
            </div>
            <div className="flex min-h-[220px] min-w-0 flex-col gap-1.5">
              <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1">
                <button
                  type="button"
                  aria-pressed={drawer === "bin"}
                  onClick={() => setDrawer((open) => (open === "bin" ? null : "bin"))}
                  className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs cursor-pointer lg:hidden ${drawer === "bin" ? "bg-surface-2 text-ink" : "text-ink-dim hover:text-ink"}`}
                >
                  {t("editor.binDrawer")}
                </button>
                <div className="flex flex-none rounded-full bg-surface-1 p-0.5 text-xs">
                  {(["edit", "render"] as const).map((name) => (
                    <button
                      key={name}
                      type="button"
                      aria-pressed={view === name}
                      onClick={() => {
                        clock.pause();
                        setView(name);
                      }}
                      className={`whitespace-nowrap rounded-full px-2.5 py-0.5 cursor-pointer ${view === name ? "bg-surface-2 text-ink font-medium" : "text-ink-dim hover:text-ink"}`}
                    >
                      {name === "edit" ? t("editor.preview") : t("editor.lastRender")}
                    </button>
                  ))}
                </div>
                {view === "edit" && hasVersions(timeline) && (
                  <select
                    aria-label={t("editor.version")}
                    title={t("editor.version")}
                    value={timeline.language ?? ""}
                    onChange={(event) => {
                      setLanguage(event.target.value === timeline.languages[0] ? null : event.target.value);
                      setSelection((current) => (current?.kind === "subtitle" ? null : current));
                    }}
                    className="rounded-md border border-hairline bg-surface-2 px-2 py-0.5 text-xs text-ink"
                  >
                    {timeline.languages.map((tag) => (
                      <option key={tag} value={tag}>
                        {languageLabel(tag)}
                      </option>
                    ))}
                  </select>
                )}
                <div className="flex-1" />
                {view === "edit" && timeline.items.some((item) => item.lut) && (
                  <button
                    type="button"
                    aria-pressed={compare}
                    onClick={() => setCompare((current) => !current)}
                    title={t("editor.compareTitle")}
                    className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs cursor-pointer ${compare ? "bg-surface-2 text-ink" : "text-ink-faint hover:text-ink"}`}
                  >
                    {t("editor.compare")}
                  </button>
                )}
                {view === "edit" && <Transport clock={clock} fps={fps} />}
                <button
                  type="button"
                  aria-pressed={drawer === "inspector"}
                  onClick={() => setDrawer((open) => (open === "inspector" ? null : "inspector"))}
                  className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs cursor-pointer lg:hidden ${drawer === "inspector" ? "bg-surface-2 text-ink" : "text-ink-dim hover:text-ink"}`}
                >
                  {t("editor.inspectorDrawer")}
                </button>
              </div>
              <div className="min-h-0 flex-1">
                {view === "edit" ? (
                  <Player
                    projectId={projectId}
                    timeline={timeline}
                    clock={clock}
                    aspectRatio={aspectRatio}
                    compare={compare}
                    hidden={drafts}
                  />
                ) : (
                  <div className="flex h-full flex-col gap-1">
                    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-block bg-black">
                      {/* Not under the drafts, where the film may be deleted: the Trash refuses a file still being read. */}
                      {data.render && !drafts ? (
                        <FilmVideo
                          src={mediaRequestUrl(`/project-media/${projectId}/${data.render.path}`)}
                          controls
                          preload="metadata"
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <p className="p-4 text-xs text-ink-faint">{t("editor.notRendered")}</p>
                      )}
                    </div>
                    <p className="truncate text-2xs font-mono text-ink-faint">
                      {data.render
                        ? t("editor.lastRenderFile", { name: data.render.path.replace("exports/", "") })
                        : t("editor.lastRenderNone")}
                    </p>
                  </div>
                )}
              </div>
            </div>
            <div
              className={`${drawer === "inspector" ? "absolute inset-y-0 right-0 z-20 w-72 shadow-lg" : "hidden"} min-h-0 overflow-hidden rounded-block border border-hairline bg-surface-1 lg:static lg:z-auto lg:block lg:w-auto lg:shadow-none`}
            >
              <Inspector
                projectId={projectId}
                timeline={timeline}
                selection={selection}
                runOp={runOp}
                fps={fps}
                onMatchClips={() => editOp<MatchSummary>("match_clips", {})}
                tab={tab}
                onTab={setTab}
                onEnhance={(path) => runJob("enhance_voice", path, t("editor.separateVoiceFailed"))}
                onRemoveBackground={(path) => runJob("remove_background", path, t("editor.removeBackgroundFailed"))}
              />
            </div>
          </div>

          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={t("editor.resizeSplit")}
            title={t("editor.resizeSplit")}
            aria-valuenow={Math.round(playerShare * 100)}
            aria-valuemin={SPLIT_MIN * 100}
            aria-valuemax={SPLIT_MAX * 100}
            tabIndex={0}
            onPointerDown={startSplitDrag}
            onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              event.stopPropagation();
              const next = clampSplit(playerShare + (event.key === "ArrowUp" ? -0.05 : 0.05));
              setPlayerShare(next);
              try {
                window.localStorage.setItem(SPLIT_KEY, String(next));
              } catch {}
            }}
            className="group flex h-3 flex-none cursor-row-resize items-center justify-center focus-visible:outline-none"
          >
            <span className="h-1 w-10 rounded-full bg-hairline transition-colors group-hover:bg-ink-faint group-focus-visible:bg-accent" />
          </div>

          <div ref={timelineArea} className="flex min-h-[160px] flex-1 flex-col gap-1.5">
            <div className="flex flex-none items-center gap-1 text-2xs text-ink-faint">
              <Timecode clock={clock} fps={fps} />
              <button
                type="button"
                aria-label={t("editor.undo")}
                title={t("editor.undoTitle")}
                disabled={busy || !data.history.undo}
                onClick={() => void runOp("undo", {})}
                className={tool}
              >
                <Icon.undo size={13} strokeWidth={ICON_STROKE} />
              </button>
              <button
                type="button"
                aria-label={t("editor.redo")}
                title={t("editor.redoTitle")}
                disabled={busy || !data.history.redo}
                onClick={() => void runOp("redo", {})}
                className={tool}
              >
                <Icon.redo size={13} strokeWidth={ICON_STROKE} />
              </button>
              <span className="mx-1 h-3 w-px bg-hairline" aria-hidden />
              <button type="button" onClick={() => void split()} className={tool} title={t("editor.splitTitle")}>
                <Icon.scissors size={12} strokeWidth={ICON_STROKE} />
                {t("editor.split")}
              </button>
              <button
                type="button"
                onClick={removeSelection}
                disabled={!selection || selection.kind === "scene"}
                title={t("editor.deleteTitle")}
                className={tool}
              >
                <Icon.delete size={12} strokeWidth={ICON_STROKE} />
                {t("editor.delete")}
              </button>
              {(marks.in !== null || marks.out !== null) && (
                <>
                  <span className="ml-2 font-mono">
                    {marks.in !== null ? t("editor.markIn", { time: formatClock(marks.in, fps) }) : t("editor.markInNone")} ·{" "}
                    {marks.out !== null ? t("editor.markOut", { time: formatClock(marks.out, fps) }) : t("editor.markOutNone")}
                  </span>
                  {marked && (
                    <button
                      type="button"
                      aria-pressed={loopMarks}
                      title={t("editor.loopMarksTitle")}
                      onClick={() => {
                        setLoopMarks((current) => !current);
                        if (!loopMarks && marks.in !== null) {
                          clock.seek(marks.in);
                          clock.play();
                        }
                      }}
                      className={`${tool} ${loopMarks ? "bg-surface-2 text-ink" : ""}`}
                    >
                      <Icon.loop size={12} strokeWidth={ICON_STROKE} />
                      {t("editor.loopMarks")}
                    </button>
                  )}
                  {marked && (
                    <button
                      type="button"
                      onClick={() =>
                        void runOp("ripple_delete", { from_s: marks.in, to_s: marks.out }).then(
                          (ok) => ok && setMarks({ in: null, out: null }),
                        )
                      }
                      className={tool}
                    >
                      {t("editor.deleteMarked")}
                    </button>
                  )}
                  <button type="button" onClick={() => setMarks({ in: null, out: null })} className={tool}>
                    {t("editor.clearMarks")}
                  </button>
                </>
              )}
              <div className="flex-1" />
              <button
                type="button"
                aria-pressed={snapping}
                aria-label={t("editor.snap")}
                onClick={() => setSnapping((current) => !current)}
                title={t("editor.snapTitle")}
                className={`rounded-full p-1.5 cursor-pointer ${snapping ? "bg-surface-2 text-ink" : "text-ink-faint hover:text-ink"}`}
              >
                <Icon.snap size={13} strokeWidth={ICON_STROKE} />
              </button>
              <label className="flex items-center gap-1.5">
                <Icon.zoom size={12} strokeWidth={ICON_STROKE} />
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  aria-label={t("editor.zoom")}
                  title={t("editor.zoomTitle")}
                  value={Math.round((Math.log((zoom ?? 20) / 2) / Math.log(200)) * 100)}
                  onChange={(event) => zoomAround(2 * Math.pow(200, Number(event.target.value) / 100))}
                  className="w-24 accent-[var(--text)]"
                />
              </label>
            </div>
            {zoom !== null && (
              <TimelinePanel
                projectId={projectId}
                timeline={timeline}
                clock={clock}
                zoom={zoom}
                selection={selection}
                snapping={snapping}
                marks={marks}
                onSelect={(next, additive, opens) => {
                  setSelection((current) => (additive ? toggleSelection(current, next) : next));
                  if (opens) setTab(opens);
                }}
                onEdit={onEdit}
                onZoom={(next) => zoomAround(next)}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** A length as the ruler counts it: "2:25", or "0:05.5" under a minute with half a second. */
export function formatLength(seconds: number) {
  // Rounded once, in tenths, so 59.96 s reads 1:00 and never 0:60.
  const total = Math.round(Math.max(0, seconds) * 10);
  const minutes = Math.floor(total / 600);
  const whole = Math.floor((total - minutes * 600) / 10);
  const tenths = total % 10;
  return `${minutes}:${String(whole).padStart(2, "0")}${tenths ? `.${tenths}` : ""}`;
}

/** A typed time: minutes:seconds:frames as the readout shows it, or what `parseClock` reads ("1:23.4", "83"). */
export function parseTimecode(text: string, fps: number): number | null {
  const frames = /^\s*(\d+):(\d{1,2}):(\d{1,2})\s*$/.exec(text);
  if (frames) {
    const [minutes, seconds, frame] = frames.slice(1).map(Number);
    if (seconds >= 60 || frame >= fps) return null;
    return minutes * 60 + seconds + frame / fps;
  }
  return parseClock(text);
}

/** The playhead's time in frames, following the clock without re-rendering the editor. A click types a time to go to. */
function Timecode({ clock, fps }: { clock: PlayClock; fps: number }) {
  const t = useT();
  const time = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(
    () =>
      clock.subscribe((t) => {
        if (time.current) time.current.textContent = formatClock(t, fps);
      }),
    [clock, fps, editing],
  );
  if (editing !== null) {
    return (
      <input
        autoFocus
        value={editing}
        aria-label={t("editor.goToTime")}
        onChange={(event) => setEditing(event.target.value)}
        onBlur={() => setEditing(null)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setEditing(null);
            return;
          }
          if (event.key !== "Enter") return;
          const at = parseTimecode(editing, fps);
          if (at !== null) {
            clock.pause();
            clock.seek(at);
          }
          setEditing(null);
        }}
        className="w-[5.5rem] rounded-md border border-hairline bg-surface-2 px-1.5 text-sm font-mono text-ink outline-none focus:border-accent"
      />
    );
  }
  return (
    <button
      ref={time}
      type="button"
      onClick={() => setEditing(formatClock(clock.time, fps))}
      title={t("editor.goToTimeTitle")}
      className="min-w-[4.5rem] rounded-md px-1 text-left text-sm font-mono text-ink hover:bg-surface-2 cursor-text"
      aria-label={t("editor.playheadTime")}
    >
      {formatClock(clock.time, fps)}
    </button>
  );
}

/** Play, pause and frame steps. */
function Transport({ clock, fps }: { clock: PlayClock; fps: number }) {
  const t = useT();
  const [playing, setPlaying] = useState(false);
  useEffect(() => clock.subscribe((_t, isPlaying) => setPlaying((current) => (current === isPlaying ? current : isPlaying))), [clock]);
  const button = "rounded-full p-1.5 text-ink-dim hover:bg-surface-2 hover:text-ink cursor-pointer";
  return (
    <div className="flex flex-none items-center gap-1">
      <button
        type="button"
        aria-label={t("editor.backFrame")}
        title={t("editor.backFrameTitle")}
        className={button}
        onClick={() => {
          clock.pause();
          clock.seek(clock.time - 1 / fps);
        }}
      >
        <Icon.stepBack size={16} strokeWidth={ICON_STROKE} />
      </button>
      <button
        type="button"
        aria-label={playing ? t("editor.pause") : t("editor.play")}
        title={playing ? t("editor.pauseTitle") : t("editor.playTitle")}
        className="flex h-8 w-8 items-center justify-center rounded-full bg-accent text-bg hover:bg-accent-hover cursor-pointer"
        onClick={() => clock.toggle()}
      >
        {playing ? (
          <Icon.pause size={16} strokeWidth={ICON_STROKE} />
        ) : (
          <Icon.play size={16} strokeWidth={ICON_STROKE} className="ml-0.5" />
        )}
      </button>
      <button
        type="button"
        aria-label={t("editor.forwardFrame")}
        title={t("editor.forwardFrameTitle")}
        className={button}
        onClick={() => {
          clock.pause();
          clock.seek(clock.time + 1 / fps);
        }}
      >
        <Icon.stepForward size={16} strokeWidth={ICON_STROKE} />
      </button>
    </div>
  );
}
