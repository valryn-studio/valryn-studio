import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  The film agent's Activity: each call from outside the browser that can
  change a project is recorded under it by op, outcome and subject, never its
  input; the app's own calls and every read are not.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { projectOp } = await import("./helpers/api");
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { callSubject, isDryRun } = await import("../src/server/ops/call-subject");
const { runOpRequest } = await import("../src/server/ops/http");
const { scanProjectSync } = await import("../src/server/project-fs/scan");
const { derivedItemId } = await import("../src/server/project-fs/cut");
const { allMedia, mediaId } = await import("../src/server/project-fs/model");
const { logAgentCall, readAgentCalls, AGENT_ACTIVITY_KEEP } = await import("../src/server/logs");

let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-activity-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Activity Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

async function browserCall(op: string, input: object) {
  const { POST } = await import("../app/api/projects/[id]/ops/[op]/route");
  return POST(
    new Request(`http://127.0.0.1:3000/api/projects/${projectId}/ops/${op}`, {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json", "sec-fetch-mode": "cors" },
      body: JSON.stringify(input),
    }),
    { params: Promise.resolve({ id: projectId, op }) },
  );
}

const SHOT = "11111111-1111-4111-8111-111111111111";
const SCENE = "22222222-2222-4222-8222-222222222222";
const MIRA = "33333333-3333-4333-8333-333333333333";
const CUE = "44444444-4444-4444-8444-444444444444";
const CLIP = "55555555-5555-4555-8555-555555555555";
const ITEM = "66666666-6666-4666-8666-666666666666";
const NOTE = "77777777-7777-4777-8777-777777777777";
const FOLDER = "scenes/01-yard/shots/05-break";

/** A small film: one shot with two takes, a character with a still, and a cut that names them. */
async function film() {
  const write = async (file: string, body: object | string) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), typeof body === "string" ? body : JSON.stringify(body));
  };
  await write("scenes/01-yard/scene.json", { id: SCENE, name: "The yard" });
  await write(`${FOLDER}/shot.json`, { id: SHOT, duration_s: 4 });
  await write(`${FOLDER}/takes/take-01.mp4`, "one");
  await write(`${FOLDER}/takes/take-02.mp4`, "two");
  await write(`${FOLDER}/audio/sfx-02.flac`, "sfx");
  await write("characters/mira/character.json", { id: MIRA, name: "Mira Vale" });
  await write("characters/mira/images/sheet-01.png", "png");
  await write("exports/film-03.mp4", "film");
  await write("cut.json", {
    edit: [{ id: ITEM, shot: SHOT }],
    cues: [{ id: CUE, kind: "effects", path: `${FOLDER}/audio/sfx-02.flac`, start_s: 0 }],
    layers: { overlay: [], graphics: [{ id: CLIP, path: "cut/overlays/motion-22.webm", start_s: 0 }] },
  });
  await write("review-notes.json", {
    notes: [{ id: NOTE, export: "exports/film-03.mp4", at_s: 1, text: "Too bright", created_at: "2026-11-01T00:00:00.000Z", done: false }],
  });
}

const at = () => ({ projectId, root, scan: scanProjectSync(root), db });
const subject = (op: string, input: object) => callSubject(op, input, at());
const media = (name: string) => allMedia(scanProjectSync(root)).find((entry) => entry.path.endsWith(name))!;
const owner = { kind: "shot" as const, id: SHOT };
const ofShot = { kind: "shot", id: SHOT, path: FOLDER };
const ofScene = { kind: "scene", id: SCENE, path: "scenes/01-yard" };
const ofCue = { kind: "file", path: `${FOLDER}/audio/sfx-02.flac`, owner };

test("the agent's changing calls are listed newest first with their outcome; reads and the app's calls are not", async () => {
  // set_budget changes only app state; rename_project would move the disposable folder.
  const budget = await projectOp(projectId, "set_budget", { max_usd: 12.34 });
  expect(budget.error).toBeUndefined();
  const refused = await projectOp(projectId, "set_favorite", { media_id: "images/none.png", favorite: true });
  expect(refused.ok).toBe(false);
  await projectOp(projectId, "list_jobs", {});
  expect((await browserCall("set_budget", { max_usd: 20 })).status).toBe(200);

  const { result } = await projectOp(projectId, "list_activity", {});
  expect(result.calls.map((call: { op: string }) => call.op)).toEqual(["set_favorite", "set_budget"]);
  expect(result.calls[0]).toMatchObject({ ok: false, code: refused.error!.code, subject: { kind: "file", path: "images/none.png" } });
  expect(result.calls[1]).toMatchObject({ ok: true });
  // Only the op, outcome and subject are kept: the amount the call sent is not.
  const stored = db.prepare("SELECT message, detail FROM activity_events WHERE source = 'agent'").all();
  expect(JSON.stringify(stored)).not.toContain("12.34");
});

