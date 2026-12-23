import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql, migrate } from "../src/server/db/migrate";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { laneOf } = await import("../src/server/queue/lanes");
const { getConcurrency, laneConcurrency, laneSlots, setConcurrency } = await import("../src/server/queue/concurrency");
const { listProviders, resolveGenerationRouting, resolveOperationRouting, RUNNINGHUB_REFUSAL } =
  await import("../src/server/providers/routing");
const { estimateFromHistory, MODAL_ESTIMATE_MARGIN } = await import("../src/server/cost");
const { validateWorkerDispatch } = await import("../src/server/queue/dispatch-rules");
const { runningHubCost, runningHubOutputs } = await import("../src/server/runninghub/jobs");
const { QWEN_TTS_MODEL, BREEZE_TTS_MODEL, DRAMA3_TTS_MODEL, RUNNINGHUB_COIN_USD } = await import("../src/providers/fixtures");
const { modalEstimateForSettings } = await import("../src/server/compute/modal-estimate");

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
});
afterEach(() => db.close());

/** RunningHub with a saved key and a passing test, selected for new work. */
function ready() {
  db.prepare("INSERT INTO settings (key, value) VALUES ('runninghub_api_key', 'k')").run();
  db.prepare("UPDATE backends SET last_status = 'connected', last_seen_at = datetime('now') WHERE id = 'runninghub-default'").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('generation_provider', ?)").run(
    JSON.stringify({ connection_id: "runninghub-default" }),
  );
}

it("is a provider of its own, not set up until a key is saved, with its own lane of five slots by default, up to twenty", () => {
  expect(listProviders(db).find((p) => p.provider === "runninghub")).toMatchObject({ id: "runninghub-default", status: "not_setup" });
  ready();
  expect(listProviders(db).find((p) => p.provider === "runninghub")).toMatchObject({ status: "available" });
  expect(laneOf("video_generate", "runninghub")).toBe("runninghub");
  expect(laneOf("image_generate", "runninghub")).toBe("runninghub");
  expect(getConcurrency(db).runninghub).toBe(3);
  expect(laneConcurrency(db, "runninghub")).toBe(3);
  expect(laneSlots("runninghub")).toBe(20);
  expect(setConcurrency(db, { runninghub: 20 }).runninghub).toBe(20);
  expect(laneConcurrency(db, "runninghub")).toBe(20);
  // FAL and Modal keep their own bound of 8: a stored 20 falls back to the default.
  setConcurrency(db, { fal: 20 });
  expect(getConcurrency(db).fal).toBe(2);
});

it("routes stills, takes and speech to the built-in Qwen Image, MiniMax H3 and Qwen3-TTS, and refuses music, sound and cutouts", () => {
  ready();
  expect(resolveGenerationRouting({ kind: "image" }, db)).toMatchObject({ provider: "runninghub", model_id: "qwen-image-2.1" });
  expect(resolveGenerationRouting({ kind: "video", mode: "Ref2VA" }, db)).toMatchObject({ provider: "runninghub", model_id: "MiniMax-H3" });
  expect(resolveOperationRouting("audio_tts", undefined, db)).toMatchObject({ provider: "runninghub", model_id: QWEN_TTS_MODEL });
  expect(() =>
    validateWorkerDispatch("audio_tts", { routing: { provider: "runninghub", model_id: QWEN_TTS_MODEL } }, "runninghub"),
  ).not.toThrow();
  expect(laneOf("audio_tts", "runninghub")).toBe("runninghub");
  for (const kind of ["music", "sfx"] as const) {
    expect(() => resolveOperationRouting("audio_generate", { audioKind: kind }, db)).toThrow(RUNNINGHUB_REFUSAL);
  }
  expect(() => resolveOperationRouting("video_matte", undefined, db)).toThrow(RUNNINGHUB_REFUSAL);
  // A job queued some other way is refused at dispatch too, before anything is sent.
  expect(() => validateWorkerDispatch("audio_generate", { routing: { provider: "runninghub" }, audio_kind: "sfx" }, "runninghub")).toThrow(
    RUNNINGHUB_REFUSAL,
  );
});

