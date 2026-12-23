import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  review_media: the film agent's parts and note kept in the file's sidecar,
  weighed and capped by Valryn's fixed arithmetic, shown by list_media and the
  inspector's record, and every take in the cut that has not passed listed
  apart from the cut's issues. Every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut } = await import("../src/server/project-fs/cut");
const { getMediaRecord } = await import("../src/server/media/record");
const { readGuide } = await import("../src/server/guide");
const { REVIEW_CAPS, REVIEW_MAX_ATTEMPTS, REVIEW_PASS } = await import("../src/media/review");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = { a: crypto.randomUUID(), b: crypto.randomUUID(), ana: crypto.randomUUID() };
const shotDir = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
const takeA = "scenes/01-intro/shots/01-a/takes/take-01.mp4";
const takeB = "scenes/01-intro/shots/02-b/takes/take-01.mp4";
const takeA2 = "scenes/01-intro/shots/01-a/takes/take-02.mp4";
const sheet1 = "characters/ana/images/sheet-01.png";
const shotFile = async (folder: string) => JSON.parse(await readFile(join(shotDir(folder), "shot.json"), "utf8"));
const board = "scenes/01-intro/shots/01-a/storyboards/opening-01.png";
const note = "The hand enters late; the face holds to the sheet.";

async function op(name: string, input: object) {
  const reply = await projectOp(projectId, name, input);
  return reply.ok ? { ok: true as const, result: reply.result as any } : { ok: false as const, message: reply.error?.message as string };
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-review-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Review Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  for (const [folder, id] of [
    ["01-a", ids.a],
    ["02-b", ids.b],
  ] as const) {
    await mkdir(join(shotDir(folder), "takes"), { recursive: true });
    await writeFile(join(shotDir(folder), "shot.json"), JSON.stringify({ id, duration_s: 2, description: folder }));
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=320x180:r=24",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      join(shotDir(folder), "takes", "take-01.mp4"),
    ]);
  }
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=white:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shotDir("01-a"), "takes", "take-02.mp4"),
  ]);
  await mkdir(join(root, "characters", "ana", "images"), { recursive: true });
  await writeFile(join(root, "characters", "ana", "character.json"), JSON.stringify({ id: ids.ana, name: "Ana" }));
  for (const name of ["sheet-01.png", "sheet-02.png"]) {
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=320x180",
      "-frames:v",
      "1",
      join(root, "characters", "ana", "images", name),
    ]);
  }
  await mkdir(join(shotDir("01-a"), "storyboards"), { recursive: true });
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180", "-frames:v", "1", join(root, board)]);
  await mkdir(join(shotDir("01-a"), "audio"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "1",
    join(shotDir("01-a"), "audio", "speech-01.wav"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const sidecar = async (media: string) => JSON.parse(await readFile(join(root, media.replace(/\.\w+$/, ".json")), "utf8"));

test("a take's review is weighed 50/25/25, kept in its sidecar with the note, and replaced by the next", async () => {
  expect((await op("review_media", { media_id: takeA, faithfulness: 80, look: 70, note })).message).toMatch(/motion/);
  const first = await op("review_media", { media_id: takeA, faithfulness: 60, look: 70, motion: 50, note });
  expect(first.result.review).toMatchObject({ faithfulness: 60, look: 70, motion: 50, blocker: null, score: 60, passed: false, note });
  expect((await sidecar(takeA)).review).toMatchObject({ score: 60, note });

  await op("review_media", { media_id: takeA, faithfulness: 90, look: 90, motion: 90, note: "Clean." });
  expect((await sidecar(takeA)).review).toMatchObject({ score: 90, note: "Clean." });
  const listed = (await op("list_media", { owner: ids.a })).result.media;
  expect(listed.find((row: { path: string }) => row.path === takeA).review).toEqual({ score: 90, passed: true, blocker: null });
});

test("a blocker caps the score, whatever the parts say", async () => {
  const unusable = await op("review_media", { media_id: takeA, faithfulness: 100, look: 100, motion: 100, blocker: "unusable", note });
  expect(unusable.result.review).toMatchObject({ score: REVIEW_CAPS.unusable, passed: false });
  const fixable = await op("review_media", { media_id: board, faithfulness: 100, look: 100, blocker: "fixable", note });
  expect(fixable.result.review).toMatchObject({ score: REVIEW_CAPS.fixable, passed: REVIEW_CAPS.fixable >= REVIEW_PASS });
});

test("a still is weighed 50/50 and takes no motion; sound and a blank note are refused", async () => {
  expect((await op("review_media", { media_id: board, faithfulness: 80, look: 70, motion: 50, note })).message).toMatch(/no motion/);
  expect((await op("review_media", { media_id: board, faithfulness: 80, look: 70, note })).result.review).toMatchObject({
    score: 75,
    passed: true,
  });
  expect(
    (await op("review_media", { media_id: "scenes/01-intro/shots/01-a/audio/speech-01.wav", faithfulness: 80, look: 70, note })).ok,
  ).toBe(false);
  expect((await op("review_media", { media_id: board, faithfulness: 80, look: 70, note: "   " })).message).toMatch(/note/);
});

test("the inspector's record carries the review and whether it passed", async () => {
  const { result } = await op("review_media", { media_id: board, faithfulness: 60, look: 60, note });
  const record = await getMediaRecord(projectId, result.media_id, db);
  expect(record?.review).toMatchObject({ faithfulness: 60, look: 60, score: 60, passed: false, note });
});

test("the cut lists each take not passed, unreviewed or under the mark, apart from its issues", async () => {
  await op("pin_take", { shot_id: ids.a, take_id: takeA });
  await op("review_media", { media_id: takeA, faithfulness: 60, look: 60, motion: 60, note });
  let timeline = await resolveCut(root);
  expect(timeline.takes_not_passed.map(({ path, score }) => [path, score])).toEqual([
    [takeA, 60],
    [takeB, null],
  ]);
  expect(timeline.issues).toEqual([]);
  // Both still play: the list is the agent's gate, not the render's.
  expect(timeline.items.map((item) => item.path)).toEqual([takeA, takeB]);

  await op("review_media", { media_id: takeA, faithfulness: 90, look: 80, motion: 80, note });
  await op("review_media", { media_id: takeB, faithfulness: 80, look: 80, motion: 80, note });
  timeline = await resolveCut(root);
  expect(timeline.takes_not_passed).toEqual([]);
  expect((await op("get_cut", {})).result.timeline.takes_not_passed).toEqual([]);
});

test("the guide states the pass mark, attempts and caps from their canonical source", async () => {
  const guide = await readGuide("shot-design");
  expect(guide).toContain(`${REVIEW_PASS} is the pass mark`);
  expect(guide).toContain(`at most ${REVIEW_MAX_ATTEMPTS} attempts in all`);
  expect(guide).toContain(`at most ${REVIEW_CAPS.fixable}`);
  expect(guide).toContain(`at most ${REVIEW_CAPS.unusable}`);
  expect(guide).toContain("a take 50% faithfulness, 25% look and 25% motion; a still 50% faithfulness and 50% look");
});

test("select pins a passing take and refuses a failing one with nothing written; a score alone selects nothing", async () => {
  // Reviewing alone never changes what plays: take-02, the newest, stays current.
  await op("review_media", { media_id: takeA, faithfulness: 95, look: 95, motion: 95, note });
  expect((await shotFile("01-a")).pinned_take).toBeUndefined();

  const refusedCall = await op("review_media", { media_id: takeA2, faithfulness: 50, look: 50, motion: 50, note, select: true });
  expect(refusedCall.message).toMatch(new RegExp(`under ${REVIEW_PASS}`));
  expect((await sidecar(takeA2).catch(() => ({}))).review).toBeUndefined();

  const picked = await op("review_media", { media_id: takeA, faithfulness: 95, look: 95, motion: 95, note, select: true });
  expect(picked.result.selection).toEqual({ selected: true, changed: true });
  expect((await shotFile("01-a")).pinned_take).toBe("takes/take-01.mp4");

  // select: false unpins it, and the shot plays its newest take again.
  const dropped = await op("review_media", { media_id: takeA, faithfulness: 95, look: 95, motion: 95, note, select: false });
  expect(dropped.result.selection).toEqual({ selected: false, changed: true });
  expect((await shotFile("01-a")).pinned_take).toBeUndefined();
});

test("select favorites an asset's still and a storyboard, and false clears them", async () => {
  await op("review_media", { media_id: sheet1, faithfulness: 80, look: 80, note, select: true });
  expect(JSON.parse(await readFile(join(root, "characters", "ana", "character.json"), "utf8")).favorite).toBe("images/sheet-01.png");
  await op("review_media", { media_id: sheet1, faithfulness: 80, look: 80, note, select: false });
  expect(JSON.parse(await readFile(join(root, "characters", "ana", "character.json"), "utf8")).favorite).toBeUndefined();

  expect((await op("review_media", { media_id: board, faithfulness: 80, look: 80, note, select: true })).result.selection.selected).toBe(
    true,
  );
  expect((await sidecar(board)).favorite).toBe(true);
  await op("review_media", { media_id: board, faithfulness: 80, look: 80, note, select: false });
  expect((await sidecar(board)).favorite).toBeUndefined();
});

test("list_reviews ranks each group best first and flags a selection that is unreviewed or under the mark", async () => {
  await op("review_media", { media_id: takeA, faithfulness: 90, look: 90, motion: 90, note });
  await op("review_media", { media_id: takeA2, faithfulness: 50, look: 50, motion: 50, note });
  await op("review_media", { media_id: sheet1, faithfulness: 80, look: 80, note });

  const shot = (await op("list_reviews", { owner: ids.a })).result;
  const takes = shot.groups.find((entry: { group: string }) => entry.group === "takes");
  expect(takes.files.map((file: { path: string; score: number }) => [file.path, file.score])).toEqual([
    [takeA, 90],
    [takeA2, 50],
  ]);
  // take-02 is current by being newest, and it failed while take-01 passed.
  expect(takes).toMatchObject({ selected_score: 50, flag: "selected_under_pass", unreviewed: 0 });
  expect(takes.best).toBe(takes.files[0].media_id);
  expect(takes.selected).toEqual([takes.files[1].media_id]);
  // The board has no review yet, and nothing is selected among the boards.
  expect(shot.groups.find((entry: { group: string }) => entry.group === "storyboards")).toMatchObject({
    unreviewed: 1,
    flag: null,
    best: null,
  });

  // Ana's newest still stands in as favorite and has no review.
  const ana = (await op("list_reviews", { owner: ids.ana })).result.groups[0];
  expect(ana).toMatchObject({ group: "stills", flag: "selected_unreviewed", unreviewed: 1 });

  const failing = (await op("list_reviews", { passed: false, kind: "video" })).result;
  expect(failing.groups.flatMap((entry: { files: { path: string }[] }) => entry.files.map((file) => file.path)).sort()).toEqual(
    [takeA2, takeB].sort(),
  );
  expect(failing.totals).toMatchObject({ reviewed: 3, passed: 2 });
  expect((await op("list_reviews", { owner: "nothing-by-this-id" })).ok).toBe(false);
});
