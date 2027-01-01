import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { judgeEnding } from "../src/server/media/voice-ending";

/*
  A voice cue stopped before its file ends is judged by its sound, not by its
  fade or its transcript alone. The fixture holds the measured levels and word
  times (no sound) of six cues of a real film: five its user heard as cut off,
  and one trimmed to its first sentence on purpose.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { buildQaBundle } = await import("../src/server/project-fs/qa");
const { projectOp } = await import("./helpers/api");

interface Heard {
  name: string;
  in_s: number;
  end_s: number;
  file_s: number;
  fade_out_s: number;
  words: Array<[number, number]>;
  from_s: number;
  levels: number[];
}
const heard = JSON.parse(readFileSync(join(__dirname, "fixtures", "speech", "voice-endings.json"), "utf8")) as Heard[];
const judged = (cue: Heard, change: Partial<Heard> = {}) => {
  const { words, from_s, levels, ...span } = { ...cue, ...change };
  return judgeEnding({ ...span, words: words.map(([start_s, end_s]) => ({ start_s, end_s })) }, { from_s, levels });
};
const cueNamed = (name: string) => heard.find((cue) => cue.name.startsWith(name))!;

describe("six cues of a real film", () => {
  test.each([
    ["one dollar", 2.1],
    ["freedom to innovate", 17.3],
    ["convinced them", 5.4],
    ["on my team", 4.1],
    ["take our money", 7.1],
  ])("%s is cut off, and the length suggested ends it in a pause", (name, duration_s) => {
    const cue = cueNamed(name);
    expect(judged(cue)).toEqual({ cut_off: true, duration_s });
    // No fade clears it, and the fix leaves nothing to flag.
    expect(judged(cue, { fade_out_s: 0.5 })?.cut_off).toBe(true);
    expect(judged(cue, { end_s: Math.min(cue.in_s + duration_s, cue.file_s) })?.cut_off).toBe(false);
  });

  test("a line trimmed to its first sentence is clean, though the transcript puts the next word across the cut", () => {
    const cue = cueNamed("first sentence");
    expect(cue.words.some(([start, end]) => start < cue.end_s && end > cue.end_s)).toBe(true);
    expect(judged(cue)).toEqual({ cut_off: false, duration_s: null });
  });

  test("the level alone finds a cut its transcript passes; over a crowd the words decide, and without them nothing is claimed", () => {
    const early = cueNamed("freedom to innovate");
    expect(early.words.every(([, end]) => end < early.end_s - 0.2)).toBe(true);
    expect(judged(early, { words: [] })?.cut_off).toBe(true);
    expect(judged(cueNamed("on my team"), { words: [] })).toBeNull();
  });
});

const RATE = 16_000;
/** A voice as a WAV: [seconds, level] stretches of a tone, level 0 for silence. */
function wav(stretches: Array<[number, number]>): Buffer {
  const samples = stretches.flatMap(([seconds, level]) =>
    Array.from({ length: Math.round(seconds * RATE) }, (_, index) =>
      Math.round(32767 * level * Math.sin((2 * Math.PI * 220 * index) / RATE)),
    ),
  );
  const data = Buffer.from(Int16Array.from(samples).buffer);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

describe("in the cut", () => {
  const VOICE = "11111111-1111-4111-8111-111111111111";
  const LINE = "cut/audio/speech-01.wav";
  let root: string;
  let projectId: string;

  beforeEach(async () => {
    db = new Database(":memory:");
    db.exec(getSchemaSql());
    root = await mkdtemp(join(tmpdir(), "valryn-voice-ending-"));
    projectId = crypto.randomUUID();
    await writeFile(
      join(root, "valryn.json"),
      JSON.stringify({
        format: 1,
        id: projectId,
        name: "Voices",
        aspect_ratio: "16:9",
        video_quality: "768p",
        image_quality: "1080p",
        style_preset: "cinematic",
      }),
    );
    await mkdir(join(root, "cut", "audio"), { recursive: true });
    // Two sentences: 0 to 1 s and 1.5 to 2.5 s, then silence to 3 s.
    await writeFile(
      join(root, LINE),
      wav([
        [1, 0.3],
        [0.5, 0],
        [1, 0.3],
        [0.5, 0],
      ]),
    );
    await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  });
  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const writeCut = (cue: object, film_s = 10) =>
    writeFile(
      join(root, "cut.json"),
      JSON.stringify({
        edit: [{ title: "Card", duration_s: film_s }],
        cues: [{ id: VOICE, kind: "narration", path: LINE, start_s: 1, ...cue }],
      }),
    );
  const op = async (name: string, input: object = {}) => {
    const answer = await projectOp(projectId, name, input);
    expect(answer).toMatchObject({ status: 200 });
    return answer.result;
  };
  const issues = async () => (await op("get_cut")).timeline.issues;
  const fix = (duration_s: number) => ({ cue_id: VOICE, duration_s });

  test("a faded cut inside a word is an issue and a cut-off cue with the same fix; a trim in the pause is neither", async () => {
    await writeCut({ duration_s: 2, fade_out_s: 0.08 });
    expect(await issues()).toEqual([
      expect.objectContaining({ cue_id: VOICE, fix: fix(2.6), message: expect.stringContaining("cut off at 2.00 s") }),
    ]);
    const cut = await buildQaBundle(root, { clips: false, watch: false });
    expect(cut.cues[0]).toMatchObject({ ends: "cut", cut_off: true, suggested_duration_s: 2.6 });
    expect(cut.flags.cut_off_cues).toEqual([fix(2.6)]);

    for (const [fade_out_s, ends] of [
      [0.08, "faded"],
      [0, "pause"],
    ] as const) {
      await writeCut({ duration_s: 1.2, fade_out_s });
      expect(await issues()).toEqual([]);
      const clean = await buildQaBundle(root, { clips: false, watch: false });
      expect(clean.cues[0]).toMatchObject({ ends, cut_off: false });
      expect(clean.flags.cut_off_cues).toEqual([]);
    }
  }, 30_000);

  test("a line with no pause in it is still judged: narration has no background to mistake it for, dialogue nothing can tell apart", async () => {
    await writeFile(join(root, LINE), wav([[2.5, 0.3]]));
    await writeCut({ duration_s: 1.2, fade_out_s: 0.08 });
    expect(await issues()).toMatchObject([{ cue_id: VOICE, fix: fix(2.5) }]);

    await writeCut({ kind: "dialogue", duration_s: 1.2, fade_out_s: 0.08 });
    expect(await issues()).toEqual([]);
    const bundle = await buildQaBundle(root, { clips: false, watch: false });
    expect(bundle.cues[0]).toMatchObject({ ends: "unknown", cut_off: false });
  }, 30_000);

  test("update_cue makes the edit and warns when a new length cuts into the voice, one cue or many, and only then", async () => {
    await writeCut({});
    const cut = await op("update_cue", { cue_id: VOICE, duration_s: 0.6, fade_out_s: 0.1 });
    expect(cut.cue.duration_s).toBe(0.6);
    expect(cut.warnings).toEqual([expect.objectContaining({ cue_id: VOICE, fix: fix(1.2) })]);
    expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).cues[0].duration_s).toBe(0.6);
    // An edit that leaves the length alone is not warned of again.
    expect(await op("update_cue", { cue_id: VOICE, note: "n01" })).not.toHaveProperty("warnings");
    expect((await op("update_cue", { cues: [{ cue_id: VOICE, duration_s: 2 }] })).warnings).toMatchObject([{ fix: fix(2.7) }]);
    expect(await op("update_cue", fix(2.7))).not.toHaveProperty("warnings");
    expect(await op("update_cue", { cue_id: VOICE, duration_s: null })).not.toHaveProperty("warnings");
  });

  test("update_cue warns when a move leaves the voice cut off by the film's end", async () => {
    await writeCut({}, 6);
    expect((await op("update_cue", { cue_id: VOICE, start_s: 4 })).warnings).toMatchObject([{ fix: fix(2.6) }]);
    expect(await op("update_cue", { cue_id: VOICE, start_s: 1 })).not.toHaveProperty("warnings");
  });

  test("a cue that plays its effects version has no voice to cut off", async () => {
    await writeFile(join(root, "cut/audio/speech-01-effects.wav"), await readFile(join(root, LINE)));
    await writeFile(
      join(root, "cut/audio/speech-01-effects.json"),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "audio",
        role: "effects",
        parent: LINE,
        created_at: "2026-12-27T00:00:00.000Z",
        origin: "valryn",
      }),
    );
    await writeCut({ kind: "dialogue", duration_s: 2 });
    expect(await issues()).toHaveLength(1);
    await writeCut({ kind: "dialogue", duration_s: 2, voice: "effects" });
    expect(await issues()).toEqual([]);
  });

  test("add_cue warns when the film ends inside the voice, and says to lengthen the picture", async () => {
    await writeCut({}, 6);
    const late = await op("add_cue", { kind: "dialogue", path: LINE, start_s: 4 });
    expect(late.cue.id).toBeTruthy();
    expect(late.warnings).toEqual([
      expect.objectContaining({
        fix: { cue_id: late.cue.id, duration_s: 2.6 },
        message: expect.stringContaining("The film ends before that"),
      }),
    ]);
    expect(await op("add_cue", { kind: "dialogue", path: LINE, start_s: 0 })).not.toHaveProperty("warnings");
  });

  test("a cue split inside a word plays on in its second half, so neither is cut off until that half moves", async () => {
    await writeCut({});
    const { made } = await op("split", { at_s: 1.5, cue_ids: [VOICE] });
    expect(await issues()).toEqual([]);
    await op("update_cue", { cue_id: made[0].id, start_s: 5 });
    expect(await issues()).toMatchObject([{ cue_id: VOICE, fix: fix(1.1) }]);
  });
});
