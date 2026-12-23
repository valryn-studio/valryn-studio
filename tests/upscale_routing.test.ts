import { it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { upsertBackend } from "../src/server/db/accessors/backends";
import { setRememberedProvider } from "../src/server/providers/routing";
import { enqueueUpscale } from "../src/server/queue/intake";
import { resolveUpscaler } from "../src/server/media/upscalers";
import { chooseUpscale } from "../src/server/ops/lib/upscale";
import { STUDIO_OPS } from "../src/server/ops/studio";

let db: Database.Database;
const projectId = "upscale-routing-project";

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, 'Upscale', '2026-01-01')").run(
    projectId,
    "D:/upscale-routing",
  );
});

afterEach(() => db.close());

const frame = { width: 3840, height: 2160 };

// The worker runs RTX VSR and the detail pass on the connection the routing names; without one every such upscale fails at its first graph.
it("queues an upscale on the Local connection whatever provider is selected", () => {
  upsertBackend(
    {
      id: "modal-default",
      name: "Modal",
      kind: "modal",
      url: "https://example--valryn.modal.run",
      is_active: 1,
      last_status: "connected",
      last_error: null,
      last_test_level: null,
      models_dir: null,
    },
    db,
  );
  setRememberedProvider("modal-default", db);
  for (const detail of [false, true]) {
    const queued = enqueueUpscale({
      projectId,
      mode: "media",
      source: `videos/take-0${detail ? 2 : 1}.mp4`,
      target: "2160p",
      upscaler: "rtx-vsr",
      detail,
      outputFrames: 72,
      frame,
      db,
    });
    const row = db.prepare("SELECT backend_id, params_json FROM jobs WHERE id = ?").get(queued.jobId) as {
      backend_id: string | null;
      params_json: string;
    };
    expect(JSON.parse(row.params_json).routing).toMatchObject({ provider: "local", connection_id: "local-default" });
    expect(row.backend_id).toBe("local-default");
  }
});

// The upscaler and detail are part of the request: the same video asked of each is separate work, each recorded.
it("records the upscaler and detail, so each combination of one video is its own job", () => {
  const ask = (upscaler: "topaz-proteus" | "rtx-vsr", detail: boolean | "seedvr2-7b-int8" | "topaz-starlight" = false) =>
    enqueueUpscale({
      projectId,
      mode: "media",
      source: "videos/take-01.mp4",
      target: "2160p",
      upscaler,
      detail,
      outputFrames: 72,
      frame,
      db,
    });
  const proteus = ask("topaz-proteus");
  const rtx = ask("rtx-vsr");
  const seedvr2 = ask("topaz-proteus", true);
  const starlight = ask("topaz-proteus", "topaz-starlight");
  expect(new Set([proteus.jobId, rtx.jobId, seedvr2.jobId, starlight.jobId]).size).toBe(4);
  expect(ask("topaz-proteus")).toMatchObject({ jobId: proteus.jobId, reused: true });
  expect(ask("topaz-proteus", "seedvr2-7b-int8")).toMatchObject({ jobId: seedvr2.jobId, reused: true });
  const params = (id: string) =>
    JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(id) as { params_json: string }).params_json);
  expect(params(proteus.jobId)).toMatchObject({ upscaler: "topaz-proteus", detail: false, routing: { model_id: "topaz-proteus" } });
  expect(params(rtx.jobId)).toMatchObject({ upscaler: "rtx-vsr", detail: false, routing: { model_id: "rtx-vsr" } });
  expect(params(seedvr2.jobId)).toMatchObject({
    upscaler: "topaz-proteus",
    detail: "seedvr2-7b-int8",
    routing: { model_id: "seedvr2-7b-int8" },
  });
  expect(params(starlight.jobId)).toMatchObject({
    upscaler: "topaz-proteus",
    detail: "topaz-starlight",
    routing: { model_id: "topaz-starlight" },
  });
});

// Auto is Proteus only when Topaz is ready; an explicit choice is never changed.
it("resolves auto to Proteus when Topaz is ready, else RTX VSR, and keeps explicit choices", () => {
  expect(resolveUpscaler("auto", true)).toBe("topaz-proteus");
  expect(resolveUpscaler("auto", false)).toBe("rtx-vsr");
  expect(resolveUpscaler("topaz-proteus", false)).toBe("topaz-proteus");
  expect(resolveUpscaler("rtx-vsr", true)).toBe("rtx-vsr");
});

// Each upscale chooses for itself; there is no studio default: a call naming neither gets auto without detail.
it("upscales with auto and no detail when the call names neither, and keeps what it names", () => {
  expect(chooseUpscale(undefined, undefined)).toEqual({ upscaler: resolveUpscaler("auto"), detail: false });
  expect(chooseUpscale("rtx-vsr", true)).toEqual({ upscaler: "rtx-vsr", detail: "seedvr2-7b-int8" });
  expect(chooseUpscale("topaz-proteus", "starlight")).toEqual({ upscaler: "topaz-proteus", detail: "topaz-starlight" });
  expect(STUDIO_OPS.map((op) => op.name)).not.toContain("set_upscale_defaults");
});
