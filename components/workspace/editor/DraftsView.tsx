"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { TakeCompare, COMPARE_MAX } from "../../ui/TakeCompare";
import { FilmPlayer } from "../../ui/FilmPlayer";
import { callOp } from "../../ui/ops";
import { BulkConfirmModal } from "../../ui/bulkSelection";
import { useMediaActions } from "../../ui/useMediaActions";
import { formatMediaTimestamp } from "../../ui/timestamps";
import { mediaRequestUrl } from "@/src/media/media-url";
import { clock as formatClock, languageLabel } from "./model";
import { NoteCheck } from "./NoteCheck";
import { NoteWords } from "./NoteWords";
import { useT } from "@/src/i18n";

/*
  The films in exports/: watch one with or without its subtitles, play up to
  four side by side, delete the ones ticked, see which cut item a moment plays, and leave
  notes pinned to a time, which the film agent reads (list_review_notes). Notes
  not yet accepted follow the film onto its newest render, where the fixed ones
  are checked beside the film they were written on (NoteCheck). An accepted one
  stays on the film it was accepted on.
*/

export interface Draft {
  path: string;
  media_id: string;
  created_at: string;
  duration_s: number | null;
  resolution: string | null;
  size_bytes: number;
  /** The scene a render of one scene holds; null for a whole film. */
  scenes: Array<{ id: string; number: number; name: string }> | null;
  languages: string[];
  share_copy_of: string | null;
  subtitles: { burned: boolean; files: Array<{ language: string | null; path: string }> };
  cut_changed: boolean;
  /** The newest render of its film, or of its scene: the one unaccepted notes are carried onto. */
  newest: boolean;
  notes: number;
  open_notes: number;
  fixed_notes: number;
  /** Written on this very film and not accepted: what deleting it can take along. */
  unfinished_notes: number;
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
  /** Open until the agent says it is done, fixed until the user agrees, then accepted. */
  state: "open" | "fixed" | "accepted";
  reply?: string;
  /** What the user sent back, oldest first, each with the reply it answered. */
  follow_ups?: Array<{ text: string; at: string; reply?: string }>;
  /** Written on an older film. */
  carried: boolean;
  /** Where it plays in the film shown; null when its shot is gone. */
  at: { at_s: number; same_take: boolean } | null;
  /** Fixed after the film shown was made. */
  fixed_after: boolean;
  /** What it was written about: the older film, or its take once that film is gone. */
  before: { path: string; at_s: number } | null;
  cut: CutMoment | null;
}
interface Line {
  start: number;
  end: number;
  text: string;
}

const name = (path: string) => path.replace(/^exports\/(scenes\/)?/, "");
/** The newest whole film, not a copy of one made to share. */
const latestFilm = (drafts: Draft[]) => drafts.find((entry) => !entry.share_copy_of) ?? null;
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

/** Notes by where they play, those with no place last, as list_review_notes gives them. */
const inOrder = (notes: DraftNote[]) => notes.sort((a, b) => (a.at?.at_s ?? 1e9) - (b.at?.at_s ?? 1e9));
/** Starts the id of a note still being saved, which cannot be changed yet. */
const UNSAVED = "unsaved:";
/** Stands for the note itself among its words being edited. */
const NOTE_TEXT = "note";

const BUTTON =
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-hairline px-3 py-1 text-xs text-ink hover:bg-surface-2 disabled:opacity-40 cursor-pointer";
const WORDS_BOX = "w-full rounded-md border border-hairline bg-surface-1 p-2 text-xs text-ink outline-none focus:border-accent";

/** What update_review_note takes for the words changed on a note, or null when none were. */
function changedWords(
  note: DraftNote,
  words: Record<string, string>,
): { text?: string; follow_ups?: Array<{ at: string; text: string }> } | null {
  const changed = (key: string, text: string) => words[key] !== undefined && words[key].trim() !== text;
  const follow_ups = (note.follow_ups ?? [])
    .filter((sent) => changed(sent.at, sent.text))
    .map((sent) => ({ at: sent.at, text: words[sent.at].trim() }));
  const text = changed(NOTE_TEXT, note.text) ? { text: words[NOTE_TEXT].trim() } : null;
  return text || follow_ups.length ? { ...text, ...(follow_ups.length ? { follow_ups } : {}) } : null;
}