test("a shot, scene or reference is recorded by its id and folder, however the call names it", async () => {
  await film();
  for (const key of [SHOT, FOLDER, "01-yard/05-break", "05-break"])
    expect(await subject("pin_take", { shot_id: key, take_id: "x" })).toEqual(ofShot);
  expect(await subject("preview_scene", { scene_id: SCENE })).toEqual(ofScene);
  expect(await subject("match_clips", { scene_ids: [SCENE] })).toEqual(ofScene);
  for (const key of [MIRA, "Mira Vale", "mira"])
    expect(await subject("generate_images", { targets: [key], prompt: "a portrait" })).toEqual({
      kind: "asset",
      id: MIRA,
      path: "characters/mira",
    });
  expect(await subject("generate_images", { targets: ["unassigned"], prompt: "a portrait" })).toBeUndefined();
  expect(await subject("generate_videos", { shots: [SHOT, "a", "b"] })).toEqual({ kind: "shot", count: 3 });
  // import_asset keeps the id its asset has in the other project, which is here only after the call.
  expect(await subject("import_asset", { from_project: "other", asset: NOTE })).toEqual({ kind: "asset", id: NOTE, count: 1 });
});

test("a file is recorded by its path and what holds it", async () => {
  await film();
  const take = media("take-02.mp4");
  const file = { kind: "file", path: take.path, owner };
  expect(await subject("review_media", { media_id: mediaId(projectId, take), note: "soft" })).toEqual(file);
  expect(await subject("delete_media", { media_ids: [take.path] })).toEqual(file);
  expect(await subject("delete_media", { media_ids: [take.path, "x", "y"] })).toEqual({ kind: "file", count: 3 });
  expect(await subject("extract_frame", { video_path: take.path, timestamp_s: 1 })).toEqual(file);
  expect(await subject("continue_shot", { take_id: mediaId(projectId, take) })).toEqual(file);
  expect(await subject("detach_image", { image_id: mediaId(projectId, media("sheet-01.png")) })).toEqual({
    kind: "file",
    path: "characters/mira/images/sheet-01.png",
    owner: { kind: "asset", id: MIRA },
  });
  expect(await subject("add_review_note", { export: "exports/film-03.mp4", at_s: 1, text: "no" })).toEqual({
    kind: "file",
    path: "exports/film-03.mp4",
  });
  expect(await subject("label_voice", { voice: "voices/voice-01.mp3", name: "Old Ferryman" })).toEqual({
    kind: "file",
    path: "voices/voice-01.mp3",
  });
  expect(await subject("update_cue", { cue_id: CUE, voice: "clean" })).toEqual(ofCue);
  expect(await subject("render_motion", { composition: `${FOLDER}/motion/title`, target: "take" })).toEqual({
    kind: "composition",
    path: `${FOLDER}/motion/title`,
    owner,
  });
});

