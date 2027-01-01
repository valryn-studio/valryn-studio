import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  An assembly runs as a queued job, so a render longer than an MCP call cannot
  time the call out and be repeated: the call returns a job at once, the same
  request still open returns that job again, and the worker writes the export
  and reports it as the job's output. Real FFmpeg; every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
// A retired export goes to the Trash: here it is deleted, never sent to this machine's real Trash.
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: vi.fn((paths: string[]) => {
      for (const file of paths) if (fs.existsSync(file)) fs.unlinkSync(file);
      return [];
    }),
  };
});
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { enqueueAssemble } = await import("../src/server/queue/intake");
const { getQueueWorker } = await import("../src/server/queue/worker");

const run = promisify(execFile);
let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-assemble-job-"));
  projectId = crypto.randomUUID();
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await mkdir(join(root, "exports"), { recursive: true });
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Job Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=32000:cl=stereo",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(shot, "takes", "take-01.mp4"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  // The app's worker was woken by queueing; stop it before its database closes.
  getQueueWorker().stopPolling();
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** Run the queue until the job ends. Queueing wakes the worker too, so a tick here may find it already busy. */
async function settle(id: string) {
  for (let tries = 0; tries < 600; tries++) {
    await getQueueWorker().tick();
    if (["done", "failed", "canceled"].includes(job(id).status)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Job ${id} did not finish.`);
}

const job = (id: string) =>
  db.prepare("SELECT status, output_path, result_json, error FROM jobs WHERE id = ?").get(id) as {
    status: string;
    output_path: string | null;
    result_json: string | null;
    error: string | null;
  };

test("a render is one job: a repeated request returns it, and the worker lands the export as its output", async () => {
  const first = enqueueAssemble({ projectId, request: { mode: "cut", zip: false }, db });
  expect(first.reused).toBe(false);
  expect(enqueueAssemble({ projectId, request: { mode: "cut", zip: false }, db })).toEqual({ jobId: first.jobId, reused: true });
  // A different request is a different render.
  expect(enqueueAssemble({ projectId, request: { mode: "cut", zip: true }, db }).reused).toBe(false);

  await settle(first.jobId);
  const done = job(first.jobId);
  expect(done).toMatchObject({ status: "done", error: null });
  expect(done.output_path).toMatch(/^exports\/Job-Film-\d{8}-\d{6}\.mp4$/);
  expect(JSON.parse(done.result_json!)).toMatchObject({ missing_shots: [], cue_issues: [] });
  expect(await readdir(join(root, "exports"))).toContain(done.output_path!.slice("exports/".length));

  // Once finished, the same request renders again rather than returning the old job.
  const again = enqueueAssemble({ projectId, request: { mode: "cut", zip: false }, db });
  expect(again.reused).toBe(false);
  for (const id of [
    again.jobId,
    (db.prepare("SELECT id FROM jobs WHERE json_extract(params_json, '$.request.zip') = 1").get() as { id: string }).id,
  ])
    await settle(id);
}, 60_000);

test("a finished export retires renders of the same film past the newest three", async () => {
  for (const [name, day] of [
    ["Job-Film-20261201-000000", 1],
    ["Job-Film-20261202-000000", 2],
    ["Job-Film-20261203-000000", 3],
  ] as const) {
    await writeFile(join(root, "exports", `${name}.mp4`), "mp4");
    await writeFile(
      join(root, "exports", `${name}.json`),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "video",
        role: "export",
        origin: "valryn",
        created_at: `2026-12-0${day}T00:00:00.000Z`,
        resolution: "1280x720",
        settings: {},
      }),
    );
  }
  const { jobId } = enqueueAssemble({ projectId, request: { mode: "cut", zip: false }, db });
  await settle(jobId);
  const done = job(jobId);
  expect(JSON.parse(done.result_json!).retired_exports).toEqual(["exports/Job-Film-20261201-000000.mp4"]);
  expect((await readdir(join(root, "exports"))).filter((name) => name.endsWith(".mp4")).sort()).toEqual(
    ["Job-Film-20261202-000000.mp4", "Job-Film-20261203-000000.mp4", done.output_path!.slice("exports/".length)].sort(),
  );
}, 60_000);

test("an assembly that cannot cut every shot fails with the shots it would leave out", async () => {
  const empty = join(root, "scenes", "01-intro", "shots", "02-b");
  await mkdir(empty, { recursive: true });
  await writeFile(join(empty, "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 2, description: "Dusk" }));
  const { jobId } = enqueueAssemble({ projectId, request: { mode: "edit", options: {} }, db });
  await settle(jobId);
  expect(job(jobId)).toMatchObject({ status: "failed", output_path: null });
  expect(job(jobId).error).toContain("Dusk");
}, 60_000);

test("a film per language is one job that lists every film it wrote", async () => {
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues: [], language: "en", versions: [{ language: "zh" }] }));
  const { jobId } = enqueueAssemble({ projectId, request: { mode: "cut", zip: false, versions: "separate" }, db });
  // One film with tracks is a different render.
  expect(enqueueAssemble({ projectId, request: { mode: "cut", zip: false, versions: "tracks" }, db }).reused).toBe(false);
  await settle(jobId);
  const done = job(jobId);
  expect(done).toMatchObject({ status: "done", error: null });
  const films = JSON.parse(done.result_json!).exports as Array<{ language: string; path: string }>;
  expect(films.map((film) => film.language)).toEqual(["en", "zh"]);
  expect(done.output_path).toBe(films[0].path);
  const written = await readdir(join(root, "exports"));
  for (const film of films) expect(written).toContain(film.path.slice("exports/".length));
  await settle(
    (db.prepare("SELECT id FROM jobs WHERE json_extract(params_json, '$.request.versions') = 'tracks'").get() as { id: string }).id,
  );
}, 60_000);
