import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { falErrorMessage } from "../src/server/fal/error-message";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const subscribe = vi.fn();
const status = vi.fn();
const result = vi.fn();
vi.mock("@fal-ai/client", () => ({ fal: { config: vi.fn(), subscribe, queue: { status, result }, storage: { upload: vi.fn() } } }));
const { JobQueueWorker } = await import("../src/server/queue/worker");
const { recoverFalJob } = await import("../src/server/fal/client");
const { createProject } = await import("./helpers/project");

const LIKENESS = "The images or videos provided may contain likenesses of real people.";
/** As FAL's client throws it: the reason is only in the body. */
const refusal = (msg = LIKENESS) =>
  Object.assign(new Error("Unprocessable Entity"), {
    name: "ValidationError",
    status: 422,
    body: { detail: [{ loc: ["body", "image_url"], msg, type: "content_policy_violation", input: "https://f/secret-file.png" }] },
  });

describe("falErrorMessage", () => {
  it("gives FAL's reason and the input it is about, never the input itself", () => {
    expect(falErrorMessage(refusal())).toBe(`FAL.AI: ${LIKENESS} (image_url)`);
  });

  it("reads a plain detail, says a repeated reason once, and caps a long one", () => {
    expect(falErrorMessage({ message: "Forbidden", body: { detail: "Exhausted balance." } })).toBe("FAL.AI: Exhausted balance.");
    expect(falErrorMessage({ message: "x", body: { detail: [{ msg: "Too long" }, { msg: "Too long" }] } })).toBe("FAL.AI: Too long");
    expect(falErrorMessage(refusal("a".repeat(5000)))).toHaveLength(1000);
  });

  it("keeps the error's own message when the body gives no reason", () => {
    for (const body of [undefined, null, {}, { detail: [] }, { detail: [{ msg: " " }] }, { detail: { code: 1 } }])
      expect(falErrorMessage({ message: "Unprocessable Entity", body })).toBe("Unprocessable Entity");
    expect(falErrorMessage("socket closed")).toBe("socket closed");
  });
});

describe("a take FAL refuses", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    db = new Database(":memory:");
    db.exec(getSchemaSql());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it("fails with FAL's reason in the job and the log, any key in it redacted", async () => {
    const projectId = createProject({ name: "P" }, db).id;
    const endpoint = "alibaba/happy-wan/text-to-video";
    const params = {
      routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: endpoint, workflow_id: "happywan" },
      workflow: { id: "happywan", name: "HappyWan", runtime: "fal", endpoint, input: { prompt: "{{prompt}}" }, resolution: "480p" },
      snapshot: {
        identity: { project_id: projectId },
        mode: "T2VA",
        text: { prompt: "A door." },
        output: { duration_s: 5, quality: "480p", aspect_ratio: "16:9" },
        media: { references: [], guide_audio: null, frame_anchors: { start: null, end: null } },
      },
      duration_s: 5,
    };
    db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,created_at) VALUES('j',?,'video_generate','queued',?,'now')").run(
      projectId,
      JSON.stringify(params),
    );
    subscribe.mockImplementation(async (_endpoint, options) => {
      options.onEnqueue("request-1");
      throw refusal(`${LIKENESS} api_key=abcdefgh12345678`);
    });
    const worker: any = new JobQueueWorker(false);
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id='j'").get(), db, null, "test-key");
    const row = db.prepare("SELECT status, error FROM jobs WHERE id='j'").get() as { status: string; error: string };
    expect(row.status).toBe("failed");
    expect(row.error).toContain(`FAL.AI: ${LIKENESS}`);
    expect(row.error).not.toContain("abcdefgh12345678");
    expect(String(logged.mock.calls[0][0])).toContain(LIKENESS);
    expect(String(logged.mock.calls[0][0])).not.toContain("abcdefgh12345678");
    worker.stopPolling();
  });

  it("is reported with the same reason when the refusal is collected after a restart", async () => {
    status.mockResolvedValue({ status: "COMPLETED" });
    result.mockRejectedValue(refusal());
    const recovered = await recoverFalJob("alibaba/happy-wan/image-to-video", "request-1", "test-key");
    expect(recovered.status).toBe("FAILED");
    expect((recovered as { error: string }).error).toContain(LIKENESS);
  });
});
