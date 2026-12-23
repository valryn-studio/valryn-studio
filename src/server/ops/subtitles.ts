import { z } from "zod";
import { defineOp, opError } from "./define";
import { editSubtitleLines, retimeSubtitles } from "../project-fs/cut-edit";
import { FILM_FPS } from "../project-fs/film-fps";
import type { Cue } from "../project-fs/media-helpers";
import { base, version } from "./cut";

/*
  The cut's subtitle lines, edited in the .srt cut.json names: retime, retext,
  split, merge, add and remove a line. Each op rewrites that file atomically
  under the cut's `base` and undo history. Lines are named by `index`, their
  place in the file, as get_cut lists them; times are film seconds, snapped
  to the frame like every other edit.
*/

const snap = (seconds: number) => Math.round(seconds * FILM_FPS) / FILM_FPS;
const index = z
  .number()
  .int()
  .min(0)
  .describe(
    "The line's place in the file, from 0: its index in get_cut's timeline.subtitles.lines, as a sync flag names it (assemble's plan only counts the lines).",
  );

function line(lines: Cue[], at: number): Cue {
  const found = lines[at];
  if (!found) throw opError(404, `The subtitles have no line ${at + 1}; they have ${lines.length}.`);
  return found;
}

const CJK = /[⺀-鿿豈-﫿＀-￯]/;
/** Two lines' words as one: joined with nothing between Chinese or Japanese, else with a space. */
function joinText(first: string, second: string): string {
  return CJK.test(first.slice(-1)) || CJK.test(second.slice(0, 1)) ? `${first}${second}` : `${first} ${second}`;
}

/** A line's words cut where the time falls, moved to the nearest pause (punctuation or a space) close by. */
export function splitText(text: string, fraction: number): [string, string] {
  const chars = [...text];
  const target = Math.round(chars.length * fraction);
  const reach = Math.max(1, Math.floor(chars.length / 4));
  for (let distance = 0; distance <= reach; distance++) {
    for (const at of [target + distance, target - distance]) {
      if (at <= 0 || at >= chars.length) continue;
      if (/[\s，。！？、；：,.!?;:]/.test(chars[at - 1])) return [chars.slice(0, at).join("").trim(), chars.slice(at).join("").trim()];
    }
  }
  return [chars.slice(0, target).join("").trim(), chars.slice(target).join("").trim()];
}

// U+FFFD is what a broken text encoding leaves behind (a shell sending UTF-8 as another code page); burned in, it shows as a box.
const lineText = z
  .string()
  .min(1)
  .refine(
    (text) => !text.includes(String.fromCharCode(0xfffd)),
    "contains U+FFFD, the mark of text that lost its encoding on the way here. Send it again as UTF-8.",
  );

const lineFields = { text: lineText.optional(), start_s: z.number().min(0).optional(), end_s: z.number().positive().optional() };

export const updateSubtitleLine = defineOp({
  name: "update_subtitle_line",
  description:
    "Change one line of the cut's subtitles in its .srt: its words (text; a new line inside it is a line break on screen) or its start_s and end_s on the film's clock. Lines are kept in time order. Name one line with index and its fields, or change many in one edit and one undo step with lines (up to 500, each an index with its own fields, every index as get_cut listed it before this call); one that is refused refuses them all, and nothing is written.",
  kind: "write",
  input: {
    index: index.optional(),
    ...lineFields,
    lines: z
      .array(z.object({ index, ...lineFields }).strict())
      .min(1)
      .max(500)
      .optional()
      .describe("Several lines, each with its own fields, changed in one edit, in place of index and fields."),
    language: version,
    base,
  },
  run: async ({ index: at, lines: entries, language, base: given, ...fields }, { project }) => {
    if ((at === undefined) === !entries) throw opError(400, "Name index with its fields, or lines, not both.");
    if (entries && Object.values(fields).some((value) => value !== undefined))
      throw opError(400, "With lines, give each line's fields in its own entry.");
    const changes = entries ?? [{ index: at!, ...fields }];
    if (new Set(changes.map((entry) => entry.index)).size !== changes.length)
      throw opError(400, "Name each line once, with all its fields.");
    const { result, base: next } = await editSubtitleLines(
      project.root,
      project.id,
      given,
      (lines) => {
        // Every line is found before any moves, so each index means the line get_cut listed there.
        const found = changes.map((entry) => ({ entry, cue: line(lines, entry.index) }));
        for (const { entry, cue } of found) {
          if (entry.text !== undefined) cue.text = entry.text.trim();
          if (entry.start_s !== undefined) cue.start = snap(entry.start_s);
          if (entry.end_s !== undefined) cue.end = snap(entry.end_s);
        }
        return found.map(({ cue }) => ({ ...cue }));
      },
      language,
    );
    return entries ? { lines: result, base: next } : { line: result[0], base: next };
  },
});

