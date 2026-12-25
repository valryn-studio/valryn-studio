import { createHash, randomUUID } from "node:crypto";
import { findLook } from "../media/looks";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { cutSchema, type CutCue, type CutFile, type CutSubtitles } from "./format";
import { parseProjectJson } from "./json";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { currentTake, scanProject } from "./scan";
import { editProject } from "./edit";
import {
  cleanVersions,
  effectsVersions,
  CUT_FILE,
  cutSpeech,
  cutSpokenUnits,
  derivedItemId,
  mediaLength,
  NARRATION_CLEARANCE_S,
  cutLanguage,
  cutLanguages,
  heardTogether,
  readCut,
  readSrt,
  resolveCut,
  settleCut,
  spokenItems,
  srtLanguages,
  subtitlePaths,
  subtitlesOf,
  versionSubtitles,
  type Timeline,
} from "./cut";
import { readTextSync, writeTextAtomicSync } from "./atomic-write";
import type { CutCamera, CutGrade, CutMix, SubtitleStyle } from "./format";
import { findCamera } from "../media/cameras";
import { parseCube } from "../media/grade";
import { writeUnderFreeName } from "./export-name";
import { FILM_FPS } from "./film-fps";
import { parseSrt, srtText, type Cue } from "./media-helpers";
import { keepTakeLengths, type TakeLengths } from "./cut-follow";
import { followEdit, whenSaid } from "./subtitle-follow";
import { SHORTEST_SUBTITLE_S } from "./subtitle-lines";

/*
  Every edit to cut.json, from the app or the agent, runs through `editCut`:

  - `base`: the hash the caller read. A different file on disk means someone
    else changed the cut since, and the edit is refused rather than written
    over their change.
  - The default cut (no edit list: every current take in story order) is
    written out as an explicit list the first time an edit needs one, and every
    item, layer and clip gets an id, so later edits can name them.
  - The result must be a valid cut.json; the file before it is kept in
    .valryn/history/cut/ for undo, and a new edit clears redo.
*/

const HISTORY_DIR = ".valryn/history/cut";
/** Undo snapshots kept; older ones are dropped. They are disposable, like previews. */
export const CUT_HISTORY_LIMIT = 200;

export const cutHash = (text: string | null) => (text === null ? "none" : createHash("sha256").update(text).digest("hex").slice(0, 16));

