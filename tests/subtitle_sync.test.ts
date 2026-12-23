import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Voice against picture: script-to-Whisper alignment and cut-aware subtitles
  (export_srt), the beat sheet and snap_cuts, and the sync lint get_cut and
  qa_bundle report. The narration is the regression case from a real film:
  the script says "fifteen", Whisper heard "15", and the old export wrapped
  the whole 20 s clip by length, so a card ran two sentences together and
  ended on a dangling "For".
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { exportCutSrt, resolveCut, fitToCuts, splitAtCuts } = await import("../src/server/project-fs/cut");
const { parseSrt } = await import("../src/server/project-fs/media-helpers");
const { scanProject } = await import("../src/server/project-fs/scan");
const { syncReport, cueBeats } = await import("../src/server/project-fs/sync");
const { snapCutsOp, getBeatSheet } = await import("../src/server/ops/beats");
const { breakCue, danglingWord, sentences, splitAtUnit } = await import("../src/server/project-fs/subtitle-lines");
const { spokenUnits } = await import("../src/server/project-fs/subtitle-follow");
const { tokenWords, vadClock } = await import("../src/server/media/whisper");
const { buildTranscript, lineUnits } = await import("../src/server/media/transcript");

const run = promisify(execFile);

const PROMPT =
  "At fifteen he was washing dishes at a Denny's. At thirty he was back in a Denny's, in a booth this time, working out a graphics-chip company with two friends. For two decades he paid for a bet called CUDA, teaching graphics cards to do general math, while people asked him why. Then it turned out that AI is mostly math.";
// What Whisper heard in speech-81, on the file's clock.
const SEGMENTS = [
  { start_s: 0, end_s: 2.52, text: "At 15, he was washing dishes at a Denny's." },
  { start_s: 2.98, end_s: 6.04, text: "At 30, he was back in a Denny's, in a booth this time," },
  { start_s: 6.48, end_s: 9, text: "working out a graphics chip company with two friends." },
  { start_s: 9.7, end_s: 12.56, text: "For two decades, he paid for a bet called CUDA," },
  { start_s: 13.1, end_s: 15.5, text: "teaching graphics cards to do general math," },
  { start_s: 15.8, end_s: 17.2, text: "while people asked him why." },
  { start_s: 17.69, end_s: 20.55, text: "Then it turned out that AI is mostly math," },
];
/** The segments with word times as Whisper gives them: each word its share of the segment, a short pause after a comma. */
const withWords = SEGMENTS.map((segment) => {
  const words = segment.text.split(" ");
  const step = (segment.end_s - segment.start_s) / words.length;
  return {
    ...segment,
    words: words.map((word, index) => ({
      word,
      start_s: +(segment.start_s + index * step).toFixed(2),
      end_s: +(segment.start_s + (index + 1) * step - (/,$/.test(word) ? 0.25 : 0.03)).toFixed(2),
    })),
  };
});

