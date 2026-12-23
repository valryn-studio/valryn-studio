import { expect, test } from "vitest";
import { measuredModalCost, modalJobFormula } from "../src/server/queue/modal-cost";
import { costOf, costOnGpu } from "../src/server/cost";

test("measured Modal cost sums every complete GPU attempt at the full billed rate", () => {
  const cost = measuredModalCost({
    attempt: 2,
    gpu_attempts: [
      { attempt: 1, gpu_seconds: 20, complete: true },
      { attempt: 2, gpu_seconds: 30, complete: true },
    ],
  });
  expect(cost).toMatchObject({ basis: "measured", reason: null });
  expect(cost.usd).toBeCloseTo(costOf(50), 10);
});
test("a preempted attempt timed by its last heartbeat makes the total an estimate, not unknown", () => {
  const cost = measuredModalCost({
    attempt: 2,
    gpu_attempts: [
      { attempt: 1, gpu_seconds: 20, complete: false },
      { attempt: 2, gpu_seconds: 30, complete: true },
    ],
  });
  expect(cost).toMatchObject({ basis: "estimated" });
  expect(cost.usd).toBeCloseTo(costOf(50), 10);
});
test("each attempt is priced at the GPU it reported, and an unpriced GPU is unknown, not guessed", () => {
  const pro = "NVIDIA RTX PRO 6000 Blackwell Server Edition";
  const mixed = measuredModalCost({
    attempt: 2,
    gpu_attempts: [
      { attempt: 1, gpu_seconds: 20, complete: true, gpu: pro },
      { attempt: 2, gpu_seconds: 30, complete: true, gpu: "NVIDIA B200" },
    ],
  });
  expect(mixed.basis).toBe("measured");
  expect(mixed.usd).toBeCloseTo(costOnGpu(20, pro)! + costOnGpu(30, "NVIDIA B200")!, 10);
  expect(costOnGpu(20, pro)).toBeCloseTo(costOf(20), 10);
  expect(costOnGpu(30, "NVIDIA B200")! - costOf(30)).toBeCloseTo(30 * (0.001736 - 0.000842), 10);
  expect(
    measuredModalCost({ attempt: 1, gpu_attempts: [{ attempt: 1, gpu_seconds: 20, complete: true, gpu: "NVIDIA H100 80GB HBM3" }] }),
  ).toMatchObject({ usd: null, basis: null, reason: expect.stringMatching(/H100/) });
  expect(modalJobFormula([{ attempt: 1, gpu_seconds: 12.5, complete: true, gpu: "NVIDIA B200" }])).toMatch(
    /^12\.5s x .*\(B200 \$0\.001736/,
  );
});
test("missing timing or an unfinished final attempt stays unknown, never zero", () => {
  for (const state of [
    {},
    { attempt: 2, gpu_attempts: [{ attempt: 2, gpu_seconds: 20, complete: true }] },
    { attempt: 1, gpu_attempts: [{ attempt: 1, gpu_seconds: 20, complete: false }] },
  ]) {
    expect(measuredModalCost(state)).toMatchObject({ usd: null, basis: null });
  }
});

test("a Modal forecast is bounded by measured jobs of the same model, scaled for larger work or more references, never invented", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { getSchemaSql } = await import("../src/server/db/migrate");
  const { estimateFromHistory } = await import("../src/server/cost");
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(
    `INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'P', '2020')`,
  ).run();
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES (?, 'p', 'video_generate', 'done', ?, ?, ?, ?)`);
  const video = (duration_s: number, refs: number) =>
    JSON.stringify({
      routing: { provider: "modal", model_id: "MiniMax-H3" },
      width: 1344,
      height: 768,
      duration_s,
      reference_images: Array(refs).fill("x"),
    });
  // Two runs of the same 5.17 s clip, and a 6.58 s clip, as measured on the first film.
  insert.run("a", video(5.1667, 1), 0.1319, "measured", "2026-09-20");
  insert.run("b", video(5.1667, 1), 0.1368, "measured", "2026-09-21");
  insert.run("c", video(6.5833, 1), 0.2066, "measured", "2026-09-22");
  // An estimated (preempted) cost and a different model never seed a forecast.
  insert.run("d", video(20, 1), 0.001, "estimated", "2026-09-23");
  insert.run(
    "e",
    JSON.stringify({ routing: { provider: "modal", model_id: "other" }, width: 1344, height: 768, duration_s: 20 }),
    0.001,
    "measured",
    "2026-09-23",
  );
  const estimate = (duration_s: number, refs = 1, model = "MiniMax-H3") =>
    estimateFromHistory(db, "modal", "video_generate", {
      routing: { model_id: model },
      width: 1344,
      height: 768,
      duration_s,
      reference_images: Array(refs).fill("x"),
    }).totalUsd;

  // A clip the history already covers costs its most expensive run, plus margin.
  expect(estimate(5.1667)).toBe(0.1505);
  expect(estimate(3)).toBe(0.1505);
  // Between samples: the 5.17 s run scaled quadratically is tighter than the 6.58 s run.
  expect(estimate(6)).toBeCloseTo(0.1368 * (6 / 5.1667) ** 2 * 1.1, 3);
  // Longer than anything measured: scaled from the tightest sample, above both.
  expect(estimate(8)!).toBeGreaterThan(0.2066 * 1.1);
  // More references than any measured job scale the work by (1 + refs); the 6.58 s run is the tighter bound.
  expect(estimate(5.1667, 2)).toBeCloseTo(0.2066 * ((5.1667 * 3) / (6.5833 * 2)) ** 2 * 1.1, 3);
  // Fewer references are bounded by the run that had more.
  expect(estimate(5.1667, 0)).toBe(0.1505);
  // Another model stays unknown, not guessed.
  expect(estimate(5.1667, 1, "unmeasured")).toBeNull();
});

test("the Create bar Modal price is the forecast intake reserves, and unknown until a job is measured", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { getSchemaSql } = await import("../src/server/db/migrate");
  const { modalEstimateForSettings } = await import("../src/server/compute/modal-estimate");
  const { resolveVideoDimensions, resolveDuration } = await import("../src/media/dims");
  const { resolveGenerationRouting } = await import("../src/server/providers/routing");
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  const settings = { kind: "video", aspectRatio: "16:9", quality: "768p", durationS: "5", references: "1" };
  expect(modalEstimateForSettings(settings, db).estimate_usd).toBeNull();

  const routing = resolveGenerationRouting({ kind: "video", provider: "modal" }, db);
  db.prepare(
    `INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'P', '2020')`,
  ).run();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES ('m', 'p', 'video_generate', 'done', ?, 0.13, 'measured', '2026-09-26')`,
  ).run(
    JSON.stringify({
      routing,
      ...resolveVideoDimensions("16:9", "768p"),
      duration_s: resolveDuration(5).actual,
      reference_images: ["a"],
    }),
  );
  expect(modalEstimateForSettings(settings, db).estimate_usd).toBe(0.143);
  expect(() => modalEstimateForSettings({ ...settings, quality: "4K" }, db)).toThrow("quality");
});

