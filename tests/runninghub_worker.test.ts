import { it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import path from "path";
import { getSchemaSql } from "../src/server/db/migrate";
import { MEDIA_ROOT } from "../src/server/media/paths";
import { RunningHubQueueFull } from "../src/server/runninghub/client";
import { forgetRunningHubUploads, runningHubFull } from "../src/server/runninghub/jobs";
import { RUNNINGHUB_CREDIT_USD, QWEN_STILLS_MODEL, QWEN_TTS_MODEL } from "../src/providers/fixtures";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { createProject, projectRoot } = await import("./helpers/project");
const { JobQueueWorker } = await import("../src/server/queue/worker");

// A 1×1 PNG, so the stored still can be measured like a real one.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const JOB = "6f1c2b8e-4d3a-4b5c-9e7f-1a2b3c4d5e6f";
const ROUTING = { schema_version: 2, provider: "runninghub", connection_id: "runninghub-default", model_id: QWEN_STILLS_MODEL };
const GRAPH = {
  "10": { class_type: "UNETLoader", inputs: { unet_name: "qwen.safetensors", weight_dtype: "default" } },
  "20": { class_type: "KSampler", inputs: { model: ["10", 0] } },
  "60": { class_type: "SaveImage", inputs: { images: ["20", 0], filename_prefix: "valryn/still" } },
};

let worker: any;
let projectId: string;

/** A RunningHub client whose task answers come from `states`, one per status read. */
function fakeClient(states: any[], overrides: Record<string, any> = {}) {
  return {
    upload: vi.fn(async (file: string) => `api/${path.basename(file)}`),
    create: vi.fn(async () => "task-1"),
    state: vi.fn(async () => (states.length > 1 ? states.shift() : states[0])),
    cancel: vi.fn(async () => {}),
    download: vi.fn(async (_url: string, destination: string) => {
      await fs.writeFile(destination, PNG);
    }),
    ...overrides,
  };
}

function queue(params: Record<string, unknown> = {}) {
  db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,created_at) VALUES(?,?,'image_generate','queued',?,'now')").run(
    JOB,
    projectId,
    JSON.stringify({ sketch: true, prompt: "A still", routing: ROUTING, promptGraph: GRAPH, ...params }),
  );
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(JOB);
}
const row = () =>
  db
    .prepare("SELECT status, remote_id, started_at, cost_usd, cost_basis, cost_reason, error, output_path FROM jobs WHERE id = ?")
    .get(JOB) as any;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  forgetRunningHubUploads();
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  projectId = createProject({ name: "P" }, db).id;
  db.prepare(
    "INSERT INTO backends(id,name,kind,url,is_active) VALUES('runninghub-default','RunningHub','runninghub','https://www.runninghub.ai',0)",
  ).run();
  worker = new JobQueueWorker(false);
  worker.runningHubPollMs = 5;
});
afterEach(async () => {
  worker.stopPolling();
  db.close();
  vi.restoreAllMocks();
  await fs.rm(path.join(MEDIA_ROOT, projectId), { recursive: true, force: true });
});

it("submits the graph with comfy-kitchen attention, lands the still and records the credits it cost", async () => {
  const client = fakeClient([
    { status: "running" },
    {
      status: "completed",
      credits: 16,
      seconds: 79,
      files: [{ url: "https://cdn.example/out/valryn/still_00001_.png", nodeId: "60", fileType: "png" }],
    },
  ]);
  await worker.processRunningHubJob(queue(), db, client);

  const [graph, options] = client.create.mock.calls[0] as any[];
  expect(Object.values(graph).some((node: any) => node.class_type === "ModelAttentionBackend")).toBe(true);
  expect(options).toEqual({ workflowId: expect.any(String), instanceType: "default" });
  const done = row();
  expect(done.error).toBeNull();
  expect(done).toMatchObject({ status: "done", remote_id: "task-1", cost_basis: "measured" });
  expect(done.cost_usd).toBeCloseTo(16 * RUNNINGHUB_CREDIT_USD, 6);
  expect(done.cost_reason).toMatch(/16 credits/);
  const stills = await fs.readdir(path.join(projectRoot(projectId, db), "unassigned", "images"));
  expect(stills.filter((name) => name.endsWith(".png"))).toHaveLength(1);
});