async function readCutText(root: string): Promise<string | null> {
  try {
    return readTextSync(path.join(root, CUT_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * What an edit's `base` covers: cut.json and the .srt files it names as its
 * subtitles, which the subtitle ops edit: the main version's as `srt`, the
 * other versions' as `more`. Any of them changing elsewhere refuses an edit
 * read before it. Without subtitles the base is cut.json's own hash.
 */
interface SrtState {
  path: string;
  text: string;
}
interface CutState {
  text: string | null;
  /** In a snapshot: the lengths of the current takes its times were placed against (cut-follow.ts). */
  lengths?: TakeLengths;
  srt?: SrtState;
  more?: SrtState[];
}

async function readState(root: string): Promise<CutState> {
  const text = await readCutText(root);
  let cut: CutFile;
  // An invalid cut.json has no subtitles to cover.
  try {
    cut = parse(text);
  } catch {
    return { text };
  }
  const read = async (relative: string): Promise<SrtState | null> => {
    try {
      return { path: relative, text: readTextSync(await resolveProjectPath(root, relative)) };
    } catch {
      return null;
    }
  };
  const main = subtitlesOf(cut.subtitles)?.path;
  const srt = main ? await read(main) : null;
  const more = (
    await Promise.all(
      subtitlePaths(cut)
        .filter((entry) => entry !== main)
        .map(read),
    )
  ).filter((entry): entry is SrtState => !!entry);
  return { text, ...(srt ? { srt } : {}), ...(more.length ? { more } : {}) };
}

const srtsOf = (state: CutState): SrtState[] => [...(state.srt ? [state.srt] : []), ...(state.more ?? [])];
const stateHash = (state: CutState) => {
  const srts = srtsOf(state);
  return srts.length ? cutHash([state.text, ...srts.flatMap((srt) => [srt.path, srt.text])].join("\u0000")) : cutHash(state.text);
};

/** The hash of cut.json (and its subtitles) as they are now; an edit sent with another `base` is refused. */
export async function cutBase(root: string): Promise<string> {
  return stateHash(await readState(root));
}

function parse(text: string | null): CutFile {
  const parsed = cutSchema.safeParse(text === null ? {} : parseProjectJson(text));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw Object.assign(new Error(`${CUT_FILE}: ${issue.path.join(".") || "file"} ${issue.message}`), { status: 400 });
  }
  return parsed.data;
}

/** Ids for everything the cut's ops address; an existing id is kept. */
function withIds(cut: CutFile): CutFile {
  return {
    ...cut,
    // The id the timeline already showed for each item, so an edit made before the file had ids finds its item.
    ...(cut.edit ? { edit: cut.edit.map((item, index) => (item.id ? item : { ...item, id: derivedItemId(index, item) })) } : {}),
    layers: {
      overlay: cut.layers.overlay.map((clip) => ({ ...clip, id: clip.id ?? randomUUID() })),
      graphics: cut.layers.graphics.map((clip) => ({ ...clip, id: clip.id ?? randomUUID() })),
    },
  };
}

/**
 * The default cut as an explicit edit list: every shot with a current take, in
 * story order, skipped scenes included (skip_scenes still leaves them out).
 * Shots without a take have nothing to show and are not listed.
 */
async function explicitEdit(root: string): Promise<NonNullable<CutFile["edit"]>> {
  const scan = await scanProject(root);
  const edit = scan.scenes
    .flatMap((scene) => scene.shots)
    .filter((shot) => currentTake(shot))
    .map((shot, index) => ({ id: derivedItemId(index, { shot: shot.data.id }), shot: shot.data.id }));
  if (!edit.length) throw Object.assign(new Error("Nothing to edit yet: no shot has a take."), { status: 400 });
  return edit;
}

function snapshotName() {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.json`;
}

/** A history stack's folder and its snapshots, oldest first. Reading it never creates it. */
async function history(root: string, stack: "undo" | "redo") {
  const dir = await resolveNewProjectPath(root, `${HISTORY_DIR}/${stack}`);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".json")).sort();
  return { dir, names };
}

async function push(root: string, stack: "undo" | "redo", state: CutState) {
  const { dir, names } = await history(root, stack);
  await mkdir(dir, { recursive: true });
  // Whole or not at all: a snapshot cut short by a crash would leave undo unreadable.
  writeTextAtomicSync(path.join(dir, snapshotName()), JSON.stringify(state));
  for (const old of names.slice(0, Math.max(0, names.length + 1 - CUT_HISTORY_LIMIT))) await rm(path.join(dir, old), { force: true });
}

/** The newest snapshot of a stack and its file, which stays until the step is taken. */
async function peek(root: string, stack: "undo" | "redo"): Promise<{ snapshot: CutState; file: string } | null> {
  const { dir, names } = await history(root, stack);
  const last = names[names.length - 1];
  if (!last) return null;
  const file = path.join(dir, last);
  return { snapshot: JSON.parse(await readFile(file, "utf8")) as CutState, file };
}

async function clear(root: string, stack: "undo" | "redo") {
  const { dir, names } = await history(root, stack);
  for (const name of names) await rm(path.join(dir, name), { force: true });
}

/** The cut as it will be written, or a 400 naming what does not read. */
function validCut(cut: CutFile): CutFile {
  const parsed = cutSchema.safeParse(cut);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw Object.assign(new Error(`${issue.path.join(".") || "cut"} ${issue.message}`), { status: 400 });
  }
  return parsed.data as CutFile;
}

function write(projectId: string, cut: CutFile) {
  editProject(projectId).writeJson(CUT_FILE, validCut(cut) as Record<string, unknown>);
}

/*
  One edit of a project's cut at a time. The base check reads, compares and
  writes; two requests in flight together would both read the old file and
  both pass it. Valryn is one server process, so a queue per project root is
  the whole lock.
*/
const cutLocks = new Map<string, Promise<unknown>>();
async function serially<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(root).toLowerCase();
  const before = cutLocks.get(key) ?? Promise.resolve();
  const run = before.catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  cutLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (cutLocks.get(key) === tail) cutLocks.delete(key);
  }
}

/** The takes' lengths this cut stands on, kept so a later take of another length moves what comes after it. */
async function keepLengths(root: string): Promise<TakeLengths> {
  const { cut } = await readCut(root);
  const { lengths, fingerprint } = await settleCut(root, cut, await scanProject(root));
  await keepTakeLengths(root, fingerprint, lengths).catch(() => undefined);
  return lengths;
}

/**
 * The cut as an edit starts from it: when a current take's length changed
 * since the last one, the times that moved with the picture are written
 * first. Not an undo step: what the film shows does not change.
 */
async function settledState(root: string, projectId: string, state: CutState): Promise<CutState> {
  if (state.text === null) return state;
  const { cut, lines, lengths } = await settleCut(root, parse(state.text), await scanProject(root));
  if (!lines) return { ...state, lengths };
  for (const srt of srtsOf(state)) {
    const moved = lines.get(srt.path);
    if (moved) writeTextAtomicSync(await resolveProjectPath(root, srt.path), srtText(moved));
  }
  write(projectId, cut);
  return { ...(await readState(root)), lengths: await keepLengths(root) };
}

export interface CutEditContext {
  /** The cut as resolved before this edit, ids in place, for edits made in film time; its cues are every version's. */
  timeline: () => Promise<Timeline>;
  root: string;
  /** The lines of one of the cut's .srt files, to edit in place; they are written with cut.json. */
  srt: (path: string) => Cue[];
}

/**
 * Change cut.json once. `needsEdit` writes the default cut out as an explicit
 * list first. `change` edits the cut in place and returns what the op reports;
 * it throws (with a status) to refuse, and nothing is written then. Subtitle
 * lines follow what the edit moved; those of removed picture go with it and
 * are named in the result.
 */
export async function editCut<T>(
  root: string,
  projectId: string,
  options: { base?: string; needsEdit?: boolean; layersOnly?: boolean },
  change: (cut: CutFile, ctx: CutEditContext) => Promise<T> | T,
): Promise<{ result: T; base: string }> {
  return serially(root, () => editCutNow(root, projectId, options, change));
}

async function editCutNow<T>(
  root: string,
  projectId: string,
  options: { base?: string; needsEdit?: boolean; layersOnly?: boolean },
  change: (cut: CutFile, ctx: CutEditContext) => Promise<T> | T,
): Promise<{ result: T; base: string }> {
  const found = await readState(root);
  const current = stateHash(found);
  if (options.base !== undefined && options.base !== current) {
    throw Object.assign(new Error(`cut.json changed since it was read (now ${current}). Read the cut again and redo the edit on it.`), {
      status: 409,
      base: current,
    });
  }
  const state = await settledState(root, projectId, found);
  let cut = withIds(parse(state.text));
  if (options.needsEdit && !cut.edit) cut = { ...cut, edit: await explicitEdit(root) };
  const working = cut;
  const read: SrtLines[] = [];
  // A file that does not read is left as it is.
  for (const srt of srtsOf(state)) {
    try {
      read.push({ srt, lines: parseSrt(srt.text) });
    } catch {
      /* get_cut reports it */
    }
  }
  const resolved = () => resolveCut(root, { cut: working, exists: true }, { all: true, settled: true });
  const ctx: CutEditContext = {
    root,
    timeline: resolved,
    srt: (relative) => {
      const found = read.find((entry) => entry.srt.path === relative);
      if (!found) throw Object.assign(new Error(`${relative} is not subtitles of the cut that read.`), { status: 400 });
      return found.lines;
    },
  };
  const placedBy = () => JSON.stringify([cut.edit, cut.cues]);
  // An edit of the layers moves no picture item or cue, so no subtitle line follows it and the cut need not be resolved first.
  const was =
    read.length && !options.layersOnly
      ? { key: placedBy(), languages: srtLanguages(cut), timeline: await resolved().catch(() => null) }
      : null;
  const placed = options.layersOnly ? placedBy() : null;
  let result = await change(cut, ctx);
  if (placed !== null && placedBy() !== placed) throw new Error("A layer edit changed the picture or the cues.");
  const named = subtitlePaths(cut);
  // Skipping a scene moves no cue and no line, so bringing it back finds them where they were.
  if (was?.timeline && placedBy() !== was.key) {
    const removed = await followInto(
      root,
      read.filter((entry) => named.includes(entry.srt.path)),
      was.timeline,
      await resolved().catch(() => null),
      was.languages,
    );
    if (removed.length && result && typeof result === "object" && !Array.isArray(result))
      result = { ...result, removed_subtitle_lines: removed };
  }
  // Refused before any subtitles change: an edit that leaves the cut unreadable writes nothing.
  validCut(cut);
  for (const { srt, lines } of read) {
    if (!named.includes(srt.path)) continue;
    const text = srtText([...lines].sort((a, b) => a.start - b.start || a.end - b.end));
    if (text !== srtText(parseSrt(srt.text))) writeTextAtomicSync(await resolveProjectPath(root, srt.path), text);
  }
  write(projectId, cut);
  await keepLengths(root);
  await push(root, "undo", state);
  await clear(root, "redo");
  return { result, base: await cutBase(root) };
}

interface SrtLines {
  srt: SrtState;
  lines: Cue[];
}

/** Move every version's lines with what an edit moved, in place; the lines that went with removed picture. */
async function followInto(
  root: string,
  files: SrtLines[],
  before: Timeline,
  after: Timeline | null,
  languages: Map<string, Array<string | null>>,
) {
  if (!after) return [];
  const speech = cutSpeech(await scanProject(root), before);
  return files.flatMap((file) => {
    const moved = followEdit(file.lines, { before, after, languages: languages.get(file.srt.path) ?? [null], speech });
    // An .srt keeps at least one line: one with none does not read.
    if (!moved.lines.length) return [];
    file.lines = moved.lines;
    return moved.removed.map((line) => ({ path: file.srt.path, ...line }));
  });
}

/**
 * Time one version's lines from what the cut says: each line whose words are
 * found in its speech, in order, goes where a transcript heard them. Speech
 * that was never transcribed only brings back a line that shows while its
 * words are not said. Lines whose words are not found stay.
 */
export async function retimeSubtitles(root: string, projectId: string, language: string | undefined, base?: string) {
  return editCut(root, projectId, { base }, async (cut, ctx) => {
    const tag = cutLanguage(cut, language);
    const given = versionSubtitles(cut, tag);
    const entry = subtitlesOf(given);
    if (!entry)
      throw Object.assign(new Error("The cut has no subtitles to time. Write them with export_srt({cut: true, use_in_cut: true})."), {
        status: 400,
      });
    const lines = ctx.srt(entry.path);
    const timeline = await resolveCut(root, { cut, exists: true }, { language: tag, settled: true });
    const said = whenSaid(lines, await cutSpokenUnits(root, await scanProject(root), timeline));
    if (!said)
      throw Object.assign(
        new Error(
          `${entry.path} is not the words this cut speaks (a translation, or speech whose words are not known), so there is nothing to time it from.`,
        ),
        { status: 400 },
      );
    const moved: Array<{ index: number; text: string; from_s: number; to_s: number; measured: boolean }> = [];
    const frames = (seconds: number) => Math.round(seconds * FILM_FPS) / FILM_FPS;
    for (const [place, line] of said.entries()) {
      const cue = lines[line.index];
      if (!line.measured && cue.start < line.to && cue.end > line.from) continue;
      const next = said[place + 1];
      const start = frames(line.from);
      const end = frames(Math.max(line.to, Math.min(line.from + SHORTEST_SUBTITLE_S, next?.from ?? Infinity)));
      if (!(end > start)) continue;
      if (Math.abs(cue.start - start) < 1e-3 && Math.abs(cue.end - end) < 1e-3) continue;
      moved.push({ index: line.index, text: cue.text, from_s: cue.start, to_s: start, measured: line.measured });
      cue.start = start;
      cue.end = end;
    }
    // These lines are timed on the takes playing now, so get_cut stops naming the retake.
    const measured = new Set(said.filter((line) => line.measured).flatMap((line) => line.sources));
    const timed_on = { ...entry.timed_on };
    for (const item of timeline.items) if (item.path && item.item_id && measured.has(item.item_id)) timed_on[item.item_id] = item.path;
    if (Object.keys(timed_on).length)
      setVersionSubtitles(cut, tag, { ...(typeof given === "object" && given ? given : { path: entry.path }), timed_on });
    const found = new Set(said.map((line) => line.index));
    return {
      path: entry.path,
      lines: lines.length,
      retimed: moved,
      measured_lines: said.filter((line) => line.measured).length,
      not_said: lines.flatMap((line, index) => (found.has(index) ? [] : [{ index, text: line.text }])),
    };
  });
}

/**
 * Change the lines of the .srt cut.json names as its subtitles, under the same
 * `base` rule and undo history as cut.json: `change` gets the file's lines in
 * order and edits them in place; the result must still be valid SRT on the
 * film's clock. `language` names another version's .srt. The file is
 * rewritten atomically; cut.json is not touched.
 */
export async function editSubtitleLines<T>(
  root: string,
  projectId: string,
  base: string | undefined,
  change: (lines: Cue[]) => T,
  language?: string,
): Promise<{ result: T; base: string }> {
  return serially(root, async () => {
    const found = await readState(root);
    const current = stateHash(found);
    if (base !== undefined && base !== current) {
      throw Object.assign(
        new Error(`cut.json or its subtitles changed since they were read (now ${current}). Read the cut again and redo the edit on it.`),
        { status: 409, base: current },
      );
    }
    const state = await settledState(root, projectId, found);
    const cut = parse(state.text);
    const named = subtitlesOf(versionSubtitles(cut, cutLanguage(cut, language)))?.path;
    const srt = srtsOf(state).find((entry) => entry.path === named);
    if (!srt)
      throw Object.assign(
        new Error(
          `The cut has no ${language ? `${language} ` : ""}subtitles to edit. Set an .srt with set_subtitles, or write one with export_srt({cut: true, use_in_cut: true}).`,
        ),
        { status: 400 },
      );
    let lines: Cue[];
    try {
      lines = parseSrt(srt.text);
    } catch (error) {
      throw Object.assign(new Error(`${srt.path}: ${(error as Error).message}`), { status: 400 });
    }
    const result = change(lines);
    for (const [index, line] of lines.entries()) {
      if (!(line.start >= 0 && line.end > line.start))
        throw Object.assign(new Error(`Line ${index + 1} must end after it starts, from 0 s.`), { status: 400 });
      if (!line.text.trim()) throw Object.assign(new Error(`Line ${index + 1} has no text.`), { status: 400 });
    }
    lines.sort((a, b) => a.start - b.start || a.end - b.end);
    writeTextAtomicSync(await resolveProjectPath(root, srt.path), srtText(lines));
    editProject(projectId).changed();
    await keepLengths(root);
    await push(root, "undo", state);
    await clear(root, "redo");
    return { result, base: await cutBase(root) };
  });
}

/**
 * Step cut.json back to before the last edit (`undo`) or forward again
 * (`redo`). Only edits made through the cut's ops are recorded; a hand edit in
 * between is itself kept on the other stack, so stepping back over it is undoable too.
 */
export async function stepCut(root: string, projectId: string, direction: "undo" | "redo", base?: string) {
  return serially(root, () => stepCutNow(root, projectId, direction, base));
}

async function stepCutNow(root: string, projectId: string, direction: "undo" | "redo", base?: string) {
  const found = await readState(root);
  if (base !== undefined && base !== stateHash(found)) {
    throw Object.assign(new Error(`cut.json changed since it was read (now ${stateHash(found)}). Read the cut again first.`), {
      status: 409,
      base: stateHash(found),
    });
  }
  const step = await peek(root, direction);
  if (!step) throw Object.assign(new Error(direction === "undo" ? "Nothing to undo." : "Nothing to redo."), { status: 409 });
  const { snapshot, file } = step;
  const cut = parse(snapshot.text);
  // A snapshot may play a take deleted since. A cut that does not read stops every other edit, so it is refused and kept.
  try {
    await resolveCut(root, { cut, exists: snapshot.text !== null }, { all: true, settled: true });
  } catch (error) {
    throw Object.assign(
      new Error(
        `The ${direction === "undo" ? "earlier" : "later"} cut plays something the project no longer has, so ${direction} changed nothing. ${(error as Error).message}`,
      ),
      { status: 409 },
    );
  }
  const now = await settledState(root, projectId, found);
  // What is there now goes on the other stack, every subtitle file the snapshot restores included.
  const restored = srtsOf(snapshot);
  const held = srtsOf(now);
  for (const { path: relative } of restored) {
    if (held.some((entry) => entry.path === relative)) continue;
    const text = await resolveProjectPath(root, relative)
      .then(readTextSync)
      .catch(() => null);
    if (text !== null) held.push({ path: relative, text });
  }
  const current: CutState = {
    text: now.text,
    ...(now.lengths ? { lengths: now.lengths } : {}),
    ...(held.length ? { srt: held[0] } : {}),
    ...(held.length > 1 ? { more: held.slice(1) } : {}),
  };
  // A cut that did not exist before the first edit comes back as an empty one, which reads as the default cut.
  write(projectId, cut);
  await rm(file, { force: true });
  for (const srt of restored) writeTextAtomicSync(await resolveProjectPath(root, srt.path), srt.text);
  // The step's times stand on the takes it was made with: a take that changed length since still moves what comes after it.
  const { cut: back } = await readCut(root);
  const { fingerprint, lengths } = await settleCut(root, back, await scanProject(root));
  await keepTakeLengths(root, fingerprint, { ...lengths, ...snapshot.lengths }).catch(() => undefined);
  await push(root, direction === "undo" ? "redo" : "undo", current);
  return { base: await cutBase(root) };
}

/** How many steps undo and redo can take. */
export async function cutHistory(root: string) {
  return { undo: (await history(root, "undo")).names.length, redo: (await history(root, "redo")).names.length };
}

// The Assembly view's own edits, as they were before the editor: cues, scenes and subtitles.

const at01 = (seconds: number) => Math.round(seconds * 10) / 10;

type CueFields = {
  start_s?: number;
  in_s?: number | null;
  duration_s?: number | null;
  gain_db?: number | null;
  fade_in_s?: number | null;
  fade_out_s?: number | null;
  note?: string | null;
  voice?: "original" | "clean" | "effects" | null;
  text?: string | null;
  language?: string | null;
};

/** A clip may play its clean voice (or its effects) only once one exists; the refusal names the op that makes it. */
export async function requireCleanVersion(root: string, relative: string, voice: "clean" | "effects" = "clean") {
  if ((voice === "clean" ? cleanVersions : effectsVersions)(await scanProject(root)).has(relative)) return;
  throw Object.assign(
    new Error(`${relative} has no ${voice} version yet. Make one with enhance_voice({media: "${relative}"}), then set voice "${voice}".`),
    { status: 400 },
  );
}

/**
 * The film's grade, or the grade of picture items (stills and takes; a title
 * card is never graded). null removes it. A .cube look must be one the
 * project holds and that reads.
 */
export async function setGrade(root: string, projectId: string, input: { item_ids?: string[]; grade: CutGrade | null }, base?: string) {
  if (input.grade?.look && !findLook(input.grade.look)) {
    throw Object.assign(new Error(`No built-in look ${input.grade.look}; get_cut lists them as looks.`), { status: 400 });
  }
  if (input.grade?.lut) {
    let text: string;
    try {
      text = await readFile(await resolveProjectPath(root, input.grade.lut), "utf8");
    } catch {
      throw Object.assign(new Error(`${input.grade.lut} is not a file in this project.`), { status: 400 });
    }
    try {
      parseCube(text);
    } catch (error) {
      throw Object.assign(new Error(`${input.grade.lut}: ${(error as Error).message}`), { status: 400 });
    }
  }
  const grade = input.grade && Object.keys(input.grade).length ? input.grade : null;
  return editCut(root, projectId, { base, needsEdit: !!input.item_ids?.length }, (cut) => {
    if (!input.item_ids?.length) {
      if (grade) cut.grade = grade;
      else delete cut.grade;
      return { film: true, grade };
    }
    for (const itemId of input.item_ids) {
      const item = cut.edit!.find((entry) => (entry as { id?: string }).id === itemId) as Record<string, unknown> | undefined;
      if (!item) throw Object.assign(new Error(`Item ${itemId} is not in the cut.`), { status: 404 });
      if ("title" in item) throw Object.assign(new Error("A title card is never graded."), { status: 400 });
      if (grade) item.grade = grade;
      else delete item.grade;
    }
    return { item_ids: input.item_ids, grade };
  });
}

/**
 * The film's camera finish, or picture items' own in its place (a title card
 * never gets one). An item's null preset turns the film's off for it; null
 * removes the film's, or an item's own so it takes the film's again.
 */
export async function setCamera(root: string, projectId: string, input: { item_ids?: string[]; camera: CutCamera | null }, base?: string) {
  if (input.camera?.preset && !findCamera(input.camera.preset)) {
    throw Object.assign(new Error(`No camera finish ${input.camera.preset}; get_cut lists them as cameras.`), { status: 400 });
  }
  if (input.camera?.preset === null && !input.item_ids?.length) {
    throw Object.assign(new Error("The film's camera finish is removed with camera null; a null preset turns it off for named items."), {
      status: 400,
    });
  }
  // Full strength is the default, so it is left out of the file.
  const camera: CutCamera | null = input.camera
    ? {
        preset: input.camera.preset,
        ...(input.camera.strength !== undefined && input.camera.strength !== 1 ? { strength: input.camera.strength } : {}),
      }
    : null;
  return editCut(root, projectId, { base, needsEdit: !!input.item_ids?.length }, (cut) => {
    if (!input.item_ids?.length) {
      if (camera) cut.camera = camera;
      else delete cut.camera;
      return { film: true, camera };
    }
    for (const itemId of input.item_ids) {
      const item = cut.edit!.find((entry) => (entry as { id?: string }).id === itemId) as Record<string, unknown> | undefined;
      if (!item) throw Object.assign(new Error(`Item ${itemId} is not in the cut.`), { status: 404 });
      if ("title" in item) throw Object.assign(new Error("A title card never gets a camera finish."), { status: 400 });
      if (camera) item.camera = camera;
      else delete item.camera;
    }
    return { item_ids: input.item_ids, camera };
  });
}

/**
 * Grades shot matching chose, one per item (null clears a matched grade), as
 * one edit, so a single undo takes the whole match back.
 */
export async function setMatchedGrades(
  root: string,
  projectId: string,
  grades: Array<{ item_id: string; grade: CutGrade | null }>,
  base?: string,
) {
  return editCut(root, projectId, { base, needsEdit: true }, (cut) => {
    for (const { item_id, grade } of grades) {
      const item = cut.edit!.find((entry) => (entry as { id?: string }).id === item_id) as Record<string, unknown> | undefined;
      if (!item || "title" in item) continue;
      if (grade) item.grade = grade;
      else delete item.grade;
    }
    return grades;
  });
}

/**
 * The cut's mix: its loudness in LUFS, and bus trims in dB. A field set to
 * null goes back to its default (the default profile's loudness, no trim).
 */
export async function setMix(
  root: string,
  projectId: string,
  input: { lufs?: number | null; buses?: Partial<Record<"dialogue" | "narration" | "effects" | "music", number | null>> },
  base?: string,
) {
  return editCut(root, projectId, { base }, (cut) => {
    const mix: Record<string, unknown> = { ...(cut.mix ?? {}) };
    if (input.lufs === null) delete mix.lufs;
    else if (input.lufs !== undefined) mix.lufs = input.lufs;
    if (input.buses) {
      const buses: Record<string, number> = { ...(cut.mix?.buses ?? {}) } as Record<string, number>;
      for (const [bus, value] of Object.entries(input.buses)) {
        if (value === null) delete buses[bus];
        else if (value !== undefined) buses[bus] = value;
      }
      if (Object.keys(buses).length) mix.buses = buses;
      else delete mix.buses;
    }
    if (Object.keys(mix).length) cut.mix = mix as CutMix;
    else delete cut.mix;
    return cut.mix ?? {};
  });
}

/** Change a cue's start, where it starts in its file, its level or fades, or its note. null returns a field to its kind's rule. */
export async function updateCue(root: string, projectId: string, cueId: string, fields: CueFields, base?: string) {
  checkCueStart(fields);
  return editCut(root, projectId, { base }, (cut) => applyCueFields(root, cut, cueId, fields));
}

/**
 * Change several cues in one edit and one undo step. Every entry is checked
 * as update_cue checks it; one that is refused refuses the whole edit, naming
 * its cue, and nothing is written.
 */
export async function updateCues(root: string, projectId: string, entries: Array<{ cue_id: string; fields: CueFields }>, base?: string) {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.cue_id))
      throw Object.assign(new Error(`Cue ${entry.cue_id} is named twice; give each cue once, with all its fields.`), { status: 400 });
    seen.add(entry.cue_id);
    checkCueStart(entry.fields, entry.cue_id);
  }
  return editCut(root, projectId, { base }, async (cut) => {
    const changed: CutCue[] = [];
    for (const entry of entries) {
      try {
        changed.push({ ...(await applyCueFields(root, cut, entry.cue_id, entry.fields)) });
      } catch (error) {
        throw Object.assign(new Error(`Cue ${entry.cue_id}: ${(error as Error).message} Nothing was changed.`), {
          status: (error as { status?: number }).status ?? 400,
        });
      }
    }
    return changed;
  });
}

function checkCueStart(fields: CueFields, cueId?: string) {
  if (fields.start_s !== undefined && !(Number.isFinite(fields.start_s) && fields.start_s >= 0))
    throw Object.assign(new Error(`${cueId ? `Cue ${cueId}: ` : ""}Start must be 0 s or later.`), { status: 400 });
}

async function applyCueFields(root: string, cut: CutFile, cueId: string, fields: CueFields): Promise<CutCue> {
  const cue = cut.cues.find((entry) => entry.id === cueId) as Record<string, unknown> | undefined;
  if (!cue) throw Object.assign(new Error("Cue not found in cut.json."), { status: 404 });
  if (fields.voice === "clean" || fields.voice === "effects") await requireCleanVersion(root, String(cue.path), fields.voice);
  if (fields.language) cutLanguage(cut, fields.language);
  if (fields.text && cue.kind !== "narration") throw Object.assign(new Error("Only a narration cue carries text."), { status: 400 });
  for (const key of ["start_s", "in_s", "duration_s", "gain_db", "fade_in_s", "fade_out_s", "note", "voice", "text", "language"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    if (value === null || ((key === "note" || key === "text") && !String(value).trim()) || (key === "voice" && value === "original"))
      delete cue[key];
    else
      cue[key] =
        key === "start_s" || key === "duration_s" ? at01(value as number) : key === "note" || key === "text" ? String(value).trim() : value;
  }
  return cue as CutCue;
}

/**
 * Leave a whole scene out of the cut, or bring it back. Only cut.json changes:
 * the scene, its shots and takes stay as they are.
 */
export async function setSceneSkipped(root: string, projectId: string, sceneId: string, skip: boolean, base?: string) {
  const scan = await scanProject(root);
  if (!scan.scenes.some((scene) => scene.data.id === sceneId))
    throw Object.assign(new Error("Scene not found in this project."), { status: 404 });
  return (
    await editCut(root, projectId, { base }, (cut) => {
      const rest = cut.skip_scenes.filter((id) => id !== sceneId);
      cut.skip_scenes = skip ? [...rest, sceneId] : rest;
      return { scene_id: sceneId, skipped: skip };
    })
  ).result;
}

/**
 * Lay a project audio file over the cut at a film time. The file must be
 * audio in this project; nothing is copied or generated.
 */
export async function addCue(
  root: string,
  projectId: string,
  input: { kind: CutCue["kind"]; path: string; start_s: number; note?: string; language?: string },
  base?: string,
) {
  if (!Number.isFinite(input.start_s) || input.start_s < 0) throw Object.assign(new Error("Start must be 0 s or later."), { status: 400 });
  try {
    await mediaLength(root, input.path, "audio");
  } catch {
    throw Object.assign(new Error(`${input.path} is not an audio file in this project.`), { status: 400 });
  }
  return (
    await editCut(root, projectId, { base }, (cut) => {
      if (input.language) cutLanguage(cut, input.language);
      const cue: CutCue = {
        id: randomUUID(),
        kind: input.kind,
        path: input.path,
        start_s: at01(input.start_s),
        ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        ...(input.language ? { language: input.language } : {}),
      };
      cut.cues = [...cut.cues, cue];
      return cue;
    })
  ).result;
}

export interface NarrationRequest {
  /** A narration cue already in the cut, to move. */
  cue_id?: string;
  /** Or a project audio file, to lay as a new narration cue. */
  path?: string;
  /** Where it belongs: the start of a picture item, of a shot's first item, or a film time. */
  item_id?: string;
  shot_id?: string;
  from_s?: number;
  note?: string;
  /** For a new cue, the one language whose version plays it. */
  language?: string;
}

/**
 * Give narration cues their start times: each goes at the first place at or
 * after where it belongs (its item or shot's start, `from_s`, else where it
 * is now) that keeps NARRATION_CLEARANCE_S from every shot with a spoken line
 * and from other narration it is heard with (another language's never plays
 * beside it), in the order given. Without `cues`, every
 * narration cue is settled again from where it is, in film order, which is
 * the call to make after the picture changed. A cue with no room before the
 * film ends is reported and left as it was; nothing else in the cut moves.
 * A cue moved past where it belongs also names the latest clear start before
 * it (`clear_before_s`), and with `max_move_s` a cue that would move further
 * than that is listed in unplaced with both places, and left as it was.
 */
export async function placeNarration(
  root: string,
  projectId: string,
  input: { cues?: NarrationRequest[]; max_move_s?: number },
  base?: string,
) {
  const refuse = (status: number, message: string) => Object.assign(new Error(message), { status });
  // Cue starts are kept to 0.1 s; a start is rounded up so it never lands inside the clearance.
  const up = (seconds: number) => Math.round(Math.ceil(seconds * 10 - 1e-6)) / 10;
  const down = (seconds: number) => Math.round(Math.floor(seconds * 10 + 1e-6)) / 10;
  const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;
  return editCut(root, projectId, { base }, async (cut, ctx) => {
    const timeline = await ctx.timeline();
    const narration = cut.cues.filter((cue) => cue.kind === "narration").sort((x, y) => x.start_s - y.start_s);
    const requests: NarrationRequest[] = input.cues?.length ? input.cues : narration.map((cue) => ({ cue_id: cue.id }));
    if (!requests.length) throw refuse(400, "The cut has no narration cues. Name files to lay with cues: [{path, shot_id}].");
    const length = async (cue: Pick<CutCue, "path" | "in_s" | "duration_s">) => {
      const file = await mediaLength(root, cue.path, "audio").catch(() => {
        throw refuse(400, `${cue.path} is not an audio file in this project.`);
      });
      return Math.min((file ?? 0) - (cue.in_s ?? 0), cue.duration_s ?? Infinity);
    };
    const moving = new Set(requests.flatMap((request) => (request.cue_id ? [request.cue_id] : [])));
    if (moving.size !== requests.filter((request) => request.cue_id).length) throw refuse(400, "A cue is named twice.");
    const taken: Array<{ from: number; to: number; language?: string }> = spokenItems(timeline, await scanProject(root)).map((item) => ({
      from: item.start_s - NARRATION_CLEARANCE_S,
      to: item.start_s + item.duration_s + NARRATION_CLEARANCE_S,
    }));
    const hold = (cue: Pick<CutCue, "language">, start: number, seconds: number) =>
      taken.push({ from: start - NARRATION_CLEARANCE_S, to: start + seconds + NARRATION_CLEARANCE_S, language: cue.language });
    for (const cue of narration) if (!moving.has(cue.id)) hold(cue, cue.start_s, await length(cue));

    const placed: Array<{
      cue_id: string;
      path: string;
      start_s: number;
      end_s: number;
      wanted_s: number;
      moved_s: number;
      clear_before_s?: number | null;
      over: string[];
    }> = [];
    const unplaced: Array<{ cue_id?: string; path: string; reason: string; clear_after_s?: number; clear_before_s?: number | null }> = [];
    for (const request of requests) {
      if (!request.cue_id === !request.path)
        throw refuse(400, "Each cue names cue_id (a narration cue in the cut) or path (a file to lay), not both.");
      const existing = request.cue_id ? cut.cues.find((cue) => cue.id === request.cue_id) : undefined;
      if (request.cue_id && !existing) throw refuse(404, `Cue ${request.cue_id} is not in the cut.`);
      if (existing && existing.kind !== "narration") throw refuse(400, `Cue ${existing.id} is ${existing.kind}, not narration.`);
      if ([request.item_id, request.shot_id, request.from_s].filter((value) => value !== undefined).length > 1)
        throw refuse(400, "Name one of item_id, shot_id or from_s.");
      let wanted: number;
      if (request.item_id !== undefined || request.shot_id !== undefined) {
        const item = timeline.items.find((entry) =>
          request.item_id !== undefined ? entry.item_id === request.item_id : entry.shot_id === request.shot_id,
        );
        if (!item)
          throw refuse(404, `${request.item_id !== undefined ? `Item ${request.item_id}` : `Shot ${request.shot_id}`} is not on the film.`);
        wanted = item.start_s;
      } else if (request.from_s !== undefined) wanted = request.from_s;
      else if (existing) wanted = existing.start_s;
      else throw refuse(400, `${request.path}: say where it belongs with shot_id, item_id or from_s.`);
      if (request.language && existing) throw refuse(400, "language is for a new cue; change one in the cut with update_cue.");
      if (request.language) cutLanguage(cut, request.language);
      const cue: CutCue = existing ?? {
        id: randomUUID(),
        kind: "narration",
        path: request.path!,
        start_s: 0,
        ...(request.language ? { language: request.language } : {}),
      };
      if (request.note?.trim()) cue.note = request.note.trim();
      const seconds = await length(cue);
      if (!(seconds > 0)) {
        unplaced.push({ cue_id: existing?.id, path: cue.path, reason: "It would play for no time." });
        continue;
      }
      let start = up(Math.max(0, wanted));
      const blocks = (entry: { from: number; to: number; language?: string }) =>
        heardTogether(cue, entry) && start < entry.to - 1e-6 && start + seconds > entry.from + 1e-6;
      for (let blocker = taken.find(blocks); blocker; blocker = taken.find(blocks)) start = up(blocker.to);
      // The latest clear start before where it belongs, for a cue that had to move: a near miss is often a nudge earlier.
      let before: number | null = null;
      if (start > up(Math.max(0, wanted)) + 1e-6) {
        let earlier = down(Math.max(0, wanted) - 0.1);
        const blocksAt = (entry: { from: number; to: number; language?: string }) =>
          heardTogether(cue, entry) && earlier < entry.to - 1e-6 && earlier + seconds > entry.from + 1e-6;
        for (let blocker = taken.find(blocksAt); blocker && earlier >= 0; blocker = taken.find(blocksAt))
          earlier = down(blocker.from - seconds);
        before = earlier >= 0 ? earlier : null;
      }
      if (input.max_move_s !== undefined && start - wanted > input.max_move_s + 1e-6) {
        unplaced.push({
          cue_id: existing?.id,
          path: cue.path,
          reason: `The first clear place from ${wanted.toFixed(1)} s is at ${start.toFixed(1)} s, ${(start - wanted).toFixed(1)} s later, past max_move_s ${input.max_move_s}.${before !== null ? ` The latest clear start before it is ${before.toFixed(1)} s (from_s).` : " No clear start comes before it."}`,
          clear_after_s: start,
          clear_before_s: before,
        });
        if (existing) hold(existing, existing.start_s, seconds);
        continue;
      }
      if (start + seconds > timeline.total_s + 1e-6) {
        unplaced.push({
          cue_id: existing?.id,
          path: cue.path,
          reason: `It is ${seconds.toFixed(1)} s long and the first clear place from ${wanted.toFixed(1)} s is at ${start.toFixed(1)} s, which runs past the film's end at ${timeline.total_s.toFixed(1)} s.`,
        });
        if (existing) hold(existing, existing.start_s, seconds);
        continue;
      }
      cue.start_s = start;
      if (!existing) cut.cues = [...cut.cues, cue];
      hold(cue, start, seconds);
      placed.push({
        cue_id: cue.id,
        path: cue.path,
        start_s: start,
        end_s: ms(start + seconds),
        wanted_s: ms(wanted),
        moved_s: ms(start - wanted),
        ...(start > up(Math.max(0, wanted)) + 1e-6 ? { clear_before_s: before } : {}),
        over: timeline.items
          .filter((item) => start < item.start_s + item.duration_s && start + seconds > item.start_s)
          .map((item) => item.label),
      });
    }
    return { placed, unplaced };
  });
}