export function DraftsView({
  projectId,
  refreshTrigger,
  onListed,
  onDeleted,
}: {
  projectId: string;
  refreshTrigger?: number;
  /** Each time the films are listed, whether there is a whole one. */
  onListed?: (hasFilm: boolean) => void;
  /** After films went to the Trash, so a view behind this one reads what is left. */
  onDeleted?: () => void;
}) {
  const t = useT();
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [withNotes, setWithNotes] = useState(false);
  const [notes, setNotes] = useState<DraftNote[]>([]);
  const [hideAccepted, setHideAccepted] = useState(true);
  const [lines, setLines] = useState<Line[]>([]);
  const [subtitles, setSubtitles] = useState(true);
  const [srt, setSrt] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [moment, setMoment] = useState<{ at: number; cut: CutMoment | null; approximate: boolean } | null>(null);
  const [writing, setWriting] = useState("");
  /** Sending a fix back with new words, or changing words already written: by follow-up `at`, NOTE_TEXT for the note itself. */
  const [editing, setEditing] = useState<
    { id: string; sendBack: true; text: string } | { id: string; sendBack: false; words: Record<string, string> } | null
  >(null);
  const [checking, setChecking] = useState(false);
  /** The fixes Accept all just accepted, kept so one click takes it back. */
  const [cleared, setCleared] = useState<string[]>([]);
  /** Notes removed here: a read that began before the removal never brings one back. */
  const removed = useRef(new Set<string>());
  /** Notes still being saved, kept in the list through a read that does not have them yet. */
  const saving = useRef(new Set<string>());
  const [error, setError] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);

  const draft = drafts?.find((entry) => entry.path === current) ?? null;
  const failed = useCallback((err: any) => setError(err?.message || t("drafts.failed")), [t]);

  /** Counts the reads of the list: note changes start them without waiting, and an older one landing late is ignored. */
  const asked = useRef(0);
  const load = useCallback(async () => {
    const request = ++asked.current;
    try {
      const read = await callOp<{ exports: Draft[] }>(projectId, "list_exports");
      if (request !== asked.current) return;
      // A render of one scene is not a film to review.
      const listed = { exports: read.exports.filter((entry) => !entry.scenes) };
      setDrafts(listed.exports);
      onListed?.(!!latestFilm(listed.exports));
      setCurrent((path) =>
        path && listed.exports.some((entry) => entry.path === path)
          ? path
          : ((latestFilm(listed.exports) ?? listed.exports[0])?.path ?? null),
      );
      setChosen((paths) => paths.filter((path) => listed.exports.some((entry) => entry.path === path)));
    } catch (err) {
      if (request === asked.current) failed(err);
    }
  }, [projectId, failed, onListed]);
  useEffect(() => {
    void load();
  }, [load, refreshTrigger]);

  /** The film on screen, for an answer that arrives after another was opened. */
  const open = useRef<string | null>(null);
  // The notes this film shows, read again whenever the list is.
  useEffect(() => {
    open.current = current;
    setNotes([]);
  }, [current]);
  useEffect(() => {
    if (!current || !drafts) return;
    let live = true;
    void callOp<{ notes: DraftNote[] }>(projectId, "list_review_notes", { export: current })
      .then((read) => {
        if (!live) return;
        const kept = read.notes.filter((note) => !removed.current.has(note.id));
        setNotes((all) => {
          const waiting = all.filter((note) => saving.current.has(note.id) && !kept.some((saved) => saved.text === note.text));
          return waiting.length ? inOrder([...kept, ...waiting]) : kept;
        });
      })
      .catch(failed);
    return () => {
      live = false;
    };
  }, [projectId, current, drafts, failed]);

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
    setCleared([]);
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
      // Reading the films again takes a moment on a long one; what was asked is already done.
      void load();
      return true;
    } catch (err) {
      failed(err);
      return false;
    }
  };
  /*
    Adding, removing and accepting show at once and are put back if refused:
    waiting for the server and a new read left a click looking ignored, and
    pressed twice.
  */
  const removeNote = async (note: DraftNote) => {
    const film = current;
    removed.current.add(note.id);
    setNotes((all) => all.filter((entry) => entry.id !== note.id));
    if (await act("remove_review_note", { note_id: note.id })) return;
    removed.current.delete(note.id);
    // Put back here too: with the server gone, the read fails as the removal did.
    if (open.current === film) setNotes((all) => (all.some((entry) => entry.id === note.id) ? all : inOrder([...all, note])));
    void load();
  };
  const saveWords = async (note: DraftNote, words: Record<string, string>) => {
    const change = changedWords(note, words);
    if (change && !(await act("update_review_note", { note_id: note.id, ...change }))) return;
    setEditing(null);
    if (!change) return;
    // Shown now: the old words, until the next read, would look like a lost edit.
    const follow_ups = note.follow_ups?.map((sent) => ({ ...sent, ...change.follow_ups?.find((edited) => edited.at === sent.at) }));
    setNotes((all) => all.map((entry) => (entry.id === note.id ? { ...entry, text: change.text ?? entry.text, follow_ups } : entry)));
  };
  const acceptNote = async (note: DraftNote) => {
    setNotes((all) => all.map((entry) => (entry.id === note.id ? { ...entry, state: "accepted" } : entry)));
    if (await act("update_review_note", { note_id: note.id, accepted: true })) return;
    setNotes((all) => all.map((entry) => (entry.id === note.id ? note : entry)));
    void load();
  };
  const acceptAll = async (fixes: DraftNote[]) => {
    const ids = fixes.map((note) => note.id);
    setNotes((all) => all.map((entry) => (ids.includes(entry.id) ? { ...entry, state: "accepted" } : entry)));
    setCleared(ids);
    if (await act("update_review_note", { note_ids: ids, accepted: true })) return;
    setCleared([]);
    void load();
  };
  const undoAcceptAll = async () => {
    setCleared([]);
    if (!(await act("update_review_note", { note_ids: cleared, accepted: false }))) setCleared(cleared);
  };
  const addNote = async () => {
    const text = writing.trim();
    if (!current || !text) return;
    const at_s = video.current?.currentTime ?? time;
    const id = `${UNSAVED}${crypto.randomUUID()}`;
    setWriting("");
    saving.current.add(id);
    setNotes((all) =>
      inOrder([
        ...all,
        {
          id,
          export: current,
          at_s,
          text,
          created_at: new Date().toISOString(),
          done: false,
          state: "open" as const,
          carried: false,
          at: { at_s, same_take: true },
          fixed_after: false,
          before: null,
          cut: moment?.cut ?? null,
        },
      ]),
    );
    const added = await act("add_review_note", { export: current, at_s, text });
    saving.current.delete(id);
    if (added) return;
    setNotes((all) => all.filter((note) => note.id !== id));
    setWriting((typed) => typed || text);
  };

  const { trash } = useMediaActions({
    projectId,
    // The film shown leaves the screen first, and so do the share copies that go with it: the Trash refuses a file still being read.
    drop: (paths) => {
      asked.current++;
      const left = (drafts ?? []).filter(
        (entry) => !paths.includes(entry.path) && !(entry.share_copy_of && paths.includes(entry.share_copy_of)),
      );
      setDrafts(left);
      setCurrent((path) => (path && !left.some((entry) => entry.path === path) ? ((latestFilm(left) ?? left[0])?.path ?? null) : path));
      setChosen([]);
    },
    patch: () => {},
    reload: load,
    onRefresh: () => onDeleted?.(),
    setNotice: setError,
  });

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

  const accepted = notes.filter((note) => note.state === "accepted").length;
  const shownNotes = notes.filter((note) => !hideAccepted || note.state !== "accepted");
  const pinned = shownNotes.filter((note): note is DraftNote & { at: { at_s: number } } => !!note.at);
  // A note written on this very film has no newer picture to check yet.
  const toCheck = notes.filter((note) => note.state === "fixed" && note.carried);
  // Accepting them all answers for what was watched, so not for a fix this film does not show yet.
  const watched = toCheck.filter((note) => !note.fixed_after);
  const compared = chosen.map((path) => drafts.find((entry) => entry.path === path)).filter((entry): entry is Draft => !!entry);
  const src = (path: string) => mediaRequestUrl(`/project-media/${projectId}/${path}`);
  const length = draft?.duration_s || 0;
  const latest = latestFilm(drafts);
  // Share copies go with their film, so what was written on them counts too.
  const unfinished = drafts
    .filter((entry) => chosen.includes(entry.path) || (entry.share_copy_of && chosen.includes(entry.share_copy_of)))
    .reduce((sum, entry) => sum + entry.unfinished_notes, 0);
  /** The older film a carried note was written on, named as the list names it; once it is gone, when the note was written. */
  const writtenOn = (note: DraftNote) => {
    const film = drafts.find((entry) => entry.path === note.export);
    return t(film ? "drafts.carried" : "drafts.carriedDeleted", {
      when: formatMediaTimestamp(film?.created_at ?? note.created_at) ?? name(note.export),
    });
  };

  const row = (entry: Draft) => {
    const made = formatMediaTimestamp(entry.created_at) ?? name(entry.path);
    return (
      <li
        key={entry.path}
        className={`flex items-start gap-2 px-2 py-1.5 ${entry.path === current ? "bg-surface-2" : "hover:bg-surface-2/60"}`}
      >
        <input
          type="checkbox"
          checked={chosen.includes(entry.path)}
          aria-label={t("drafts.choose", { name: name(entry.path) })}
          title={t("drafts.choose", { name: name(entry.path) })}
          onChange={() =>
            setChosen((paths) => (paths.includes(entry.path) ? paths.filter((path) => path !== entry.path) : [...paths, entry.path]))
          }
          className="mt-1 flex-none"
        />
        <button
          type="button"
          aria-current={entry.path === current}
          onClick={() => setCurrent(entry.path)}
          className="flex min-w-0 flex-1 items-start gap-2 text-left cursor-pointer"
        >
          <img src={`${src(entry.path)}?cover=1`} alt="" loading="lazy" className="h-9 w-16 flex-none rounded bg-black object-contain" />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-ink" title={name(entry.path)}>
              <span className="min-w-0 truncate">{made}</span>
              {entry === latest && (
                <span className="flex-none rounded-full border border-hairline px-1.5 text-2xs">{t("drafts.latest")}</span>
              )}
            </span>
            <span className="block truncate font-mono text-2xs text-ink-dim">
              {entry.duration_s ? formatClock(entry.duration_s) : "–"}
              {entry.resolution ? ` · ${entry.resolution}` : ""}
            </span>
            <span className="block text-2xs text-ink-dim">
              {[
                entry.share_copy_of ? t("drafts.shareCopy") : null,
                ...entry.languages.map(languageLabel),
                entry.open_notes
                  ? t(entry.open_notes === 1 ? "drafts.openCount_one" : "drafts.openCount_other", { count: entry.open_notes })
                  : null,
                entry.newest && entry.fixed_notes ? t("drafts.toCheck", { count: entry.fixed_notes }) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto lg:grid-cols-[256px_minmax(0,1fr)_300px] lg:overflow-hidden">
      <div className="flex max-h-72 min-h-0 flex-col rounded-block border border-hairline bg-surface-1 lg:max-h-none">
        <div className="flex flex-none items-center gap-2 p-2">
          <span className="text-xs text-ink">{t("drafts.count", { count: drafts.length })}</span>
          <div className="flex-1" />
          <button
            type="button"
            disabled={compared.length < 2 || compared.length > COMPARE_MAX}
            onClick={() => {
              video.current?.pause();
              setComparing(true);
            }}
            title={t("drafts.compareTitle", { max: COMPARE_MAX })}
            className={BUTTON}
          >
            <Icon.compare size={12} strokeWidth={ICON_STROKE} />
            {t("drafts.compare")}
          </button>
          <button
            type="button"
            disabled={!compared.length}
            onClick={() => {
              setWithNotes(false);
              setConfirming(true);
            }}
            aria-label={t("library.deleteSelected")}
            title={t("library.deleteSelected")}
            className="rounded-full border border-hairline p-1.5 text-ink hover:bg-surface-2 hover:text-fail disabled:opacity-40 cursor-pointer"
          >
            <Icon.delete size={12} strokeWidth={ICON_STROKE} />
          </button>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto pb-1">{drafts.map(row)}</ul>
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
          {draft && (
            <>
              <a href={`${src(draft.path)}?download=1`} download={name(draft.path)} className={BUTTON}>
                <Icon.download size={13} strokeWidth={ICON_STROKE} />
                {t("drafts.download")}
              </a>
              <button
                type="button"
                onClick={() => void callOp(projectId, "show_in_folder", { path: draft.path }).catch(failed)}
                className={BUTTON}
              >
                <Icon.folder size={13} strokeWidth={ICON_STROKE} />
                {t("drafts.showInFolder")}
              </button>
            </>
          )}
          {draft && draft.subtitles.files.length > 0 && (
            <a
              href={`${src(srt ?? draft.subtitles.files[0].path)}?download=1`}
              download={name(srt ?? draft.subtitles.files[0].path)}
              className={BUTTON}
            >
              <Icon.download size={13} strokeWidth={ICON_STROKE} />
              {t("drafts.downloadSubtitles")}
            </a>
          )}
          {draft && draft.subtitles.files.length > 1 && !draft.subtitles.burned && (
            <select
              aria-label={t("drafts.subtitleLanguage")}
              value={srt ?? ""}
              onChange={(event) => setSrt(event.target.value)}
              className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink"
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
            <FilmPlayer
              key={draft.path}
              ref={video}
              src={src(draft.path)}
              preload="metadata"
              keys={!checking && !comparing && !confirming}
              onPause={(event) => setTime(event.currentTarget.currentTime)}
              onSeeked={(event) => setTime(event.currentTarget.currentTime)}
            >
              {vtt && <track key={srt ?? ""} kind="subtitles" src={vtt} default={subtitles} label={t("drafts.subtitles")} />}
            </FilmPlayer>
          )}
        </div>
        {length > 0 && pinned.length > 0 && (
          <div className="relative h-4 flex-none" aria-label={t("drafts.pins")} role="group">
            <span className="absolute inset-x-0 top-1/2 h-px bg-hairline" aria-hidden />
            {pinned.map((note) => (
              <button
                key={note.id}
                type="button"
                onClick={() => seek(note.at.at_s)}
                title={`${formatClock(note.at.at_s)} ${note.text}`}
                aria-label={t("drafts.goToNote", { time: formatClock(note.at.at_s) })}
                style={{ left: `${Math.min(100, (note.at.at_s / length) * 100)}%` }}
                className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border border-bg cursor-pointer ${note.state === "open" ? "bg-brass" : note.state === "fixed" ? "bg-ink" : "bg-ink-faint"}`}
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
          {accepted > 0 && (
            <button
              type="button"
              onClick={() => setHideAccepted((on) => !on)}
              className="whitespace-nowrap rounded-full px-2.5 py-0.5 text-2xs text-ink-dim hover:text-ink cursor-pointer"
            >
              {t(hideAccepted ? "drafts.showAccepted" : "drafts.hideAccepted", { count: accepted })}
            </button>
          )}
        </div>
        {toCheck.length > 0 && (
          <div className="flex flex-none gap-1.5 px-2 pb-2">
            <button
              type="button"
              onClick={() => {
                video.current?.pause();
                setChecking(true);
              }}
              title={t("drafts.checkTitle")}
              className="inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-bg hover:bg-accent-hover cursor-pointer"
            >
              <Icon.compare size={12} strokeWidth={ICON_STROKE} />
              {t("drafts.checkFixes", { count: toCheck.length })}
            </button>
            {watched.length > 0 && (
              <button
                type="button"
                onClick={() => void acceptAll(watched)}
                title={t("drafts.acceptAllTitle", { count: watched.length })}
                className={BUTTON}
              >
                <Icon.check size={12} strokeWidth={ICON_STROKE} />
                {t("drafts.acceptAll")}
              </button>
            )}
          </div>
        )}
        {cleared.length > 0 && (
          <p role="status" className="flex flex-none items-center gap-2 px-2 pb-2 text-xs text-ink-dim">
            {t("drafts.acceptedCount", { count: cleared.length })}
            <button type="button" onClick={() => void undoAcceptAll()} className="text-ink underline underline-offset-2 cursor-pointer">
              {t("drafts.undo")}
            </button>
          </p>
        )}
        <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-2">
          {notes.length === 0 && <li className="text-xs text-ink-dim">{t("drafts.noNotes")}</li>}
          {shownNotes.map((note) => (
            <li key={note.id} className="space-y-1 rounded-block bg-surface-2 p-2">
              <div className="flex items-center gap-1.5">
                {note.at ? (
                  <button
                    type="button"
                    onClick={() => seek(note.at!.at_s)}
                    aria-label={t("drafts.goToNote", { time: formatClock(note.at.at_s) })}
                    className="rounded font-mono text-xs text-ink underline-offset-2 hover:underline cursor-pointer"
                  >
                    {formatClock(note.at.at_s)}
                  </button>
                ) : (
                  <span className="flex-none text-2xs text-warn">{t("drafts.shotGone")}</span>
                )}
                <span className="min-w-0 flex-1 truncate text-2xs text-ink-dim">{note.cut?.label ?? ""}</span>
                {note.at && (
                  <button
                    type="button"
                    aria-label={t("drafts.showNote", { time: formatClock(note.at.at_s) })}
                    title={t("drafts.showNote", { time: formatClock(note.at.at_s) })}
                    onClick={() => seek(note.at!.at_s)}
                    className="rounded-full p-1 text-ink-dim hover:text-ink cursor-pointer"
                  >
                    <Icon.arrowRight size={12} strokeWidth={ICON_STROKE} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t("drafts.editNote")}
                  title={t("drafts.editNote")}
                  disabled={note.id.startsWith(UNSAVED)}
                  onClick={() => setEditing({ id: note.id, sendBack: false, words: {} })}
                  className="rounded-full p-1 text-ink-dim hover:text-ink disabled:opacity-40 cursor-pointer"
                >
                  <Icon.edit size={12} strokeWidth={ICON_STROKE} />
                </button>
                <button
                  type="button"
                  aria-label={t("drafts.removeNote")}
                  title={t("drafts.removeNote")}
                  disabled={note.id.startsWith(UNSAVED)}
                  onClick={() => void removeNote(note)}
                  className="rounded-full p-1 text-ink-dim hover:text-fail disabled:opacity-40 cursor-pointer"
                >
                  <Icon.delete size={12} strokeWidth={ICON_STROKE} />
                </button>
              </div>
              {editing?.id === note.id ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!editing.sendBack) return void saveWords(note, editing.words);
                    const words = editing.text.trim();
                    void act("update_review_note", { note_id: note.id, ...(words ? { follow_up: words } : { done: false }) }).then(
                      (ok) => ok && setEditing(null),
                    );
                  }}
                  className="space-y-1"
                >
                  {editing.sendBack ? (
                    <>
                      <NoteWords note={note} />
                      <textarea
                        autoFocus
                        value={editing.text}
                        aria-label={t("drafts.followUp")}
                        placeholder={t("drafts.followUpHint")}
                        onChange={(event) => setEditing({ ...editing, text: event.target.value })}
                        rows={3}
                        className={WORDS_BOX}
                      />
                    </>
                  ) : (
                    <NoteWords
                      note={note}
                      edit={(text, at) => (
                        <textarea
                          // The last thing said is what is most often corrected.
                          autoFocus={at === (note.follow_ups?.at(-1)?.at ?? null)}
                          value={editing.words[at ?? NOTE_TEXT] ?? text}
                          aria-label={t(at ? "drafts.editFollowUp" : "drafts.editNote")}
                          onChange={(event) =>
                            setEditing({ ...editing, words: { ...editing.words, [at ?? NOTE_TEXT]: event.target.value } })
                          }
                          rows={3}
                          className={WORDS_BOX}
                        />
                      )}
                    />
                  )}
                  <div className="flex gap-1.5">
                    <button
                      type="submit"
                      disabled={!editing.sendBack && Object.values(editing.words).some((words) => !words.trim())}
                      className={BUTTON}
                    >
                      {t(editing.sendBack ? "drafts.sendBack" : "common.save")}
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className={BUTTON}>
                      {t("common.cancel")}
                    </button>
                  </div>
                </form>
              ) : (
                <NoteWords note={note} />
              )}
              {note.carried && <p className="text-2xs text-ink-dim">{writtenOn(note)}</p>}
              {note.state === "fixed" && note.fixed_after && <p className="text-2xs text-warn">{t("drafts.fixedAfter")}</p>}
              <div className="flex items-center gap-2 text-2xs">
                <span className={note.state === "open" ? "text-warn" : note.state === "fixed" ? "text-ink" : "text-ink-dim"}>
                  {t(note.state === "fixed" && note.fixed_after ? "drafts.fixedLater" : `drafts.${note.state}`)}
                </span>
                <div className="flex-1" />
                {note.state !== "open" && (
                  <button
                    type="button"
                    onClick={() => setEditing({ id: note.id, text: "", sendBack: true })}
                    className="text-ink-dim hover:text-ink cursor-pointer"
                  >
                    {t("drafts.reopen")}
                  </button>
                )}
                {note.state !== "accepted" && (
                  <button
                    type="button"
                    disabled={note.id.startsWith(UNSAVED)}
                    onClick={() => void acceptNote(note)}
                    className="text-ink-dim hover:text-ink disabled:opacity-40 cursor-pointer"
                  >
                    {t("drafts.accept")}
                  </button>
                )}
              </div>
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

      {checking && current && (
        <NoteCheck
          projectId={projectId}
          film={current}
          notes={toCheck}
          src={src}
          onClose={() => {
            setChecking(false);
            void load();
          }}
        />
      )}
      {confirming && compared.length > 0 && (
        <BulkConfirmModal
          title={t("drafts.deleteTitle")}
          body={t(compared.length === 1 ? "drafts.deleteBody_one" : "drafts.deleteBody_other", { count: compared.length })}
          confirmLabel={t("library.delete")}
          busyLabel={t("common.deleting")}
          busy={false}
          count={compared.length}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void trash(
              compared.map((entry) => entry.path),
              t("drafts.deleteFailed"),
              withNotes && unfinished > 0 ? { with_notes: true } : undefined,
            );
          }}
        >
          {unfinished > 0 && (
            <label className="flex items-center gap-2 text-xs text-ink cursor-pointer">
              <input type="checkbox" checked={withNotes} onChange={(event) => setWithNotes(event.target.checked)} className="flex-none" />
              {t(unfinished === 1 ? "drafts.deleteNotes_one" : "drafts.deleteNotes_other", { count: unfinished })}
            </label>
          )}
        </BulkConfirmModal>
      )}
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
