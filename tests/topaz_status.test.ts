import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Topaz in Settings: what get_topaz_status reads (the app's ffmpeg, Proteus in
  the models folder, whether the app is open, the last test) and what
  test_topaz runs, with the process stubbed so no test touches the real app.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { starlightArgs, testTopaz, topazNeuroserverEnv, topazStatus, TOPAZ_MISSING } = await import("../src/server/media/topaz");
const { studioOp } = await import("./helpers/api");

let appDir: string;
let modelsDir: string;
const ffmpegName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  appDir = await mkdtemp(join(tmpdir(), "valryn-topaz-app-"));
  modelsDir = await mkdtemp(join(tmpdir(), "valryn-topaz-models-"));
  await writeFile(join(appDir, ffmpegName), "");
  await writeFile(join(modelsDir, "prob-4.json"), "{}");
  process.env.VALRYN_TOPAZ = appDir;
  process.env.VALRYN_TOPAZ_MODELS = modelsDir;
});

afterEach(async () => {
  db.close();
  delete process.env.VALRYN_TOPAZ;
  delete process.env.VALRYN_TOPAZ_MODELS;
  await Promise.all([appDir, modelsDir].map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A runner that answers the task list with `taskList` and Topaz's ffmpeg as `ffmpeg` does, recording each call. */
function runner(ffmpeg: (args: string[]) => { code: number | null; stderr: string; write?: boolean }, taskList = "") {
  const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const run = async (file: string, args: string[], env: NodeJS.ProcessEnv) => {
    calls.push({ file, args, env });
    if (file === "tasklist") return { code: 0, stdout: taskList, stderr: "" };
    const answer = ffmpeg(args);
    if (answer.write) writeFileSync(args[args.length - 1], "video");
    return { code: answer.code, stdout: "", stderr: answer.stderr };
  };
  return { run, calls };
}

const LICENCE = "[AIE-RLM] License checkout status: 0\nLicense issued to: TopazLabs\nIs license currently roaming: 0\n";

test("a passing test renders Proteus as an upscale sends it, from a test pattern, records it, and leaves no file", async () => {
  const { run, calls } = runner(() => ({ code: 0, stderr: LICENCE, write: true }));
  const status = await testTopaz(db, run);
  const render = calls.find((call) => call.file === join(appDir, ffmpegName))!;
  expect(render.args.slice(render.args.indexOf("-f"), render.args.indexOf("-i") + 2)).toEqual([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=768x432:r=24:d=0.25",
  ]);
  expect(render.args[render.args.indexOf("-vf") + 1]).toMatch(/^tvai_up=model=prob-4:scale=0:w=1536:h=864:/);
  expect(render.args).toContain("-frames:v");
  expect(render.env.TVAI_MODEL_DIR).toBe(modelsDir);
  expect(existsSync(render.args[render.args.length - 1])).toBe(false);
  expect(status.last_test).toMatchObject({ status: "passed", error: null });
  // Kept, so Settings shows it after a reload.
  expect((await topazStatus(db, run)).last_test).toEqual(status.last_test);
});

test("a failing test records Topaz's own error without its licence lines", async () => {
  const { run } = runner(() => ({ code: 1, stderr: `${LICENCE}[tvai_up] Unable to load model prob-4\nError initializing filters\n` }));
  const { last_test } = await testTopaz(db, run);
  expect(last_test).toMatchObject({ status: "failed" });
  expect(last_test!.error).toBe("[tvai_up] Unable to load model prob-4 Error initializing filters");
  // A crash with nothing but the licence check says how it stopped.
  const crash = runner(() => ({ code: 139, stderr: LICENCE }));
  expect((await testTopaz(db, crash.run)).last_test!.error).toBe("Topaz's ffmpeg stopped with exit code 139.");
  // Exit 0 with no video is not a pass.
  const empty = runner(() => ({ code: 0, stderr: "" }));
  expect((await testTopaz(db, empty.run)).last_test).toMatchObject({ status: "failed", error: "Topaz wrote no video." });
});

test("without the Topaz Video app the test fails at once and runs nothing", async () => {
  await rm(join(appDir, ffmpegName));
  const { run, calls } = runner(() => ({ code: 0, stderr: "", write: true }));
  const status = await testTopaz(db, run);
  expect(calls.filter((call) => call.file !== "tasklist")).toEqual([]);
  expect(status).toMatchObject({ installed: false, ffmpeg: null, last_test: { status: "failed", error: TOPAZ_MISSING } });
});

test("the status reads Proteus from the models folder and whether the app is open", async () => {
  const open = runner(() => ({ code: 0, stderr: "" }), '"Topaz Video.exe","4242","Console","1","812,004 K"\r\n');
  const status = await topazStatus(db, open.run);
  expect(status).toMatchObject({ installed: true, proteus: true, models_dir: modelsDir, last_test: null });
  expect(status.app_open).toBe(process.platform === "win32" ? true : null);
  await rm(join(modelsDir, "prob-4.json"));
  const closed = runner(() => ({ code: 0, stderr: "" }), "INFO: No tasks are running which match the specified criteria.\r\n");
  const after = await topazStatus(db, closed.run);
  expect(after.proteus).toBe(false);
  expect(after.starlight).toBe(false);
  expect(after.app_open).toBe(process.platform === "win32" ? false : null);
});

test("starlight status requires neuroserver and models/slp26, and builds slp-26 sharpness-1 args", async () => {
  const { run } = runner(() => ({ code: 0, stderr: "" }));
  expect((await topazStatus(db, run)).starlight).toBe(false);
  const neuroDir = join(appDir, "neuroserver");
  await mkdir(neuroDir, { recursive: true });
  await writeFile(join(neuroDir, process.platform === "win32" ? "neuroserver.exe" : "neuroserver"), "");
  expect((await topazStatus(db, run)).starlight).toBe(false);
  await mkdir(join(modelsDir, "models", "slp26"), { recursive: true });
  expect((await topazStatus(db, run)).starlight).toBe(true);
  expect(topazNeuroserverEnv().TOPAZ_MODEL_STORE).toBe(join(modelsDir, "models"));
  const args = starlightArgs("in.mp4", "out.mp4", { width: 1344, height: 768 }, 24);
  expect(args).toContain("--once");
  expect(args[args.indexOf("--output-width") + 1]).toBe("1344");
  expect(args[args.indexOf("--output-height") + 1]).toBe("768");
  expect(JSON.parse(args[args.indexOf("--filters") + 1])).toEqual([{ model: "slp-26", sharpness: 1 }]);
});

test("test_topaz is refused while a Local job is running, so it never competes with a render", async () => {
  db.prepare(
    "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'D:/topaz-busy', 'Busy', '2026-01-01')",
  ).run();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('busy', 'p', 'video_generate', 'running', ?, datetime('now'))`,
  ).run(JSON.stringify({ routing: { schema_version: 2, provider: "local", model_id: "MiniMax-H3" } }));
  const refused = await studioOp("test_topaz");
  expect(refused).toMatchObject({ status: 409, ok: false });
  expect(refused.error!.message).toMatch(/Local job is running/);
  expect(db.prepare(`SELECT value FROM settings WHERE key = 'topaz_test'`).get()).toBeUndefined();
});
