"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { TakeCompare, COMPARE_MAX } from "../../ui/TakeCompare";
import { callOp } from "../../ui/ops";
import { formatMediaTimestamp } from "../../ui/timestamps";
import { mediaRequestUrl } from "@/src/media/media-url";
import { clock as formatClock, languageLabel } from "./model";
import { useT } from "@/src/i18n";

/*
  The films in exports/: watch one with or without its subtitles, play up to
  four side by side, go from a moment to the cut item playing there, and leave
  notes pinned to a time, which the film agent reads (list_review_notes).
*/

export interface Draft {
  path: string;
  media_id: string;
  created_at: string;
  duration_s: number | null;
  resolution: string | null;
  size_bytes: number;
  scene_id: string | null;
  languages: string[];
  share_copy_of: string | null;
  subtitles: { burned: boolean; files: Array<{ language: string | null; path: string }> };
  cut_changed: boolean;
  notes: number;
  open_notes: number;
}
export interface CutMoment {
  item_id: string;
  label: string;
  shot_id: string | null;
  at_s: number;
  same_take: boolean;
}
export interface DraftNote {
  id: string;
  export: string;
  at_s: number;
  text: string;
  created_at: string;
  done: boolean;
  reply?: string;
  cut: CutMoment | null;
}
interface Line {
  start: number;
  end: number;
  text: string;
}

const name = (path: string) => path.replace("exports/", "");
/** WebVTT from the lines, so the browser draws them over the film where a player would. */
export function vttOf(lines: Line[]): string {
  const stamp = (seconds: number) => {
    const ms = Math.round(Math.max(0, seconds) * 1000);
    return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
  };
  return `WEBVTT\n\n${lines
    .map(
      (line) =>
        `${stamp(line.start)} --> ${stamp(line.end)}\n${line.text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/\n{2,}/g, "\n")}\n`,
    )
    .join("\n")}`;
}

const BUTTON =
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-hairline px-3 py-1 text-xs text-ink hover:bg-surface-2 disabled:opacity-40 cursor-pointer";