test("a cue, clip, item or note is recorded as the file or shot it stands for", async () => {
  await film();
  expect(await subject("remove_cue", { cue_id: CUE })).toEqual(ofCue);
  expect(await subject("update_layer_clip", { clip_id: CLIP, x: 0.2 })).toEqual({ kind: "file", path: "cut/overlays/motion-22.webm" });
  expect(await subject("trim", { item_id: ITEM, in_s: 1 })).toEqual(ofShot);
  expect(await subject("ripple_delete", { item_ids: [ITEM, ITEM] })).toEqual(ofShot);
  expect(await subject("ripple_delete", { item_ids: [ITEM, "gone"] })).toEqual({ kind: "item", count: 2 });
  expect(await subject("insert_items", { items: [{ shot: FOLDER }] })).toEqual(ofShot);
  expect(await subject("insert_items", { items: [{ title: "The end", duration_s: 2 }] })).toEqual({ kind: "item", count: 1 });
  expect(await subject("place_narration", { cues: [{ cue_id: CUE }] })).toEqual(ofCue);
  expect(await subject("place_narration", { cues: [{ cue_id: CUE }, { path: "voices/a.mp3" }] })).toEqual({ kind: "cue", count: 2 });
  expect(await subject("snap_cuts", { cuts: [{}, {}] })).toEqual({ kind: "cut", count: 2 });
  expect(await subject("update_review_note", { note_id: NOTE, reply: "done" })).toEqual({ kind: "file", path: "exports/film-03.mp4" });
  expect(await subject("update_review_note", { note_ids: [NOTE], accepted: true })).toEqual({ kind: "file", path: "exports/film-03.mp4" });
  expect(await subject("preview_motion_catalog", { items: ["lower-third", "stat"] })).toEqual({ kind: "catalog_item", count: 2 });
});

test("without an edit list, an item of the default cut is its shot", async () => {
  await film();
  await writeFile(join(root, "cut.json"), "{}");
  expect(await subject("update_item", { item_id: derivedItemId(0, { shot: SHOT }), mute: true })).toEqual(ofShot);
});

test("a job or batch is recorded as what it writes into", async () => {
  await film();
  const job = (id: string, target: string | null) =>
    db
      .prepare(
        "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES (?, ?, 'video_generate', 'queued', ?, '2026-11-01')",
      )
      .run(id, projectId, JSON.stringify({ folder: { target_id: target, target_kind: "shot" }, batch_id: "b1" }));
  job("j1", SHOT);
  job("j2", null);
  expect(await subject("cancel_jobs", { job_ids: ["j1"] })).toEqual(ofShot);
  expect(await subject("cancel_jobs", { batch_id: "b1" })).toEqual({ kind: "job", count: 2 });
  expect(await subject("cancel_jobs", { batch_id: "none" })).toEqual({ kind: "batch", count: 1 });
});

test("an input's text is never recorded, even under a key that names a subject", async () => {
  await film();
  const text = "A woman at the window says / no more";
  for (const key of [
    "shot",
    "scene_id",
    "asset",
    "character",
    "media_id",
    "path",
    "composition",
    "cue_id",
    "item_id",
    "clip_id",
    "note_id",
    "batch_id",
    "owner",
  ]) {
    const named = await subject("any_op", { [key]: text });
    expect(named?.count, key).toBe(1);
    expect(JSON.stringify(named)).not.toContain("window");
  }
  for (const input of [
    { prompt: text },
    { note: text },
    { text },
    { url: "https://example.com/a.mp4" },
    { name: text },
    { description: text },
  ])
    expect(await subject("any_op", input)).toBeUndefined();
  expect(JSON.stringify(await subject("import_media", { path: "https://example.com/a.mp4?key=secret" }))).not.toContain("example");
});

test("a project that cannot be read leaves a count, and never throws", async () => {
  await film();
  await writeFile(join(root, "cut.json"), "not json");
  expect(await subject("remove_cue", { cue_id: CUE })).toEqual({ kind: "cue", count: 1 });
  expect(await subject("split", { at_s: 3, clip_ids: [CLIP, ITEM, CUE] })).toEqual({ kind: "clip", count: 3 });
  expect(await callSubject("pin_take", { shot_id: SHOT }, { ...at(), scan: null as never })).toEqual({ kind: "shot", count: 1 });
  expect(await callSubject("trim", null, at())).toBeUndefined();
});

test("what a call removes is named, though the op has taken it away", async () => {
  await film();
  expect((await projectOp(projectId, "remove_cue", { cue_id: CUE })).error).toBeUndefined();
  const { result } = await projectOp(projectId, "list_activity", {});
  expect(result.calls[0]).toMatchObject({ op: "remove_cue", ok: true, subject: ofCue });
});