/** Take a cue out of cut.json. Its audio file stays where it is. */
export async function removeCue(root: string, projectId: string, cueId: string, base?: string) {
  return (
    await editCut(root, projectId, { base }, (cut) => {
      if (!cut.cues.some((entry) => entry.id === cueId)) throw Object.assign(new Error("Cue not found in cut.json."), { status: 404 });
      cut.cues = cut.cues.filter((entry) => entry.id !== cueId);
      return { removed: cueId };
    })
  ).result;
}

/** Put one version's subtitles in the cut, or take them off with null. */
function setVersionSubtitles(cut: CutFile, language: string | null, value: CutSubtitles | null) {
  const holder: { subtitles?: CutSubtitles | null } =
    language && language !== cut.language ? cut.versions!.find((version) => version.language === language)! : cut;
  if (value === null) delete holder.subtitles;
  else holder.subtitles = value;
}

/**
 * The film's languages, the main one first. Each version keeps its subtitles,
 * and subtitles set before the film named a language become the main one's. A
 * language whose cues or subtitles are still in the cut is never dropped.
 */
export async function setLanguages(root: string, projectId: string, languages: string[], base?: string) {
  return editCut(root, projectId, { base }, (cut) => {
    if (new Set(languages).size !== languages.length) throw Object.assign(new Error("A language is named twice."), { status: 400 });
    const before = cutLanguages(cut);
    const subtitles = new Map(before.map((language) => [language, versionSubtitles(cut, language)]));
    for (const language of before.filter((entry) => !languages.includes(entry))) {
      const cues = cut.cues.filter((cue) => cue.language === language).length;
      // With no language left, the main version's subtitles are the film's own again.
      const kept = subtitles.get(language) && (languages.length || language !== before[0]);
      if (cues || kept)
        throw Object.assign(
          new Error(
            `${language} still has ${[cues ? `${cues} cue${cues === 1 ? "" : "s"}` : "", kept ? "subtitles" : ""].filter(Boolean).join(" and ")} in the cut. Remove them, or move its cues with update_cue, first.`,
          ),
          { status: 409 },
        );
    }
    const main = before.length ? (subtitles.get(languages[0] ?? before[0]) ?? null) : (cut.subtitles ?? null);
    if (main === null) delete cut.subtitles;
    else cut.subtitles = main;
    if (languages.length) cut.language = languages[0];
    else delete cut.language;
    if (languages.length > 1) {
      cut.versions = languages
        .slice(1)
        .map((language) => ({ language, ...(subtitles.get(language) ? { subtitles: subtitles.get(language)! } : {}) }));
    } else delete cut.versions;
    return { languages };
  });
}