it("prices speech from measured RunningHub lines only, unknown until one exists", () => {
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'p', 'P', '2020')").run();
  const line = { routing: { model_id: QWEN_TTS_MODEL }, text: "x".repeat(60) };
  expect(estimateFromHistory(db, "runninghub", "audio_tts", line).totalUsd).toBeNull();
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES (?, 'p', 'audio_tts', 'done', ?, ?, 'measured', '2026-10-31')`);
  // A Modal line is a different price list and never seeds a RunningHub forecast.
  insert.run("modal-line", JSON.stringify({ ...line, routing: { provider: "modal", model_id: QWEN_TTS_MODEL } }), 0.05);
  expect(estimateFromHistory(db, "runninghub", "audio_tts", line).totalUsd).toBeNull();
  insert.run("rh-line", JSON.stringify({ ...line, routing: { provider: "runninghub", model_id: QWEN_TTS_MODEL } }), 0.0022);
  const estimate = estimateFromHistory(db, "runninghub", "audio_tts", line);
  expect(estimate.totalUsd).toBe(Math.ceil(0.0022 * MODAL_ESTIMATE_MARGIN * 10_000) / 10_000);
  expect(estimate.reason).toMatch(/RunningHub/);
});

it("prices from measured RunningHub jobs of the same model only, unknown until one exists", () => {
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'p', 'P', '2020')").run();
  const work = { routing: { model_id: "MiniMax-H3" }, width: 1344, height: 768, duration_s: 5.1667, reference_images: ["x"] };
  expect(estimateFromHistory(db, "runninghub", "video_generate", work).totalUsd).toBeNull();
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES (?, 'p', 'video_generate', 'done', ?, ?, 'measured', '2026-10-28')`);
  insert.run("rh", JSON.stringify({ ...work, routing: { provider: "runninghub", model_id: "MiniMax-H3" } }), 0.0182);
  // A Modal job of the same work is a different price list and never seeds a RunningHub forecast.
  insert.run("modal", JSON.stringify({ ...work, routing: { provider: "modal", model_id: "MiniMax-H3" } }), 0.25);
  const estimate = estimateFromHistory(db, "runninghub", "video_generate", work);
  // Its own measured run plus the margin, rounded up to 1/100 cent.
  expect(estimate.totalUsd).toBe(Math.ceil(0.0182 * MODAL_ESTIMATE_MARGIN * 10_000) / 10_000);
  expect(estimate.reason).toMatch(/RunningHub/);
});

it("turns credits into a measured cost, and a missing count into an unknown one", () => {
  expect(runningHubCost(38.76, 228, 0.0015)).toMatchObject({ usd: 0.05814, basis: "measured" });
  expect(runningHubCost(null, 430, 0.0003)).toMatchObject({ usd: null, basis: null });
  // Settled from an older coin balance: billed, so never unknown.
  const coins = runningHubCost(null, 430, 0.0015, 86);
  expect(coins).toMatchObject({ basis: "measured" });
  expect(coins.usd).toBeCloseTo(86 * RUNNINGHUB_COIN_USD, 6);
  expect(coins.reason).toMatch(/86 coins/);
  // Credits win when a task reports both.
  expect(runningHubCost(10, null, 0.0015, 86).usd).toBeCloseTo(0.015, 6);
});

it("forecasts Breeze speech from Breeze lines, never from Qwen3-TTS ones", () => {
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'p', 'P', '2020')").run();
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES (?, 'p', 'audio_tts', 'done', ?, ?, 'measured', '2026-11-08')`);
  const line = (model_id: string) => JSON.stringify({ text: "x".repeat(60), routing: { provider: "runninghub", model_id } });
  insert.run("qwen-line", line(QWEN_TTS_MODEL), 0.0022);
  const ask = (engine?: string) =>
    modalEstimateForSettings({ kind: "speech", aspectRatio: null, quality: null, characters: "60", provider: "runninghub", engine }, db)
      .estimate_usd;
  expect(ask()).not.toBeNull();
  expect(ask("breeze")).toBeNull();
  insert.run("breeze-line", line(BREEZE_TTS_MODEL), 0.01);
  expect(ask("breeze")).toBeCloseTo(0.01 * MODAL_ESTIMATE_MARGIN, 3);
  // Drama 3 from its own lines only.
  expect(ask("drama")).toBeNull();
  insert.run("drama-line", line(DRAMA3_TTS_MODEL), 0.02);
  expect(ask("drama")).toBeCloseTo(0.02 * MODAL_ESTIMATE_MARGIN, 3);
  expect(() => ask("whisper")).toThrow(/engine/);
});

it("gives a task's files the shape of ComfyUI history, keyed by the node that saved them", () => {
  const { outputs, urls } = runningHubOutputs([
    { url: "https://cdn.example/x/output/valryn/Take_00001_.mp4", nodeId: "70", fileType: "mp4" },
  ]);
  expect(outputs).toEqual({ "70": { images: [{ filename: "Take_00001_.mp4", subfolder: "", type: "output" }] } });
  expect(urls.get("Take_00001_.mp4")).toBe("https://cdn.example/x/output/valryn/Take_00001_.mp4");
});

it("keeps the schema able to hold a RunningHub connection", () => {
  const fresh = new Database(":memory:");
  fresh.exec(getSchemaSql());
  expect(() =>
    fresh.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('r', 'RunningHub', 'runninghub', 'https://www.runninghub.ai')").run(),
  ).not.toThrow();
  fresh.close();
});