test("a forecast ignores measured jobs from a GPU the deployment no longer runs", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { getSchemaSql } = await import("../src/server/db/migrate");
  const { estimateFromHistory, MODAL_ESTIMATE_MARGIN } = await import("../src/server/cost");
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(
    `INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'P', '2020')`,
  ).run();
  const params = JSON.stringify({ routing: { provider: "modal", model_id: "MiniMax-H3" }, width: 1344, height: 768, duration_s: 5 });
  const insert =
    db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at, finished_at, gpu_attempts_json)
    VALUES (?, 'p', 'video_generate', 'done', ?, ?, 'measured', ?, ?, ?)`);
  insert.run(
    "b200",
    params,
    0.5,
    "2026-01-01",
    "2026-01-01",
    JSON.stringify([{ attempt: 1, gpu_seconds: 266, complete: true, gpu: "NVIDIA B200" }]),
  );
  insert.run(
    "pro",
    params,
    0.2,
    "2026-01-02",
    "2026-01-02",
    JSON.stringify([{ attempt: 1, gpu_seconds: 206, complete: true, gpu: "NVIDIA RTX PRO 6000 Blackwell Server Edition" }]),
  );
  const estimate = estimateFromHistory(db, "modal", "video_generate", {
    width: 1344,
    height: 768,
    duration_s: 5,
    routing: { model_id: "MiniMax-H3" },
  });
  expect(estimate.sampleCount).toBe(1);
  expect(estimate.totalUsd).toBeCloseTo(0.2 * MODAL_ESTIMATE_MARGIN, 3);
});

test("an H3 sample counts the frames its graph rendered, not the longer duration its job recorded", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { getSchemaSql } = await import("../src/server/db/migrate");
  const { estimateFromHistory } = await import("../src/server/cost");
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(
    `INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'P', '2020')`,
  ).run();
  // Recorded as 5.17 s but its graph rendered 73 frames (3.04 s), as speech-guided takes once did.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES ('short', 'p', 'video_generate', 'done', ?, 0.06, 'measured', '2026-10-04')`,
  ).run(
    JSON.stringify({
      routing: { provider: "modal", model_id: "MiniMax-H3" },
      width: 1344,
      height: 768,
      duration_s: 5.1667,
      reference_images: ["x"],
      promptGraph: { 30: { class_type: "MiniMaxH3ReferenceToVideo", inputs: { length: 73 } } },
    }),
  );
  const five = estimateFromHistory(db, "modal", "video_generate", {
    routing: { model_id: "MiniMax-H3" },
    width: 1344,
    height: 768,
    duration_s: 5.1667,
    reference_images: ["x"],
  });
  // A 5.17 s take is more work than the sample did, so it is scaled up from it rather than priced at its cost.
  expect(five.totalUsd).toBeCloseTo(0.06 * (5.1667 / (73 / 24)) ** 2 * 1.1, 3);
});