/**
 * Lay an .srt from the project over the cut as its subtitles, or take them off
 * with null. The file must read as SRT; it is named, never copied or changed.
 */
export async function setSubtitles(
  root: string,
  projectId: string,
  relative: string | null | undefined,
  base?: string,
  options: {
    style?: SubtitleStyle | null;
    burn?: boolean | null;
    soft?: boolean | null;
    timed_on?: Record<string, string>;
    language?: string;
  } = {},
) {
  if (relative) {
    if (!/\.srt$/i.test(relative)) throw Object.assign(new Error("Subtitles must be an .srt file."), { status: 400 });
    await readSrt(root, relative);
  }
  return (
    await editCut(root, projectId, { base }, (cut) => {
      const language = cutLanguage(cut, options.language);
      const given = versionSubtitles(cut, language);
      if (relative === null) {
        setVersionSubtitles(cut, language, null);
        return { subtitles: null };
      }
      const now = subtitlesOf(given);
      const path = relative ?? now?.path;
      if (!path) throw Object.assign(new Error("The cut has no subtitles yet: name an .srt with path."), { status: 400 });
      // Style, burn and soft are kept unless given; null returns one to its default. Only the path left means the plain form.
      const previous = typeof given === "object" && given ? given : {};
      const entry: Record<string, unknown> = { ...previous, path };
      // What the lines were timed on belongs to the file it was recorded for.
      if (options.timed_on) entry.timed_on = options.timed_on;
      else if (relative && relative !== now?.path) delete entry.timed_on;
      for (const key of ["style", "burn", "soft"] as const) {
        const value = options[key];
        if (value === null) delete entry[key];
        else if (value !== undefined) entry[key] = value;
      }
      if (entry.style && !Object.keys(entry.style as object).length) delete entry.style;
      const subtitles = Object.keys(entry).length === 1 ? path : (entry as CutSubtitles);
      setVersionSubtitles(cut, language, subtitles);
      return { subtitles };
    })
  ).result;
}

/**
 * Write an uploaded .srt into the project's subtitles/ folder under the next
 * free name, never over a file, and lay it over the cut.
 */
export async function addSubtitleFile(root: string, projectId: string, name: string, text: string, language?: string) {
  try {
    if (!parseSrt(text).length) throw new Error("It has no subtitles in it.");
  } catch (error) {
    throw Object.assign(new Error(`${name}: ${(error as Error).message}`), { status: 400 });
  }
  const stem =
    (name.split(/[\\/]/).pop() ?? "")
      .replace(/\.srt$/i, "")
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
      .trim() || "subtitles";
  // Refused before the file is written when the cut has no such version.
  if (language) cutLanguage((await readCut(root)).cut, language);
  const relative = await writeUnderFreeName(root, "subtitles", stem, "srt", text);
  await setSubtitles(root, projectId, relative, undefined, { language });
  return { subtitles: relative };
}