it("leaves the job queued, untouched, when every slot of the plan is busy", async () => {
  const client = fakeClient([], {
    create: vi.fn(async () => {
      throw new RunningHubQueueFull();
    }),
  });
  await worker.processRunningHubJob(queue(), db, client);
  expect(row()).toMatchObject({ status: "queued", remote_id: null, started_at: null, error: null });
  expect(runningHubFull()).toBe(true);
});

it("fails a submit whose answer never came, saying to check RunningHub, and never sends it again", async () => {
  const lost = Object.assign(new Error("socket hang up"), { unanswered: true });
  const client = fakeClient([], {
    create: vi.fn(async () => {
      throw lost;
    }),
  });
  await worker.processRunningHubJob(queue(), db, client);
  expect(row().status).toBe("failed");
  expect(row().error).toMatch(/Check runninghub\.ai before queueing this again/);
  expect(client.create).toHaveBeenCalledTimes(1);
});

it("a submit refused before the task starts records no time, not the time since the slot's last job began", async () => {
  // The slot's last job started an hour ago; this one is refused (no paid points) before RunningHub accepts it.
  worker.currentJobStartedMs = Date.now() - 3_600_000;
  const client = fakeClient([], {
    create: vi.fn(async () => {
      throw new Error("Insufficient paid points.");
    }),
  });
  await worker.processRunningHubJob(queue(), db, client);
  expect(db.prepare("SELECT status, exec_ms FROM jobs WHERE id = ?").get(JOB)).toEqual({ status: "failed", exec_ms: null });
});

it("uploads a take's references side by side", async () => {
  const dir = path.join(MEDIA_ROOT, projectId);
  await fs.mkdir(dir, { recursive: true });
  await Promise.all(["a.png", "b.png"].map((name) => fs.writeFile(path.join(dir, name), PNG)));
  const graph = {
    ...GRAPH,
    "100": { class_type: "LoadImage", inputs: { image: `/data/assets/${projectId}/a.png` } },
    "101": { class_type: "LoadImage", inputs: { image: `/data/assets/${projectId}/b.png` } },
  };
  // Each upload answers only once both have started: one after another, the first would never finish.
  let started = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = fakeClient(
    [{ status: "completed", credits: 16, seconds: 70, files: [{ url: "https://cdn.example/a.png", nodeId: "60", fileType: "png" }] }],
    {
      upload: vi.fn(async (file: string) => {
        if (++started === 2) release();
        await Promise.race([both, new Promise((_, reject) => setTimeout(() => reject(new Error("uploads ran one at a time")), 500))]);
        return `api/${path.basename(file)}`;
      }),
    },
  );
  await worker.processRunningHubJob(queue({ promptGraph: graph }), db, client);
  expect(row().error).toBeNull();
  const sent = (client.create.mock.calls[0] as any[])[0];
  expect([sent["100"].inputs.image, sent["101"].inputs.image]).toEqual(["api/a.png", "api/b.png"]);
});

it("records a failed task as unbilled and fails the job with its reason", async () => {
  const client = fakeClient([{ status: "failed", error: "UNETLoader #10: No such file" }]);
  await worker.processRunningHubJob(queue(), db, client);
  expect(row()).toMatchObject({ status: "failed", cost_usd: 0, cost_basis: "measured" });
  expect(row().error).toMatch(/No such file/);
});

it("cancels the task there when the job is canceled while it renders", async () => {
  let reads = 0;
  const client = fakeClient([], {
    state: vi.fn(async () => {
      if (++reads === 2) await worker.cancelJob(JOB);
      return { status: "running" };
    }),
  });
  await worker.processRunningHubJob(queue(), db, client);
  expect(row().status).toBe("canceled");
  expect(client.cancel).toHaveBeenCalledWith("task-1");
});

it("keeps the task id of a job canceled during its submit when RunningHub refuses the cancel, so recovery sends it again", async () => {
  const client = fakeClient([{ status: "running" }], {
    create: vi.fn(async () => {
      db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = ?").run(JOB);
      return "task-1";
    }),
    cancel: vi.fn(async () => {
      throw new Error("ECONNRESET");
    }),
  });
  await worker.processRunningHubJob(queue(), db, client);
  // Recovery picks up canceled rows that still hold a remote id and sends their cancel again.
  expect(row()).toMatchObject({ status: "canceled", remote_id: "task-1" });
  expect(client.cancel).toHaveBeenCalledWith("task-1");
});