export const splitSubtitle = defineOp({
  name: "split_subtitle",
  description:
    "Split one line of the cut's subtitles in two at a film time inside it. Its words are cut in the same proportion, moved to the nearest punctuation or space close by; adjust either line with update_subtitle_line.",
  kind: "write",
  input: { index, at_s: z.number().min(0), language: version, base },
  run: async ({ index: at, at_s, language, base: given }, { project }) => {
    const { result, base: next } = await editSubtitleLines(
      project.root,
      project.id,
      given,
      (lines) => {
        const found = line(lines, at);
        const cut = snap(at_s);
        if (!(cut > found.start && cut < found.end))
          throw opError(400, `${at_s} s is not inside line ${at + 1} (${found.start.toFixed(2)} to ${found.end.toFixed(2)} s).`);
        const [before, after] = splitText(found.text, (cut - found.start) / (found.end - found.start));
        if (!before || !after) throw opError(400, `Line ${at + 1} is too short to split there.`);
        lines.splice(at, 1, { start: found.start, end: cut, text: before }, { start: cut, end: found.end, text: after });
        return [lines[at], lines[at + 1]];
      },
      language,
    );
    return { lines: result, base: next };
  },
});

export const mergeSubtitles = defineOp({
  name: "merge_subtitles",
  description:
    "Merge one line of the cut's subtitles with the line after it: one line from the first's start to the second's end, their words joined.",
  kind: "write",
  input: { index, language: version, base },
  run: async ({ index: at, language, base: given }, { project }) => {
    const { result, base: next } = await editSubtitleLines(
      project.root,
      project.id,
      given,
      (lines) => {
        const first = line(lines, at);
        const second = lines[at + 1];
        if (!second) throw opError(400, `Line ${at + 1} is the last; there is nothing after it to merge.`);
        const merged = { start: first.start, end: Math.max(first.end, second.end), text: joinText(first.text, second.text) };
        lines.splice(at, 2, merged);
        return merged;
      },
      language,
    );
    return { line: result, base: next };
  },
});

export const addSubtitleLine = defineOp({
  name: "add_subtitle_line",
  description: "Add a line to the cut's subtitles at a film time, in time order.",
  kind: "write",
  input: { start_s: z.number().min(0), end_s: z.number().positive(), text: lineText, language: version, base },
  run: async ({ start_s, end_s, text, language, base: given }, { project }) => {
    const { result, base: next } = await editSubtitleLines(
      project.root,
      project.id,
      given,
      (lines) => {
        const added = { start: snap(start_s), end: snap(end_s), text: text.trim() };
        lines.push(added);
        return added;
      },
      language,
    );
    return { line: result, base: next };
  },
});

export const retimeSubtitlesOp = defineOp({
  name: "retime_subtitles",
  description:
    "Time the lines of the cut's subtitles (the .srt cut.json names, the one get_cut and assemble use, returned as path; a newer file export_srt wrote without use_in_cut is not it) from what the cut says, keeping their words and breaks: each line whose words are found in the film's speech (a shot's dialogue, a narration or dialogue cue's text), in order, goes where its file's transcript heard them, so transcribe the takes and voice files first. Speech never transcribed only brings back a line that shows while its words are not said. Returns the lines moved, and not_said: lines whose words nothing says, left where they are. Refused for subtitles that are not the words spoken, such as a translation. One undo step.",
  kind: "write",
  input: { language: version, base },
  run: async ({ language, base: given }, { project }) => {
    const { result, base: next } = await retimeSubtitles(project.root, project.id, language, given);
    return { ...result, base: next };
  },
});

export const removeSubtitleLine = defineOp({
  name: "remove_subtitle_line",
  description: "Take one line out of the cut's subtitles.",
  kind: "write",
  input: { index, language: version, base },
  run: async ({ index: at, language, base: given }, { project }) => {
    const { result, base: next } = await editSubtitleLines(
      project.root,
      project.id,
      given,
      (lines) => {
        const removed = line(lines, at);
        lines.splice(at, 1);
        return removed;
      },
      language,
    );
    return { removed: result, base: next };
  },
});