describe("text", () => {
  test("a Latin full stop ends a sentence, but not inside a number or after an abbreviation", () => {
    expect(sentences(PROMPT).slice(0, 2)).toEqual([
      "At fifteen he was washing dishes at a Denny's.",
      "At thirty he was back in a Denny's, in a booth this time, working out a graphics-chip company with two friends.",
    ]);
    expect(sentences("Mr. Huang paid 3.5 billion. Then it grew!")).toEqual(["Mr. Huang paid 3.5 billion.", "Then it grew!"]);
    expect(sentences("天亮了。他走了。")).toEqual(["天亮了。", "他走了。"]);
  });

  test("a function word left at the end of a run is dangling; one with a mark after it is not", () => {
    expect(danglingWord("working out a graphics-chip company with two friends. For")).toBe("For");
    expect(danglingWord("dishes at a Denny's.")).toBeNull();
    expect(danglingWord("paid for a bet called the")).toBe("the");
    expect(danglingWord("and so on,")).toBeNull();
  });

  test("a text splits after a number of its spoken units, between words, marks kept before the break", () => {
    expect(splitAtUnit("At thirty he was back in a Denny's, in a booth", 8)).toEqual(["At thirty he was back in a Denny's,", "in a booth"]);
    expect(splitAtUnit("天亮了，他走了。", 3)).toEqual(["天亮了，", "他走了。"]);
  });

  test("whisper.cpp tokens become timed words: a leading space starts one, marks stay with the word before", () => {
    const tokens = [
      { text: " At", p: 1, offsets: { from: 0, to: 200 } },
      { text: " 15", p: 1, offsets: { from: 200, to: 600 } },
      { text: ",", p: 1, offsets: { from: 600, to: 600 } },
      { text: " brief", p: 1, offsets: { from: 700, to: 900 } },
      { text: "case", p: 1, offsets: { from: 900, to: 1300 } },
    ];
    expect(tokenWords(tokens, 0, 1.2)).toEqual([
      { word: "At", start_s: 0, end_s: 0.2 },
      { word: "15,", start_s: 0.2, end_s: 0.6 },
      { word: "briefcase", start_s: 0.7, end_s: 1.2 },
    ]);
    // A note's words are not speech; the rest keep their times in the transcript.
    const kept = buildTranscript(
      {
        language: "en",
        segments: [
          {
            start_s: 0,
            end_s: 2,
            text: "[Music] Hello there",
            words: [
              { word: "[Music]", start_s: 0, end_s: 0.5 },
              { word: "Hello", start_s: 1, end_s: 1.4 },
              { word: "there", start_s: 1.4, end_s: 2 },
            ],
          },
        ],
      },
      { provider: "local", model: "whisper" },
    );
    expect(kept.segments[0].words?.map((word) => word.word)).toEqual(["Hello", "there"]);
  });

  test("times on whisper.cpp's voice-only clock map back to the file's clock through the stretches it logs", () => {
    // As whisper-cli logged a real export: speech from 0.16 s, then from 3.27 s after a cut-out pause.
    const clock = vadClock(
      [
        "whisper_vad: vad_segment_info: orig_start: 0.16, orig_end: 2.91, vad_start: 0.00, vad_end: 2.75",
        "whisper_vad: vad_segment_info: orig_start: 3.27, orig_end: 5.69, vad_start: 2.95, vad_end: 5.37",
        "whisper_vad: vad_segment_info: orig_start: 42.72, orig_end: 44.09, vad_start: 39.07, vad_end: 40.44",
      ].join("\n"),
    )!;
    expect(clock(1)).toBeCloseTo(1.16, 5);
    expect(clock(3.05)).toBeCloseTo(3.37, 5);
    // "In 1993" was at 39.17 on the joined clock, said at 42.82 in the file.
    expect(clock(39.17)).toBeCloseTo(42.82, 5);
    // In the silence whisper-cli leaves between stretches, a time holds at its stretch's end.
    expect(clock(2.92)).toBeCloseTo(2.91 + 0.1, 5);
    expect(vadClock("whisper_vad: detected 0 speech segments")).toBeNull();
  });

  test("the script aligns to the words heard, its own spellings timed between the heard words around them", () => {
    const heard = withWords.map((segment) => ({
      start: segment.start_s,
      end: segment.end_s,
      text: segment.text,
      words: segment.words.map((word) => ({ start: word.start_s, end: word.end_s, text: word.word })),
    }));
    const units = spokenUnits(PROMPT, { start: 0, end: 20.6 }, heard, "n");
    expect(units).toHaveLength(lineUnits(PROMPT).length);
    expect(units.every((unit) => unit.measured)).toBe(true);
    const at = (word: string) => units[lineUnits(PROMPT).indexOf(word)];
    // "fifteen" was heard as "15": it is said between the heard "At" and "he" around it.
    expect(at("at").from).toBeCloseTo(withWords[0].words[0].start_s, 2);
    expect(at("fifteen").from).toBeCloseTo(withWords[0].words[0].end_s, 2);
    expect(at("fifteen").to).toBeCloseTo(withWords[0].words[2].start_s, 2);
    expect(at("thirty").from).toBeCloseTo(withWords[1].words[0].end_s, 2);
    expect(at("working").from).toBeCloseTo(6.48, 2);
    expect(units.at(-1)!.to).toBeCloseTo(20.55 - 0.25, 2);
  });

  test("cards are timed by their own words, and a card does not end on a function word", () => {
    const units = Array.from({ length: lineUnits(PROMPT).length }, (_, index) => ({ from: index * 0.3, to: index * 0.3 + 0.25 }));
    const cards = breakCue({ start: 0, end: 100, text: PROMPT }, 21, units);
    for (const card of cards) expect(danglingWord(card.text)).toBeNull();
    let next = 0;
    for (const card of cards) {
      const count = lineUnits(card.text).length;
      expect(card.start).toBeCloseTo(units[next].from, 6);
      expect(card.end).toBeCloseTo(units[next + count - 1].to, 6);
      next += count;
    }
  });

  test("a measured line splits at the word nearest a cut inside it, and card edges near a cut move onto it", () => {
    const text = "one two three four five six seven eight";
    const units = lineUnits(text).map((_, index) => ({ from: index, to: index + 0.8 }));
    const [first, second] = splitAtCuts({ start: 0, end: 7.8, text, units }, [4.1]);
    expect(first).toMatchObject({ text: "one two three four", start: 0, end: 3.8 });
    expect(second).toMatchObject({ text: "five six seven eight", start: 4, end: 7.8 });
    // A side shorter than a subtitle can stay up is not split off.
    const quick = lineUnits("one two three four five").map((_, index) => ({ from: index * 0.3, to: index * 0.3 + 0.25 }));
    expect(splitAtCuts({ start: 0, end: 1.45, text: "one two three four five", units: quick }, [0.7])).toHaveLength(1);
    const cards = fitToCuts(
      [
        { start: 0, end: 3.8, text: "a" },
        { start: 4, end: 7.8, text: "b" },
      ],
      [4.1],
    );
    expect(cards).toEqual([
      { start: 0, end: 4.1, text: "a" },
      { start: 4.1, end: 7.8, text: "b" },
    ]);
  });
});

