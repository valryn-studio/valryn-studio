import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

vi.mock("../src/server/queue/worker", () => ({
  getQueueWorker: () => ({ notify: vi.fn() }),
  queueWorkerCreatedAt: () => 0,
}));

const { migrate } = await import("../src/server/db/migrate");
const { getSetting, setSetting } = await import("../src/server/db/accessors/settings");
const { getBackendByKind, upsertBackend } = await import("../src/server/db/accessors/backends");
const { listProviders, setRememberedProvider } = await import("../src/server/providers/routing");
const { removeConnection } = await import("../src/server/ops/studio");

const status = (db: Database.Database, provider: string) => listProviders(db).find((p) => p.provider === provider)?.status;
const remove = (db: Database.Database, provider: "local" | "modal" | "fal" | "runninghub") =>
  removeConnection.run({ provider }, { db } as never);

function queueJob(db: Database.Database, provider: string, jobStatus: string) {
  db.prepare(
    "INSERT OR IGNORE INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'D:/qa', 'QA', datetime('now'))",
  ).run();
  db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES (?, 'p1', 'image_generate', ?, ?, datetime('now'))",
  ).run(`job-${provider}-${jobStatus}`, jobStatus, JSON.stringify({ routing: { provider } }));
}

describe("remove_connection", () => {
  let db: Database.Database;
  const originalFalKey = process.env.FAL_KEY;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    delete process.env.FAL_KEY;
    setSetting("runninghub_api_key", "rh-key", db);
    setSetting("fal_api_key", "fal-key", db);
    setSetting("modal_workspace", "studio", db);
    setSetting("modal_token_id", "wk-1", db);
    setSetting("modal_token_secret", "ws-1", db);
    upsertBackend(
      {
        id: "modal-studio",
        name: "Modal",
        kind: "modal",
        url: "https://studio--valryn-studio-job-control.modal.run",
        is_active: 0,
        last_status: "connected",
      },
      db,
    );
    setRememberedProvider("runninghub", db);
  });

  afterEach(() => {
    db.close();
    if (originalFalKey === undefined) delete process.env.FAL_KEY;
    else process.env.FAL_KEY = originalFalKey;
  });

  it("forgets a key provider's key and its last test, keeping its row", async () => {
    upsertBackend(
      { id: "fal-default", name: "FAL.AI", kind: "fal", url: "https://fal.ai", is_active: 0, last_status: "failed", last_error: "401" },
      db,
    );
    expect(await remove(db, "fal")).toMatchObject({ provider: "fal", removed: true, status: "not_setup" });
    expect(getSetting("fal_api_key", db)).toBeFalsy();
    expect(getBackendByKind("fal", db)).toMatchObject({ last_status: "configured", last_error: null });
  });

  it("forgets Modal's sign-in and its connection row", async () => {
    await remove(db, "modal");
    expect(getSetting("modal_token_secret", db)).toBeFalsy();
    expect(getSetting("modal_workspace", db)).toBeFalsy();
    expect(getBackendByKind("modal", db)).toBeNull();
    expect(status(db, "modal")).toBe("not_setup");
  });

  it("forgets Local's address", async () => {
    await remove(db, "local");
    expect(getBackendByKind("local", db)).toBeNull();
    expect(status(db, "local")).toBe("not_setup");
  });

  it("refuses the selected provider", async () => {
    await expect(remove(db, "runninghub")).rejects.toMatchObject({ status: 409 });
    expect(getSetting("runninghub_api_key", db)).toBe("rh-key");
  });

  it("refuses while a job on that provider is queued or running, and allows it once they finish", async () => {
    queueJob(db, "modal", "running");
    await expect(remove(db, "modal")).rejects.toMatchObject({ status: 409 });
    expect(getBackendByKind("modal", db)).not.toBeNull();
    db.prepare("UPDATE jobs SET status = 'done'").run();
    await remove(db, "modal");
    expect(getBackendByKind("modal", db)).toBeNull();
    // The finished job stays.
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(1);
  });

  it("refuses a provider that is not set up, and FAL set by the environment", async () => {
    await remove(db, "fal");
    await expect(remove(db, "fal")).rejects.toMatchObject({ status: 409 });
    process.env.FAL_KEY = "env-key";
    await expect(remove(db, "fal")).rejects.toMatchObject({ status: 409 });
  });
});
