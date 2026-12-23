import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Many cues or subtitle lines changed in one call: update_cue({cues}) and
  update_subtitle_line({lines}) apply every entry in one edit and one undo
  step, or none of them when one is refused. A film agent once spent six
  minutes on 145 update_cue calls in a row; this is the one call instead.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { stepCut } = await import("../src/server/project-fs/cut-edit");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
const SRT = "subtitles/en.srt";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-batch-edits-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Batch Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "3", join(root, "cut", "audio", "bed.wav")]);
  await mkdir(join(root, "subtitles"));
  await writeFile(
    join(root, SRT),
    "1\n00:00:00,500 --> 00:00:01,500\nOne\n\n2\n00:00:02,000 --> 00:00:03,000\nTwo\n\n3\n00:00:03,500 --> 00:00:04,500\nThree\n",
  );
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      subtitles: SRT,
      cues: [
        { id: A, kind: "music", path: "cut/audio/bed.wav", start_s: 0 },
        { id: B, kind: "effects", path: "cut/audio/bed.wav", start_s: 1 },
      ],
    }),
  );
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const cues = async () => JSON.parse(await readFile(join(root, "cut.json"), "utf8")).cues as Array<Record<string, unknown>>;

test("update_cue with cues changes every cue in one edit, and one undo puts them all back", async () => {
  const reply = await projectOp(projectId, "update_cue", {
    cues: [
      { cue_id: A, gain_db: -6 },
      { cue_id: B, start_s: 2, note: "door" },
    ],
  });
  expect(reply).toMatchObject({ status: 200 });
  expect(reply.result.cues.map((cue: { id: string }) => cue.id)).toEqual([A, B]);
  expect(await cues()).toMatchObject([
    { id: A, gain_db: -6 },
    { id: B, start_s: 2, note: "door" },
  ]);
  await stepCut(root, projectId, "undo");
  const back = await cues();
  expect(back[0]).not.toHaveProperty("gain_db");
  expect(back[1]).toMatchObject({ start_s: 1 });
  expect(back[1]).not.toHaveProperty("note");
});

test("one refused entry refuses the whole batch, naming its cue, and nothing is written", async () => {
  const before = await readFile(join(root, "cut.json"), "utf8");
  const missing = await projectOp(projectId, "update_cue", {
    cues: [
      { cue_id: A, gain_db: -6 },
      { cue_id: "nope", gain_db: -3 },
    ],
  });
  expect(missing).toMatchObject({ status: 404, ok: false });
  expect(missing.error!.message).toContain("Cue nope");
  expect(await readFile(join(root, "cut.json"), "utf8")).toBe(before);
  // A cue named twice, or fields both beside and inside cues, are refused before anything is read.
  expect(
    (
      await projectOp(projectId, "update_cue", {
        cues: [
          { cue_id: A, gain_db: -6 },
          { cue_id: A, note: "x" },
        ],
      })
    ).status,
  ).toBe(400);
  expect((await projectOp(projectId, "update_cue", { cue_id: A, cues: [{ cue_id: B, gain_db: -6 }] })).status).toBe(400);
  expect((await projectOp(projectId, "update_cue", { gain_db: -6, cues: [{ cue_id: B, gain_db: -6 }] })).status).toBe(400);
  // The single form still works as before.
  expect((await projectOp(projectId, "update_cue", { cue_id: B, gain_db: -2 })).result.cue).toMatchObject({ id: B, gain_db: -2 });
});

test("update_subtitle_line with lines edits each line as get_cut listed it, in one undo step", async () => {
  const original = await readFile(join(root, SRT), "utf8");
  // Line 0 moves after line 1; line 1 is still the line that said "Two" when the call was made.
  const reply = await projectOp(projectId, "update_subtitle_line", {
    lines: [
      { index: 0, start_s: 3.0, end_s: 3.4, text: "Uno" },
      { index: 1, text: "Dos" },
    ],
  });
  expect(reply).toMatchObject({ status: 200 });
  expect(reply.result.lines.map((line: { text: string }) => line.text)).toEqual(["Uno", "Dos"]);
  const written = await readFile(join(root, SRT), "utf8");
  expect(written.indexOf("Dos")).toBeLessThan(written.indexOf("Uno"));
  expect(written).not.toContain("One");
  await stepCut(root, projectId, "undo");
  expect(await readFile(join(root, SRT), "utf8")).toBe(original);
  // A missing line refuses them all.
  const refused = await projectOp(projectId, "update_subtitle_line", {
    lines: [
      { index: 0, text: "Uno" },
      { index: 9, text: "Nine" },
    ],
  });
  expect(refused.status).toBe(404);
  expect(await readFile(join(root, SRT), "utf8")).toBe(original);
});