describe("the cut", () => {
  let root: string;
  let projectId: string;
  const ids = {
    a: crypto.randomUUID(),
    b: crypto.randomUUID(),
    itemA: crypto.randomUUID(),
    itemB: crypto.randomUUID(),
    voice: crypto.randomUUID(),
    music: crypto.randomUUID(),
  };
  const speech = "cut/audio/speech-81.wav";

  beforeEach(async () => {
    db = new Database(":memory:");
    db.exec(getSchemaSql());
    root = await mkdtemp(join(tmpdir(), "valryn-sync-"));
    projectId = crypto.randomUUID();
    const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
    for (const folder of ["01-a", "02-b"]) await mkdir(join(shot(folder), "takes"), { recursive: true });
    await mkdir(join(root, "cut", "audio"), { recursive: true });
    await writeFile(
      join(root, "valryn.json"),
      JSON.stringify({
        format: 1,
        id: projectId,
        name: "Sync Film",
        aspect_ratio: "16:9",
        video_quality: "768p",
        image_quality: "1080p",
        style_preset: "cinematic",
      }),
    );
    await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
    await writeFile(join(shot("01-a"), "shot.json"), JSON.stringify({ id: ids.a, duration_s: 8, description: "Boy at sink" }));
    await writeFile(join(shot("02-b"), "shot.json"), JSON.stringify({ id: ids.b, duration_s: 10, description: "Booth" }));
    for (const [folder, seconds] of [
      ["01-a", 8],
      ["02-b", 16],
    ] as const) {
      await run("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=gray:s=160x90:r=24",
        "-t",
        String(seconds),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        join(shot(folder), "takes", "take-01.mp4"),
      ]);
    }
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=16000:cl=mono",
      "-t",
      "20.6",
      join(root, "cut", "audio", "speech-81.wav"),
    ]);
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=16000:cl=mono",
      "-t",
      "2",
      join(root, "cut", "audio", "music-01.wav"),
    ]);
    await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function film(segments: unknown[], options: { cutAt?: number; music?: number; driftedWords?: boolean } = {}) {
    await writeFile(
      join(root, "cut", "audio", "speech-81.json"),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "audio",
        role: "speech",
        origin: "valryn",
        created_at: new Date().toISOString(),
        prompt: PROMPT,
        transcript: {
          text: SEGMENTS.map((segment) => segment.text).join(" "),
          language: "en",
          has_speech: true,
          segments,
          non_speech_notes: [],
          ...(options.driftedWords ? {} : { words_on_file_clock: true }),
          provider: "local",
          model: "whisper-large-v3-turbo",
          created_at: new Date().toISOString(),
        },
      }),
    );
    // Like 01-boy-at-sink, the first shot runs past the end of "At thirty ... this time," before the cut to the booth.
    await writeFile(
      join(root, "cut.json"),
      JSON.stringify({
        edit: [
          { id: ids.itemA, shot: ids.a, out_s: options.cutAt ?? 5.5 },
          { id: ids.itemB, shot: ids.b },
        ],
        cues: [
          { id: ids.voice, kind: "narration", path: speech, start_s: 0 },
          ...(options.music !== undefined
            ? [{ id: ids.music, kind: "music", path: "cut/audio/music-01.wav", start_s: options.music }]
            : []),
        ],
      }),
    );
  }
  const ctx = () => ({ project: { root, id: projectId }, db }) as never;
  const call = <T extends { input: z.ZodRawShape; run: (input: never, context: never) => unknown }>(
    op: T,
    input: Record<string, unknown>,
  ) => op.run(z.object(op.input).parse(input) as never, ctx()) as Promise<any>;

  async function exported() {
    const made = await exportCutSrt(root, {});
    return parseSrt(await readFile(join(root, made.path), "utf8"));
  }

  for (const [name, segments] of [
    ["segment times only", SEGMENTS],
    ["word times", withWords],
  ] as const) {
    test(`speech-81 (${name}): a subtitle per sentence from the heard times, never across the cut, never ending on a dangling word`, async () => {
      await film(segments);
      const lines = await exported();
      // The first sentence is its own subtitle and ends where Whisper heard it end (99.94 s on the film, 2.52 s into the cue).
      expect(lines[0].text.replace(/\n/g, " ")).toBe("At fifteen he was washing dishes at a Denny's.");
      expect(lines[0].start).toBeCloseTo(0, 2);
      expect(lines[0].end).toBeCloseTo(name === "word times" ? withWords[0].words.at(-1)!.end_s : 2.52, 2);
      // "At thirty" starts the next subtitle, where it was heard.
      expect(lines[1].text.startsWith("At thirty")).toBe(true);
      expect(lines[1].start).toBeCloseTo(2.98, 2);
      for (const line of lines) {
        expect(danglingWord(line.text.replace(/\n/g, " "))).toBeNull();
        expect(line.start < 5.5 - 0.1 && line.end > 5.5 + 0.1).toBe(false);
        for (const row of line.text.split("\n")) expect(row.length).toBeLessThanOrEqual(42);
      }
      // "For two decades" opens a subtitle: it is never left at the end of the one before.
      expect(lines.some((line) => line.text.startsWith("For two decades"))).toBe(true);
      // A subtitle the cut at 5.5 s falls inside is split there; its edges sit on the cut.
      expect(lines.some((line) => Math.abs(line.end - 5.5) < 1e-3)).toBe(true);
      expect(lines.some((line) => Math.abs(line.start - 5.5) < 1e-3)).toBe(true);
    }, 60_000);
  }

  test("the sync lint names the cut inside a clause with its fix, and snap_cuts puts it on the beat in one call", async () => {
    await film(withWords, { music: 12 });
    const scan = await scanProject(root);
    const report = syncReport(await resolveCut(root), scan);
    expect(report.clean).toBe(false);
    expect(report.untranscribed).toEqual([]);
    expect(report.cuts).toHaveLength(1);
    const [flag] = report.cuts;
    // 5.5 s is inside "in a booth this time," (after the comma pause at "Denny's,"), 0.29 s before its last word ends.
    const timeEnds = withWords[1].words[12].end_s;
    expect(flag).toMatchObject({
      at_s: 5.5,
      item_id: ids.itemA,
      next_item_id: ids.itemB,
      cue_id: ids.voice,
      kinds: ["mid_sentence"],
      nearest_s: timeEnds,
    });
    expect(flag.offset_s).toBeCloseTo(timeEnds - 5.5, 3);
    expect(flag.said).toBe("in a booth this time,");
    expect(flag.fix).toEqual({ item_id: ids.itemA, cue_id: ids.voice, segment: 1, word: 12, edge: "end" });

    // The beat sheet lays each segment on the film, beside the items it plays over.
    const sheet = await call(getBeatSheet, {});
    expect(sheet.beats[0].segments.map((segment: { index: number; start_s: number }) => [segment.index, segment.start_s])).toEqual(
      SEGMENTS.map((segment, index) => [index, segment.start_s]),
    );
    expect(sheet.items[0]).toMatchObject({ item_id: ids.itemA, cut_s: 5.5 });
    expect(sheet.items[0].heard.map((entry: { segment: number }) => entry.segment)).toEqual([0, 1]);

    // Snap the cut to where "At thirty" is heard, a little before it, as the fix's segment start would.
    const snapped = await call(snapCutsOp, {
      cuts: [{ item_id: ids.itemA, cue_id: ids.voice, segment: 1, edge: "start", offset_s: -0.15 }],
    });
    expect(snapped.snapped[0]).toMatchObject({
      item_id: ids.itemA,
      cut_was_s: 5.5,
      cut_s: Math.round((2.98 - 0.15) * 24) / 24,
      out_s: Math.round((2.98 - 0.15) * 24) / 24,
    });
    expect(snapped.held_cue_ids).toEqual([ids.voice]);
    const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
    // The narration it was snapped to stays put; the music after the cut moves with the picture.
    expect(cut.cues.find((cue: { id: string }) => cue.id === ids.voice).start_s).toBe(0);
    expect(cut.cues.find((cue: { id: string }) => cue.id === ids.music).start_s).toBeCloseTo(12 + snapped.snapped[0].moved_s, 3);
    expect(syncReport(await resolveCut(root), await scanProject(root)).cuts).toEqual([]);

    // The lint's own fix clears it too: back to 5.5 s, then the fix as given.
    await call(snapCutsOp, { cuts: [{ item_id: ids.itemA, at_s: 5.5 }], ripple: false });
    expect(syncReport(await resolveCut(root), await scanProject(root)).cuts).toHaveLength(1);
    await call(snapCutsOp, { cuts: [flag.fix] });
    expect(syncReport(await resolveCut(root), await scanProject(root)).cuts).toEqual([]);
  }, 60_000);

  test("a cut on a comma the script writes and Whisper dropped is on a clause; a cue without word times says how to time it", async () => {
    // Whisper's words carry no commas here and no pause follows "Denny's": only the script ("in a Denny's, in a booth") marks the clause.
    const bareWords = withWords.map((segment) => ({
      ...segment,
      words: segment.words.map((word) => ({
        ...word,
        word: word.word.replace(/,$/, ""),
        end_s: +(word.end_s + (/,$/.test(word.word) ? 0.22 : 0)).toFixed(2),
      })),
    }));
    const dennys = bareWords[1].words[7];
    expect(dennys.word).toBe("Denny's");
    await film(bareWords, { cutAt: dennys.end_s });
    expect(syncReport(await resolveCut(root), await scanProject(root)).cuts).toEqual([]);
    // After "back", where the script has no mark, the cut is still inside the clause.
    await film(bareWords, { cutAt: bareWords[1].words[4].end_s });
    const [inside] = syncReport(await resolveCut(root), await scanProject(root)).cuts;
    expect(inside.kinds).toContain("mid_sentence");
    expect(inside.word_times).toBe(true);
    expect(inside.message).not.toContain("word_times: true");

    // Timed by segment only, the sentence is one clause: the flag says how to time it word by word.
    await film(SEGMENTS, { cutAt: 4.5 });
    const [whole] = syncReport(await resolveCut(root), await scanProject(root)).cuts;
    expect(whole.word_times).toBe(false);
    expect(whole.message).toContain(`transcribe({media: "${speech}", word_times: true})`);
  }, 60_000);

  test("with cuts_at punctuation, a cut on a pause after a word with no mark is flagged, and its fix lands after punctuation", async () => {
    // The narrator pauses after "back" (0.21 s before "in"), where the sentence has no mark: "At 30, he was back | in a Denny's,".
    const paused = withWords.map((segment, index) =>
      index !== 1 ? segment : { ...segment, words: segment.words.map((word, at) => (at === 4 ? { ...word, end_s: 3.95 } : word)) },
    );
    await film(paused, { cutAt: 4.05 });
    // On a pause, the default rule has nothing to say.
    expect(syncReport(await resolveCut(root), await scanProject(root))).toMatchObject({ cuts_at: "pause", cuts: [] });

    const file = join(root, "valryn.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), cuts_at: "punctuation" }));
    const report = syncReport(await resolveCut(root), await scanProject(root));
    expect(report.cuts_at).toBe("punctuation");
    expect(report.cuts).toHaveLength(1);
    const [flag] = report.cuts;
    expect(flag.kinds).toContain("not_at_punctuation");
    expect(flag.kinds).not.toContain("mid_sentence");
    expect(flag.said).toBe("he was back in a Denny's,");
    // The nearest edge after a mark: the end of "Denny's,".
    expect(flag.fix).toEqual({ item_id: ids.itemA, cue_id: ids.voice, segment: 1, word: 7, edge: "end" });
    expect(flag.message).toContain("cuts_at");
    await call(snapCutsOp, { cuts: [flag.fix] });
    expect(syncReport(await resolveCut(root), await scanProject(root)).cuts).toEqual([]);

    // A cut inside a clause is both: mid_sentence, and not at punctuation.
    await call(snapCutsOp, { cuts: [{ item_id: ids.itemA, at_s: 5.5 }], ripple: false });
    expect(syncReport(await resolveCut(root), await scanProject(root)).cuts[0].kinds).toEqual(["mid_sentence", "not_at_punctuation"]);
  }, 60_000);

  test("snap_cuts fits by speed, holds its target cues, and refuses what the take cannot do", async () => {
    await film(SEGMENTS, { cutAt: 4 });
    // Without word times a segment is one clause: 4 s is 1.02 s into "At 30, ... this time,", off the beat.
    const [off] = syncReport(await resolveCut(root), await scanProject(root)).cuts;
    expect(off).toMatchObject({
      kinds: ["mid_sentence", "off_beat"],
      nearest_s: 2.98,
      fix: { item_id: ids.itemA, cue_id: ids.voice, segment: 1, edge: "start" },
    });
    expect(off.fix).not.toHaveProperty("word");
    // 4 s of take played to end where "working out" starts (6.48 s): slowed to fill it.
    // A setting the op does not take on a cut is refused, not dropped.
    expect(() => call(snapCutsOp, { cuts: [{ item_id: ids.itemA, cue_id: ids.voice, segment: 2, ripple: false }] })).toThrow(
      /Unrecognized key/,
    );
    // fit given on the cut itself wins over the call's default trim.
    const slowed = await call(snapCutsOp, { cuts: [{ item_id: ids.itemA, cue_id: ids.voice, segment: 2, fit: "speed" }] });
    const target = Math.round(6.48 * 24) / 24;
    expect(slowed.snapped[0].cut_s).toBeCloseTo(target, 3);
    expect(slowed.snapped[0].speed).toBeCloseTo(4 / target, 3);
    const timeline = await resolveCut(root);
    expect(timeline.items[1].start_s).toBeCloseTo(target, 2);
    // The 8 s take cannot be trimmed to end 10 s in, and a target before the item starts is refused.
    await expect(call(snapCutsOp, { cuts: [{ item_id: ids.itemA, at_s: 20 }] })).rejects.toThrow(/take is 8\.00 s/);
    await expect(call(snapCutsOp, { cuts: [{ item_id: ids.itemB, at_s: 1 }] })).rejects.toThrow(/cannot move/);
    await expect(call(snapCutsOp, { cuts: [{ item_id: ids.itemA, cue_id: ids.voice, segment: 1, word: 99 }] })).rejects.toThrow(
      /word_times: true/,
    );
  }, 60_000);

  test("the lint names subtitles over a cut, on a dangling word or broken mid-clause, and spoken cues it could not check", async () => {
    await film(withWords);
    await mkdir(join(root, "subtitles"), { recursive: true });
    await writeFile(
      join(root, "subtitles", "hand.srt"),
      [
        "1\n00:00:00,000 --> 00:00:04,000\nAt fifteen he was washing dishes at a\n",
        "2\n00:00:04,000 --> 00:00:07,000\nDenny's. At thirty he was back in a Denny's.\n",
        "3\n00:00:09,700 --> 00:00:11,000\nFor two decades he paid\n",
        "4\n00:00:11,000 --> 00:00:12,500\nfor a bet called CUDA,\n",
      ].join("\n"),
    );
    const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
    await writeFile(join(root, "cut.json"), JSON.stringify({ ...cut, subtitles: "subtitles/hand.srt" }));
    const report = syncReport(await resolveCut(root), await scanProject(root));
    const kinds = report.subtitles.map((flag) => [flag.index, flag.kind]);
    expect(kinds).toContainEqual([0, "dangling_word"]);
    expect(kinds).toContainEqual([1, "crosses_cut"]);
    // "he paid" ends 0.4 s before the comma pause after "decades,"... and after "paid" the next pause is "CUDA,": within reach.
    expect(kinds).toContainEqual([2, "mid_clause"]);
    expect(kinds).not.toContainEqual([3, "mid_clause"]);
    // The flag names the words heard on either side of the pause, to break the line between them.
    const midClause = report.subtitles.find((flag) => flag.kind === "mid_clause")!;
    expect(midClause.before).toBeTruthy();
    expect(midClause.after).toBeTruthy();
    expect(midClause.message).toContain(`between "${midClause.before}" and "${midClause.after}"`);
    expect(report.subtitles.find((flag) => flag.kind === "crosses_cut")).toMatchObject({ at_s: 5.5 });

    // A narration file never transcribed is listed, not checked; one without word times is named for transcribe({word_times}).
    const side = JSON.parse(await readFile(join(root, "cut", "audio", "speech-81.json"), "utf8"));
    delete side.transcript;
    await writeFile(join(root, "cut", "audio", "speech-81.json"), JSON.stringify(side));
    const blind = syncReport(await resolveCut(root), await scanProject(root));
    expect(blind.untranscribed).toEqual([{ cue_id: ids.voice, path: speech }]);
    expect(blind.cuts).toEqual([]);
    await film(SEGMENTS);
    expect(syncReport(await resolveCut(root), await scanProject(root)).without_word_times).toEqual([{ cue_id: ids.voice, path: speech }]);
    expect(cueBeats(await resolveCut(root), await scanProject(root))[0]).toMatchObject({
      transcribed: true,
      word_times: false,
      text: PROMPT,
    });
    // Words from before they were mapped onto the file's clock ran early: they are not used, and the cue is named for transcribe again.
    await film(withWords, { driftedWords: true });
    expect(syncReport(await resolveCut(root), await scanProject(root)).without_word_times).toEqual([{ cue_id: ids.voice, path: speech }]);
    expect(cueBeats(await resolveCut(root), await scanProject(root))[0].segments.every((segment) => !segment.words)).toBe(true);
  }, 60_000);
});