test("a dry run or plan is marked as one, and nothing else is", async () => {
  await film();
  expect((await projectOp(projectId, "delete_media", { media_id: `${FOLDER}/takes/take-01.mp4`, dry_run: true })).error).toBeUndefined();
  await projectOp(projectId, "set_budget", { max_usd: 5 });
  const { result } = await projectOp(projectId, "list_activity", {});
  expect(result.calls.map((call: { op: string; check?: boolean }) => [call.op, call.check])).toEqual([
    ["set_budget", undefined],
    ["delete_media", true],
  ]);
  expect([isDryRun({ plan: true }), isDryRun({ plan: false }), isDryRun({ dry_run: true }), isDryRun({}), isDryRun(null)]).toEqual([
    true,
    false,
    true,
    false,
    false,
  ]);
});

test("only a caller that named itself is named", async () => {
  const call = (headers: Record<string, string>) =>
    runOpRequest(
      new Request("http://127.0.0.1:3000/x", { method: "POST", headers, body: JSON.stringify({ max_usd: 5 }) }),
      "set_budget",
      projectId,
    );
  await call({ "user-agent": "curl/8.15.0" });
  await call({ "user-agent": "curl/8.15.0", "x-valryn-client": "claude-code/2.1" });
  expect(readAgentCalls(projectId, 10, db).map((row) => [row.client, row.named])).toEqual([
    ["claude-code/2.1", true],
    ["curl/8.15.0", undefined],
  ]);
});

test("calls stored before subjects had a kind still read: counts, ids, paths and names", async () => {
  await film();
  const rows = ["3 shots", "16 media", SHOT, mediaId(projectId, media("take-01.mp4")), "The Old Man", "voices/voice-77.mp3"];
  for (const named of rows) {
    db.prepare(
      "INSERT INTO activity_events (at, level, source, message, detail, project_id) VALUES (?, 'info', 'agent', 'review_media', ?, ?)",
    ).run(new Date().toISOString(), JSON.stringify({ ok: true, subject: named, client: "curl/8.15.0" }), projectId);
  }
  const { result } = await projectOp(projectId, "list_activity", {});
  expect(result.calls.map((call: { subject: object }) => call.subject).reverse()).toEqual([
    { kind: "shot", count: 3 },
    { kind: "file", count: 16 },
    ofShot,
    { kind: "file", path: `${FOLDER}/takes/take-01.mp4`, owner },
    { kind: "unknown", name: "The Old Man" },
    { kind: "file", path: "voices/voice-77.mp3" },
  ]);
});

test("a project keeps its latest agent calls and drops the oldest", () => {
  for (let i = 0; i < AGENT_ACTIVITY_KEEP + 5; i += 1) logAgentCall(projectId, { op: `op_${i}`, ok: true }, db);
  const calls = readAgentCalls(projectId, 1000, db);
  expect(calls).toHaveLength(AGENT_ACTIVITY_KEEP);
  expect(calls[0].op).toBe(`op_${AGENT_ACTIVITY_KEEP + 4}`);
  expect(calls.at(-1)!.op).toBe("op_5");
});

test("every op call, read or change, from the agent or the app, records its op, outcome and milliseconds, never its input", async () => {
  const { opTimingsWritten } = await import("../src/server/ops/timing");
  const { readFile } = await import("node:fs/promises");
  const file = join(root, "ops.jsonl");
  const before = process.env.VALRYN_OP_TIMINGS;
  process.env.VALRYN_OP_TIMINGS = file;
  try {
    await projectOp(projectId, "list_jobs", {});
    await projectOp(projectId, "set_favorite", { media_id: "images/none.png", favorite: true });
    await browserCall("set_budget", { max_usd: 98765.25 });
    await opTimingsWritten();
    const lines = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map(({ op, ok, caller, project }) => ({ op, ok, caller, project }))).toEqual([
      { op: "list_jobs", ok: true, caller: "agent", project: projectId },
      { op: "set_favorite", ok: false, caller: "agent", project: projectId },
      { op: "set_budget", ok: true, caller: "app", project: projectId },
    ]);
    for (const line of lines) expect(line.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(lines)).not.toContain("none.png");
    expect(JSON.stringify(lines)).not.toContain("98765.25");
  } finally {
    process.env.VALRYN_OP_TIMINGS = before;
  }
});

test("a full op timings log moves aside under a name that keeps its own", async () => {
  const { rotatedFile } = await import("../src/server/ops/timing");
  expect(rotatedFile(join("logs", "ops.jsonl"))).toBe(join("logs", "ops.1.jsonl"));
  expect(rotatedFile(join("logs", "timings.log"))).toBe(join("logs", "timings.log.1"));
});