it("lands a speech task's FLAC as a voice in the project's voices/", async () => {
  // A tenth of a second of 16-bit mono silence, so the stored clip can be probed like a real one.
  const pcm = Buffer.alloc(4800);
  const wav = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from(Uint32Array.of(36 + pcm.length).buffer),
    Buffer.from("WAVEfmt "),
    Buffer.from(Uint32Array.of(16).buffer),
    Buffer.from(Uint16Array.of(1, 1).buffer),
    Buffer.from(Uint32Array.of(24000, 48000).buffer),
    Buffer.from(Uint16Array.of(2, 16).buffer),
    Buffer.from("data"),
    Buffer.from(Uint32Array.of(pcm.length).buffer),
    pcm,
  ]);
  const graph = {
    "30": { class_type: "FB_Qwen3TTSVoiceDesign", inputs: { text: "A line.", instruct: "A calm voice.", model_choice: "1.7B" } },
    "40": { class_type: "SaveAudio", inputs: { audio: ["30", 0], filename_prefix: "Valryn_Speech" } },
  };
  db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,created_at) VALUES(?,?,'audio_tts','queued',?,'now')").run(
    JOB,
    projectId,
    JSON.stringify({
      routing: { ...ROUTING, model_id: QWEN_TTS_MODEL },
      model_id: QWEN_TTS_MODEL,
      text: "A line.",
      voice_design: "A calm voice.",
      language_code: "en",
      folder: { target_id: null, target_kind: null, subfolder: "voices", role: "voice" },
      promptGraph: graph,
      checkpoint: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
    }),
  );
  const client = fakeClient(
    [
      {
        status: "completed",
        credits: 8,
        seconds: 39,
        files: [{ url: "https://cdn.example/out/Valryn_Speech_00001_.flac", nodeId: "40", fileType: "flac" }],
      },
    ],
    {
      download: vi.fn(async (_url: string, destination: string) => {
        await fs.writeFile(destination, wav);
      }),
    },
  );
  await worker.processRunningHubJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(JOB), db, client);

  const done = row();
  expect(done.error).toBeNull();
  expect(done).toMatchObject({ status: "done", cost_basis: "measured" });
  expect(done.cost_usd).toBeCloseTo(8 * RUNNINGHUB_CREDIT_USD, 6);
  const voices = await fs.readdir(path.join(projectRoot(projectId, db), "voices"));
  expect(voices.filter((name) => name.endsWith(".flac"))).toHaveLength(1);
});

it("uploads each reference once and names it by the uploaded file in the graph", async () => {
  const dir = path.join(MEDIA_ROOT, projectId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "ref.png"), PNG);
  const stored = `/data/assets/${projectId}/ref.png`;
  const graph = { ...GRAPH, "100": { class_type: "LoadImage", inputs: { image: stored } } };
  const client = fakeClient([
    { status: "completed", credits: 16, seconds: 70, files: [{ url: "https://cdn.example/a.png", nodeId: "60", fileType: "png" }] },
  ]);
  await worker.processRunningHubJob(queue({ promptGraph: graph }), db, client);
  expect(client.upload).toHaveBeenCalledTimes(1);
  const sent = (client.create.mock.calls[0] as any[])[0];
  expect(sent["100"].inputs.image).toBe("api/ref.png");
});

it("is already running, with no task id, while its submit is in flight, so a restart never submits it twice", async () => {
  let during: any;
  const client = fakeClient([], {
    create: vi.fn(async () => {
      during = row();
      throw new RunningHubQueueFull();
    }),
  });
  await worker.processRunningHubJob(queue(), db, client);
  expect(during).toMatchObject({ status: "running", remote_id: null, started_at: null });

  // The app stopped there: recovery fails the job and names where to look.
  db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(JOB);
  await worker.reconcileInFlight(db);
  expect(row().status).toBe("failed");
  expect(row().error).toMatch(/Check runninghub\.ai before queueing it again/);
});

it("never submits a job canceled while its inputs were uploading", async () => {
  const client = fakeClient([]);
  const job = queue();
  db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = ?").run(JOB);
  await worker.processRunningHubJob(job, db, client);
  expect(client.create).not.toHaveBeenCalled();
  expect(row().status).toBe("canceled");
});