export function DraftsView({
  projectId,
  refreshTrigger,
  onOpenInCut,
}: {
  projectId: string;
  refreshTrigger?: number;
  /** Show this moment of the cut in the editor. */
  onOpenInCut: (moment: CutMoment) => void;
}) {
  const t = useT();
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);
  const [notes, setNotes] = useState<DraftNote[]>([]);
  const [openOnly, setOpenOnly] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [subtitles, setSubtitles] = useState(true);
  const [srt, setSrt] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [moment, setMoment] = useState<{ at: number; cut: CutMoment | null; approximate: boolean } | null>(null);
  const [writing, setWriting] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);

  const draft = drafts?.find((entry) => entry.path === current) ?? null;
  const failed = useCallback((err: any) => setError(err?.message || t("drafts.failed")), [t]);

  const load = useCallback(async () => {
    try {
      const [listed, noted] = await Promise.all([
        callOp<{ exports: Draft[] }>(projectId, "list_exports"),
        callOp<{ notes: DraftNote[] }>(projectId, "list_review_notes"),
      ]);
      setDrafts(listed.exports);
      setNotes(noted.notes);
      setCurrent((path) => (path && listed.exports.some((entry) => entry.path === path) ? path : (listed.exports[0]?.path ?? null)));
      setChosen((paths) => paths.filter((path) => listed.exports.some((entry) => entry.path === path)));
    } catch (err) {
      failed(err);
    }
  }, [projectId, failed]);
  useEffect(() => {
    void load();
  }, [load, refreshTrigger]);

  // The subtitles that travel beside this draft, one language at a time. Keyed by what is there, so a reread of the list keeps the choice.
  const beside = draft?.subtitles.files.map((file) => file.path).join("\n") ?? "";
  useEffect(() => {
    setSrt(beside ? beside.split("\n")[0] : null);
  }, [current, beside]);
  useEffect(() => {
    let live = true;
    setLines([]);
    if (srt)
      void callOp<{ lines: Line[] }>(projectId, "get_export_subtitles", { path: srt })
        .then((read) => {
          if (live) setLines(read.lines);
        })
        .catch(failed);
    return () => {
      live = false;
    };
  }, [projectId, srt, failed]);
  const canShow = !!draft && !draft.subtitles.burned && lines.length > 0;
  const vtt = useMemo(() => (canShow ? `data:text/vtt;charset=utf-8,${encodeURIComponent(vttOf(lines))}` : null), [canShow, lines]);
  useEffect(() => {
    const track = video.current?.textTracks?.[0];
    if (track) track.mode = subtitles ? "showing" : "hidden";
  }, [subtitles, vtt, current]);

  // What of the cut plays here, asked once the playhead rests.
  useEffect(() => {
    setMoment(null);
    setTime(0);
    setWriting("");
    setEditing(null);
  }, [current]);
  useEffect(() => {
    if (!current) return;
    let live = true;
    const timer = setTimeout(() => {
      void callOp<{ cut: CutMoment | null; approximate: boolean }>(projectId, "export_moment", { export: current, at_s: time })
        .then((found) => {
          if (live) setMoment({ at: time, ...found });
        })
        .catch(() => {
          if (live) setMoment(null);
        });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [projectId, current, time]);

  const seek = (at: number) => {
    if (!video.current) return;
    video.current.pause();
    video.current.currentTime = at;
    setTime(at);
  };

  const act = async (op: string, input: Record<string, unknown>) => {
    setError(null);
    try {
      await callOp(projectId, op, input);
      await load();
      return true;
    } catch (err) {
      failed(err);
      return false;
    }
  };
  const addNote = async () => {
    if (!current || !writing.trim()) return;
    if (await act("add_review_note", { export: current, at_s: video.current?.currentTime ?? time, text: writing.trim() })) setWriting("");
  };

  if (!drafts)
    return (
      <p className="p-2 text-xs text-ink-faint">
        {error ? (
          <span role="alert" className="text-fail">
            {error}
          </span>
        ) : (
          t("drafts.reading")
        )}
      </p>
    );
  if (!drafts.length) return <p className="p-2 text-xs text-ink-dim">{t("drafts.none")}</p>;

  const own = notes.filter((note) => note.export === current && (!openOnly || !note.done));
  const compared = chosen.map((path) => drafts.find((entry) => entry.path === path)).filter((entry): entry is Draft => !!entry);
  const src = (path: string) => mediaRequestUrl(`/project-media/${projectId}/${path}`);
  const length = draft?.duration_s || 0;

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto lg:grid-cols-[240px_minmax(0,1fr)_300px] lg:overflow-hidden">
      <div className="flex max-h-72 min-h-0 flex-col rounded-block border border-hairline bg-surface-1 lg:max-h-none">
        <div className="flex flex-none items-center gap-2 p-2">
          <span className="text-xs text-ink">{t("drafts.count", { count: drafts.length })}</span>
          <div className="flex-1" />
          <button
            type="button"
            disabled={compared.length < 2}
            onClick={() => setComparing(true)}
            title={t("drafts.compareTitle", { max: COMPARE_MAX })}
            className={BUTTON}
          >
            <Icon.compare size={12} strokeWidth={ICON_STROKE} />
            {t("drafts.compare")}
          </button>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto pb-1">
          {drafts.map((entry) => (
            <li
              key={entry.path}
              className={`flex items-start gap-2 px-2 py-1.5 ${entry.path === current ? "bg-surface-2" : "hover:bg-surface-2/60"}`}
            >
              <input
                type="checkbox"
                checked={chosen.includes(entry.path)}
                disabled={!chosen.includes(entry.path) && chosen.length >= COMPARE_MAX}
                aria-label={t("drafts.choose", { name: name(entry.path) })}
                title={t("drafts.choose", { name: name(entry.path) })}
                onChange={() =>
                  setChosen((paths) => (paths.includes(entry.path) ? paths.filter((path) => path !== entry.path) : [...paths, entry.path]))
                }
                className="mt-1 flex-none accent-accent"
              />
              <button
                type="button"
                aria-current={entry.path === current}
                onClick={() => setCurrent(entry.path)}
                className="flex min-w-0 flex-1 items-start gap-2 text-left cursor-pointer"
              >
                <img
                  src={`${src(entry.path)}?cover=1`}
                  alt=""
                  loading="lazy"
                  className="h-9 w-16 flex-none rounded bg-black object-contain"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-ink" title={name(entry.path)}>
                    {formatMediaTimestamp(entry.created_at) ?? name(entry.path)}
                  </span>
                  <span className="block truncate font-mono text-2xs text-ink-dim">
                    {entry.duration_s ? formatClock(entry.duration_s) : "–"}
                    {entry.resolution ? ` · ${entry.resolution}` : ""}
                  </span>
                  <span className="block truncate text-2xs text-ink-dim">
                    {[
                      entry.share_copy_of ? t("drafts.shareCopy") : null,
                      entry.scene_id ? t("drafts.scene") : null,
                      ...entry.languages.map(languageLabel),
                      entry.notes ? t("drafts.notesCount", { open: entry.open_notes, total: entry.notes }) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex min-h-0 min-w-0 flex-col gap-1.5">
        {error && (
          <p role="alert" className="flex-none rounded-block border border-fail/20 bg-fail-soft p-2 text-2xs text-fail">
            {error}
          </p>
        )}
        <div className="flex flex-none flex-wrap items-center gap-2">
          <span className="min-w-0 truncate font-mono text-2xs text-ink-dim">{draft ? name(draft.path) : ""}</span>
          {draft?.cut_changed && <span className="rounded-full bg-warn-soft px-2 py-0.5 text-2xs text-warn">{t("drafts.cutChanged")}</span>}
          <div className="flex-1" />
          {draft && draft.subtitles.files.length > 1 && !draft.subtitles.burned && (
            <select
              aria-label={t("drafts.subtitleLanguage")}
              value={srt ?? ""}
              onChange={(event) => setSrt(event.target.value)}
              className="rounded-md border border-hairline bg-surface-2 px-2 py-0.5 text-xs text-ink"
            >
              {draft.subtitles.files.map((file) => (
                <option key={file.path} value={file.path}>
                  {file.language ? languageLabel(file.language) : name(file.path)}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            aria-pressed={canShow && subtitles}
            disabled={!canShow}
            onClick={() => setSubtitles((on) => !on)}
            title={draft?.subtitles.burned ? t("drafts.burned") : !canShow ? t("drafts.noSubtitles") : t("drafts.subtitlesTitle")}
            className={`${BUTTON} ${canShow && subtitles ? "bg-surface-2" : ""}`}
          >
            <Icon.subtitles size={13} strokeWidth={ICON_STROKE} />
            {draft?.subtitles.burned ? t("drafts.burnedShort") : t("drafts.subtitles")}
          </button>
        </div>
        <div className="flex min-h-[200px] flex-1 items-center justify-center overflow-hidden rounded-block bg-black">
          {draft && (
            <video
              key={draft.path}
              ref={video}
              src={src(draft.path)}
              controls
              preload="metadata"
              className="h-full w-full object-contain"
              onPause={(event) => setTime(event.currentTarget.currentTime)}
              onSeeked={(event) => setTime(event.currentTarget.currentTime)}
            >
              {vtt && <track key={srt ?? ""} kind="subtitles" src={vtt} default={subtitles} label={t("drafts.subtitles")} />}
            </video>
          )}
        </div>
        {length > 0 && own.length > 0 && (
          <div className="relative h-4 flex-none" aria-label={t("drafts.pins")} role="group">
            <span className="absolute inset-x-0 top-1/2 h-px bg-hairline" aria-hidden />
            {own.map((note) => (
              <button
                key={note.id}
                type="button"
                onClick={() => seek(note.at_s)}
                title={`${formatClock(note.at_s)} ${note.text}`}
                aria-label={t("drafts.goToNote", { time: formatClock(note.at_s) })}
                style={{ left: `${Math.min(100, (note.at_s / length) * 100)}%` }}
                className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border border-bg cursor-pointer ${note.done ? "bg-ink-faint" : "bg-brass"}`}
              />
            ))}
          </div>
        )}
        <div className="flex flex-none flex-wrap items-center gap-2 text-xs text-ink-dim">
          <span className="font-mono text-ink">{formatClock(time)}</span>
          {moment?.cut ? (
            <>
              <span className="min-w-0 truncate">{moment.cut.label}</span>
              {!moment.cut.same_take && <span className="text-2xs text-warn">{t("drafts.newTake")}</span>}
              {moment.approximate && (
                <span className="text-2xs text-warn" title={t("drafts.approximateTitle")}>
                  {t("drafts.approximate")}
                </span>
              )}
              <button type="button" onClick={() => onOpenInCut(moment.cut!)} className={BUTTON}>
                {t("drafts.openInCut")}
                <Icon.arrowRight size={12} strokeWidth={ICON_STROKE} />
              </button>
            </>
          ) : (
            moment && <span className="text-2xs">{t("drafts.notInCut")}</span>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-col rounded-block border border-hairline bg-surface-1">
        <div className="flex flex-none items-center gap-2 p-2">
          <span className="text-xs text-ink">{t("drafts.notes")}</span>
          <div className="flex-1" />
          <button
            type="button"
            aria-pressed={openOnly}
            onClick={() => setOpenOnly((on) => !on)}
            className={`rounded-full px-2.5 py-0.5 text-2xs cursor-pointer ${openOnly ? "bg-surface-2 text-ink" : "text-ink-dim hover:text-ink"}`}
          >
            {t("drafts.openOnly")}
          </button>
        </div>
        <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-2">
          {own.length === 0 && <li className="text-xs text-ink-dim">{t("drafts.noNotes")}</li>}
          {own.map((note) => (
            <li key={note.id} className="space-y-1 rounded-block bg-surface-2 p-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => seek(note.at_s)}
                  aria-label={t("drafts.goToNote", { time: formatClock(note.at_s) })}
                  className="rounded font-mono text-xs text-ink underline-offset-2 hover:underline cursor-pointer"
                >
                  {formatClock(note.at_s)}
                </button>
                <span className="min-w-0 flex-1 truncate text-2xs text-ink-dim">{note.cut?.label ?? ""}</span>
                {note.cut && (
                  <button
                    type="button"
                    aria-label={t("drafts.openNoteInCut", { time: formatClock(note.at_s) })}
                    title={t("drafts.openInCut")}
                    onClick={() => onOpenInCut(note.cut!)}
                    className="rounded-full p-1 text-ink-dim hover:text-ink cursor-pointer"
                  >
                    <Icon.arrowRight size={12} strokeWidth={ICON_STROKE} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t("drafts.editNote")}
                  title={t("drafts.editNote")}
                  onClick={() => setEditing({ id: note.id, text: note.text })}
                  className="rounded-full p-1 text-ink-dim hover:text-ink cursor-pointer"
                >
                  <Icon.edit size={12} strokeWidth={ICON_STROKE} />
                </button>
                <button
                  type="button"
                  aria-label={removing === note.id ? t("drafts.removeConfirm") : t("drafts.removeNote")}
                  title={removing === note.id ? t("drafts.removeConfirm") : t("drafts.removeNote")}
                  onBlur={() => setRemoving(null)}
                  onClick={() => {
                    if (removing === note.id) {
                      setRemoving(null);
                      void act("remove_review_note", { note_id: note.id });
                    } else setRemoving(note.id);
                  }}
                  className={`rounded-full p-1 cursor-pointer ${removing === note.id ? "bg-fail-soft text-fail" : "text-ink-dim hover:text-fail"}`}
                >
                  <Icon.delete size={12} strokeWidth={ICON_STROKE} />
                </button>
              </div>
              {editing?.id === note.id ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (editing.text.trim())
                      void act("update_review_note", { note_id: note.id, text: editing.text.trim() }).then((ok) => ok && setEditing(null));
                  }}
                  className="space-y-1"
                >
                  <textarea
                    autoFocus
                    value={editing.text}
                    aria-label={t("drafts.editNote")}
                    onChange={(event) => setEditing({ id: note.id, text: event.target.value })}
                    rows={3}
                    className="w-full rounded-md border border-hairline bg-surface-1 p-2 text-xs text-ink outline-none focus:border-accent"
                  />
                  <div className="flex gap-1.5">
                    <button type="submit" className={BUTTON}>
                      {t("common.save")}
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className={BUTTON}>
                      {t("common.cancel")}
                    </button>
                  </div>
                </form>
              ) : (
                <p className={`whitespace-pre-wrap break-words text-xs ${note.done ? "text-ink-dim" : "text-ink"}`}>{note.text}</p>
              )}
              {note.reply && (
                <p className="whitespace-pre-wrap break-words border-l border-hairline pl-2 text-xs text-ink-dim">{note.reply}</p>
              )}
              <label className="flex items-center gap-1.5 text-2xs text-ink-dim cursor-pointer">
                <input
                  type="checkbox"
                  checked={note.done}
                  onChange={() => void act("update_review_note", { note_id: note.id, done: !note.done })}
                  className="accent-accent"
                />
                {t("drafts.done")}
              </label>
            </li>
          ))}
        </ul>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void addNote();
          }}
          className="flex-none space-y-1.5 border-t border-hairline p-2"
        >
          <textarea
            value={writing}
            rows={2}
            aria-label={t("drafts.newNote")}
            placeholder={t("drafts.newNoteAt", { time: formatClock(time) })}
            onFocus={() => video.current?.pause()}
            onChange={(event) => setWriting(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void addNote();
              }
            }}
            className="w-full rounded-md border border-hairline bg-surface-2 p-2 text-xs text-ink outline-none placeholder:text-ink-dim focus:border-accent"
          />
          <button type="submit" disabled={!writing.trim()} className={BUTTON}>
            <Icon.add size={12} strokeWidth={ICON_STROKE} />
            {t("drafts.addNote")}
          </button>
        </form>
      </div>

      {comparing && compared.length >= 2 && (
        <TakeCompare
          title={t("drafts.compareDrafts")}
          subject="draft"
          onClose={() => setComparing(false)}
          initialIds={compared.map((entry) => entry.path)}
          takes={compared.map((entry) => ({
            id: entry.path,
            src: src(entry.path),
            thumb: `${src(entry.path)}?cover=1`,
            label: name(entry.path),
          }))}
        />
      )}
    </div>
  );
}
