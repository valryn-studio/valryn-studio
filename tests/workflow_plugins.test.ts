import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Video workflow plugins end to end: a plugin file is validated, chosen into
  the routing snapshot, queued through intake.ts with its own copy of what it
  sends, and dispatched by the real worker against a mocked FAL transport.
  A plugin never falls back to the built-in model.
*/

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/fal/client", () => ({
  generateImageWithFal: vi.fn(),
  generateVideoWithFal: vi.fn(),
  generateReferenceVideoWithFal: vi.fn(),
  generateVideoWithFalWorkflow: vi.fn(),
  generateSpeechWithFal: vi.fn(),
  cloneVoiceWithFal: vi.fn(),
  designVoiceWithFal: vi.fn(),
  generateAudioWithFal: vi.fn(),
  downloadMediaFile: vi.fn(),
  resolveFalApiKey: () => "test-fal-key",
  recoverFalJob: vi.fn(),
  cancelFalJob: vi.fn(),
  isTerminalFalError: () => true,
  isAuthFalError: () => false,
  getFalBilling: vi.fn(),
}));
vi.mock("../src/server/media/probe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/media/probe")>()),
  probeVideoAsync: vi.fn(),
}));

const fal = await import("../src/server/fal/client");
const probe = await import("../src/server/media/probe");
const plugins = await import("../src/server/workflows/plugins");
const { JobQueueWorker, getQueueWorker } = await import("../src/server/queue/worker");
const generation = {
  ...(await import("../src/server/ops/generation/images")),
  ...(await import("../src/server/ops/generation/prices")),
  ...(await import("../src/server/ops/generation/videos")),
};
const { resolveGenerationRouting, setRememberedProvider } = await import("../src/server/providers/routing");
const { estimateFalVideoCost } = await import("../src/providers/fal-cost");
const { FAL_ENDPOINTS } = await import("../src/providers/fixtures");
const { registerProjectRoot } = await import("../src/server/project-fs/registry");

const SEEDANCE_FRAMES = "bytedance/seedance-2.5/image-to-video";
const roots: string[] = [];
let worker: any;
let root: string;
let workflowsDir: string;
let personalDir: string;
let projectId: string;
const ids = { hero: crypto.randomUUID(), scene: crypto.randomUUID(), shot: crypto.randomUUID() };
const shotDir = () => join(root, "scenes", "01-start", "shots", "01-intro");

/** A ComfyUI API export with a LoadImage start frame and a noise seed. */
const comfyPlugin = (inputs: Record<string, [string, string]>) => ({
  id: "my-comfy",
  name: "My Comfy",
  kind: "video",
  duration_s: [2, 10],
  runtime: {
    type: "comfyui",
    graph: {
      "1": { class_type: "CLIPTextEncode", inputs: { text: "placeholder" } },
      "2": { class_type: "LoadImage", inputs: { image: "example.png" } },
      "3": { class_type: "KSampler", inputs: { seed: 0, positive: ["1", 0] } },
      "4": { class_type: "SaveVideo", inputs: { video: ["3", 0] } },
    },
    inputs,
  },
});

async function writePlugin(name: string, body: unknown) {
  await writeFile(join(workflowsDir, name), typeof body === "string" ? body : JSON.stringify(body));
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(getQueueWorker(), "tick").mockImplementation(async () => {});
  root = await mkdtemp(join(tmpdir(), "valryn-plugins-"));
  // A disposable copy of config/workflows, so a test's own files never touch the install.
  workflowsDir = await mkdtemp(join(tmpdir(), "valryn-workflows-"));
  // An empty personal folder, so this installation's own plugins never reach a test.
  personalDir = await mkdtemp(join(tmpdir(), "valryn-personal-workflows-"));
  roots.push(root, workflowsDir, personalDir);
  await cp(join(process.cwd(), "config", "workflows"), workflowsDir, { recursive: true });
  process.env.VALRYN_WORKFLOWS_DIR = workflowsDir;
  process.env.VALRYN_PERSONAL_WORKFLOWS_DIR = personalDir;
  projectId = crypto.randomUUID();
  await mkdir(join(shotDir(), "storyboards"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Plugin Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-start", "scene.json"), JSON.stringify({ id: ids.scene, name: "Start" }));
  await writeFile(
    join(shotDir(), "shot.json"),
    JSON.stringify({
      id: ids.shot,
      duration_s: 5,
      action: "Hero opens the door.",
      shot_size: "medium",
      conditioning: { mode: "start", start: "storyboards/opening-01.png" },
    }),
  );
  await writeFile(join(shotDir(), "storyboards", "opening-01.png"), "opening-frame-bytes");

  db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(`INSERT INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')`).run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT INTO settings (key, value) VALUES ('generation_provider', '{"connection_id":"fal-default"}')`).run();
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  worker = new JobQueueWorker(false);
  vi.mocked(probe.probeVideoAsync).mockResolvedValue({ duration_s: 5, width: 1280, height: 720, has_audio: true, has_alpha: false } as any);
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, destination: string) => {
    await writeFile(destination, "video-bytes");
  });
});

afterEach(async () => {
  worker.stopPolling();
  // A tick already under way must finish before its database closes, or it logs into a closed one.
  await Promise.all([worker.whenIdle(), getQueueWorker().whenIdle()]);
  db.close();
  delete process.env.VALRYN_WORKFLOWS_DIR;
  delete process.env.VALRYN_PERSONAL_WORKFLOWS_DIR;
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

const jobParams = (id: string) => JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(id) as any).params_json);

describe("plugin files", () => {
  test("every plugin in config/workflows is valid", () => {
    delete process.env.VALRYN_WORKFLOWS_DIR;
    const { workflows, invalid } = plugins.listWorkflowPlugins();
    expect(invalid).toEqual([]);
    expect(workflows.map((plugin) => [plugin.id, plugin.kind, plugin.runtime.type])).toEqual([["seedance-2-5", "video", "fal"]]);
  });

  test("personal plugins come from data/workflows, beside config/workflows, and cannot reuse an id", async () => {
    // data/ is git-ignored, so a plugin there stays on this installation.
    expect(plugins.personalWorkflowsDir()).toBe(personalDir);
    delete process.env.VALRYN_PERSONAL_WORKFLOWS_DIR;
    expect(plugins.personalWorkflowsDir()).toBe(join(process.cwd(), "data", "workflows"));
    process.env.VALRYN_PERSONAL_WORKFLOWS_DIR = personalDir;

    await writeFile(
      join(personalDir, "mine.json"),
      JSON.stringify({ ...comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }), id: "mine" }),
    );
    await writeFile(
      join(personalDir, "clash.json"),
      JSON.stringify({ ...comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }), id: "seedance-2-5" }),
    );
    const { workflows, invalid } = plugins.listWorkflowPlugins();
    expect(workflows.map((plugin) => plugin.id)).toEqual(["seedance-2-5", "mine"]);
    expect(plugins.getWorkflowPlugin("mine")?.id).toBe("mine");
    expect(invalid).toEqual([{ file: "data/workflows/clash.json", error: "Another plugin already uses id 'seedance-2-5'." }]);
  });

  test("a broken plugin is reported by file and reason", async () => {
    await writePlugin("broken.json", "{ not json");
    await writePlugin("bad-var.json", {
      id: "bad-var",
      name: "Bad",
      kind: "video",
      duration_s: [4, 8],
      runtime: {
        type: "fal",
        endpoints: { text: { endpoint: "owner/model/t2v", input: { prompt: "say {{prompt}}", x: "{{nope}}" } } },
        resolutions: { "768p": "720p" },
        pricing: null,
      },
    });
    await writePlugin("frame-slot.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["1", "text"] }));
    await writePlugin("zz-dupe.json", { ...comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }), id: "seedance-2-5" });

    const { workflows, invalid } = plugins.listWorkflowPlugins();
    expect(workflows.map((plugin) => plugin.id)).toEqual(["seedance-2-5"]);
    const reason = (file: string) => invalid.find((entry) => entry.file === `config/workflows/${file}`)?.error ?? "";
    expect(reason("broken.json")).toMatch(/Not valid JSON/);
    expect(reason("bad-var.json")).toMatch(/exactly \{\{name\}\}/);
    expect(reason("bad-var.json")).toMatch(/Unknown value \{\{nope\}\}/);
    expect(reason("frame-slot.json")).toMatch(/LoadImage/);
    expect(reason("zz-dupe.json")).toMatch(/already uses id 'seedance-2-5'/);
  });

  test("a FAL body fills only exact placeholders, sends literals as written, and leaves unfilled values out", () => {
    const body = {
      prompt: "{{prompt}}",
      duration: "{{duration_s|string}}",
      end_image_url: "{{end_frame}}",
      image_urls: "{{reference_images}}",
      generate_audio: true,
      mode: "std",
    };
    expect(plugins.buildFalWorkflowInput(body, { prompt: "  Exact\n", duration_s: 6, reference_images: [] })).toEqual({
      prompt: "  Exact\n",
      duration: "6",
      generate_audio: true,
      mode: "std",
    });
  });

  test("a ComfyUI plugin fills its bound inputs and refuses an unfilled frame slot", () => {
    const plugin = plugins.workflowPluginSchema.parse(
      comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["2", "image"] }),
    );
    if (plugin.runtime.type !== "comfyui") throw new Error("expected comfyui");
    const graph = plugins.buildComfyWorkflowGraph(plugin.runtime, { prompt: "A door opens", seed: 7, start_frame: "scenes/x.png" });
    expect(graph["1"].inputs.text).toBe("A door opens");
    expect(graph["3"].inputs.seed).toBe(7);
    expect(graph["2"].inputs.image).toBe("scenes/x.png");
    expect(plugin.runtime.graph["1"].inputs.text).toBe("placeholder");
    expect(() => plugins.buildComfyWorkflowGraph(plugin.runtime as any, { prompt: "x", seed: 1 })).toThrow(/needs a Start frame/);
  });

  test("image references get one LoadImage each, wired to numbered slots, and are refused when absent, too many or unwanted", () => {
    const raw = comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }) as any;
    raw.runtime.references = { node: "3", input_prefix: "ref_images.ref_image_", max: 2 };
    const plugin = plugins.workflowPluginSchema.parse(raw);
    if (plugin.runtime.type !== "comfyui") throw new Error("expected comfyui");
    expect(plugins.workflowSummary(plugin).conditioning).toEqual(["references"]);
    const graph = plugins.buildComfyWorkflowGraph(plugin.runtime, { prompt: "x", seed: 1, reference_images: ["a.png", "b.png"] });
    expect(graph.ref_image_1).toEqual({ class_type: "LoadImage", inputs: { image: "b.png" } });
    expect(graph["3"].inputs["ref_images.ref_image_0"]).toEqual(["ref_image_0", 0]);
    expect(plugin.runtime.graph["3"].inputs["ref_images.ref_image_0"]).toBeUndefined();
    expect(() => plugins.buildComfyWorkflowGraph(plugin.runtime as any, { prompt: "x", seed: 1 })).toThrow(/at least one image reference/);
    expect(() =>
      plugins.buildComfyWorkflowGraph(plugin.runtime as any, { prompt: "x", seed: 1, reference_images: ["a", "b", "c"] }),
    ).toThrow(/up to 2/);
    const plain = plugins.workflowPluginSchema.parse(comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }));
    expect(() => plugins.buildComfyWorkflowGraph(plain.runtime as any, { prompt: "x", seed: 1, reference_images: ["a"] })).toThrow(
      /takes no references/,
    );
    raw.runtime.references.node = "9";
    expect(plugins.workflowPluginSchema.safeParse(raw).success).toBe(false);
  });
});

describe("routing", () => {
  test("a plugin is refused on a provider it does not run on, and an unknown one is refused, never swapped", async () => {
    await writePlugin("comfy.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }));
    expect(() => resolveGenerationRouting({ kind: "video", mode: "FL2VA", workflow: "my-comfy" }, db)).toThrow(
      /runs on Local, Modal or RunningHub, not FAL/,
    );
    expect(() => resolveGenerationRouting({ kind: "video", mode: "FL2VA", workflow: "missing" }, db)).toThrow(
      /No valid workflow plugin 'missing'/,
    );
    expect(() => resolveGenerationRouting({ kind: "video", mode: "T2VA", workflow: "seedance-2-5" }, db)).toThrow(/no text-only endpoint/);
    expect(resolveGenerationRouting({ kind: "video", mode: "FL2VA", workflow: "seedance-2-5" }, db)).toMatchObject({
      provider: "fal",
      model_id: SEEDANCE_FRAMES,
      workflow_id: "seedance-2-5",
    });
  });

  test("MiniMax H3 rates never price another FAL model", () => {
    expect(estimateFalVideoCost({ modelId: SEEDANCE_FRAMES, durationS: 5, resolution: "768p" }).totalUsd).toBeNull();
    expect(estimateFalVideoCost({ modelId: FAL_ENDPOINTS.videoFrames, durationS: 5, resolution: "768p" }).totalUsd).not.toBeNull();
  });
});

describe("Seedance 2.5 on FAL", () => {
  test("queues with its own price and body, then dispatches exactly that body", async () => {
    const result = await generation.generateVideos(
      projectId,
      { shots: [ids.shot], workflow: "seedance-2-5", prompt: "  The door swings open.\n", max_usd: 3 },
      db,
    );
    expect(result.items[0].reason ?? null).toBeNull();
    expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 2.365 });
    const jobId = result.items[0].job_ids![0];
    const params = jobParams(jobId);
    expect(params).toMatchObject({
      routing: { provider: "fal", model_id: SEEDANCE_FRAMES, workflow_id: "seedance-2-5" },
      workflow: { id: "seedance-2-5", runtime: "fal", endpoint: SEEDANCE_FRAMES, resolution: "720p" },
      cost: { estimated_usd: 2.365 },
    });
    expect(params.promptGraph).toBeUndefined();

    // Editing the plugin file afterwards changes nothing already queued.
    await writePlugin("seedance-override.json", {
      id: "other",
      name: "Other",
      kind: "video",
      duration_s: [1, 2],
      runtime: { type: "fal", endpoints: { text: { endpoint: "x/y/z", input: { prompt: "{{prompt}}" } } }, resolutions: {}, pricing: null },
    });

    vi.mocked((fal as any).generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/seedance.mp4");
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    const row = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as any;
    expect(row).toMatchObject({ status: "done", error: null });
    expect((fal as any).generateVideoWithFalWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: SEEDANCE_FRAMES,
        body: params.workflow.input,
        values: expect.objectContaining({ prompt: "  The door swings open.\n", resolution: "720p", duration_s: 5 }),
        startFramePath: expect.stringContaining("opening-01.png"),
      }),
    );
    expect(fal.generateVideoWithFal).not.toHaveBeenCalled();
    expect(fal.generateReferenceVideoWithFal).not.toHaveBeenCalled();
  });

  test("an audio reference reaches a plugin that sends {{reference_audio}} and is refused by one that does not", async () => {
    await mkdir(join(shotDir(), "audio"), { recursive: true });
    await writeFile(join(shotDir(), "audio", "song-01.wav"), "song-bytes");
    await writeFile(
      join(shotDir(), "shot.json"),
      JSON.stringify({
        id: ids.shot,
        duration_s: 5,
        action: "She sings.",
        conditioning: { mode: "references", references: ["storyboards/opening-01.png", "audio/song-01.wav"] },
      }),
    );
    const result = await generation.generateVideos(
      projectId,
      { shots: [ids.shot], workflow: "seedance-2-5", prompt: "She sings @Audio1.", max_usd: 3 },
      db,
    );
    expect(result.items[0]).toMatchObject({ status: "queued" });
    const jobId = result.items[0].job_ids![0];
    expect(jobParams(jobId).reference_audio_paths).toEqual([expect.stringContaining("song-01.wav")]);
    vi.mocked((fal as any).generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/seedance.mp4");
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    expect((fal as any).generateVideoWithFalWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ audio_urls: "{{reference_audio}}" }),
        referenceAudioPaths: [expect.stringContaining("song-01.wav")],
      }),
    );
    // A plugin without an audio slot refuses the audio rather than rendering without it.
    await writePlugin("silent.json", {
      id: "silent",
      name: "Silent",
      kind: "video",
      duration_s: [4, 10],
      runtime: {
        type: "fal",
        endpoints: { references: { endpoint: "x/y/ref", input: { prompt: "{{prompt}}", image_urls: "{{reference_images}}" } } },
        resolutions: { "768p": "720p" },
        pricing: null,
      },
    });
    await expect(
      generation.generateVideos(projectId, { shots: [ids.shot], workflow: "silent", allow_unknown_cost: true, rerender: true }, db),
    ).rejects.toMatchObject({ data: { items: [{ reason: expect.stringMatching(/takes no audio/) }] } });
  });

  test("a take outside the plugin range or a frame it cannot send is refused, and nothing is queued", async () => {
    await writeFile(
      join(shotDir(), "shot.json"),
      JSON.stringify({
        id: ids.shot,
        duration_s: 3,
        action: "Short.",
        conditioning: { mode: "start", start: "storyboards/opening-01.png" },
      }),
    );
    await expect(
      generation.generateVideos(projectId, { shots: [ids.shot], workflow: "seedance-2-5", allow_unknown_cost: true }, db),
    ).rejects.toMatchObject({
      status: 400,
      data: { items: [{ status: "failed", reason: expect.stringMatching(/4-30 s; this shot is 3 s/) }] },
    });
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });

  test("a plugin on the wrong provider is refused over MCP", async () => {
    await writePlugin("comfy.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["2", "image"] }));
    await expect(
      generation.generateVideos(projectId, { shots: [ids.shot], workflow: "my-comfy", allow_unknown_cost: true }, db),
    ).rejects.toThrow(/runs on Local, Modal or RunningHub, not fal/);
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });
});

describe("ComfyUI plugin on Local", () => {
  beforeEach(() => {
    db.prepare(
      `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
      VALUES ('local-comfy', 'Local ComfyUI', 'local', 'http://127.0.0.1:8188', 0, 'connected', ?)`,
    ).run(new Date().toISOString());
    setRememberedProvider("local-comfy", db);
  });

  test("queues the filled graph at $0, one seed per take", async () => {
    await writePlugin("comfy.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["2", "image"] }));
    const result = await generation.generateVideos(
      projectId,
      { shots: [ids.shot], workflow: "my-comfy", prompt: "Exact prompt", count: 2 },
      db,
    );
    expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0 });
    const [first, second] = result.items[0].job_ids!.map(jobParams);
    expect(first).toMatchObject({
      routing: { provider: "local", model_id: "workflow:my-comfy", workflow_id: "my-comfy" },
      workflow: { runtime: "comfyui" },
    });
    expect(first.promptGraph["1"].inputs.text).toBe("Exact prompt");
    expect(first.promptGraph["2"].inputs.image).toMatch(/opening-01\.png$/);
    expect(first.promptGraph["3"].inputs.seed).toBe(first.seed);
    expect(second.promptGraph["3"].inputs.seed).toBe(second.seed);
    expect(second.seed).not.toBe(first.seed);
  });

  test("a still plugin renders generate_images from its references, rebuilt per take, and never renders video", async () => {
    const raw = comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }) as any;
    Object.assign(raw, { id: "my-stills", name: "My Stills", kind: "image" });
    delete raw.duration_s;
    raw.runtime.references = { node: "1", input_prefix: "images.image_", first_index: 1, max: 2 };
    await writePlugin("stills.json", raw);
    const reference = "scenes/01-start/shots/01-intro/storyboards/opening-01.png";
    const result = await generation.generateImages(
      projectId,
      { targets: ["unassigned"], prompt: "Exact still", references: [reference], workflow: "my-stills", count: 2 },
      db,
    );
    expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0 });
    const [first, second] = result.items[0].job_ids!.map(jobParams);
    expect(first).toMatchObject({ routing: { provider: "local", model_id: "workflow:my-stills", workflow_id: "my-stills" } });
    expect(first.promptGraph["1"].inputs.text).toBe("Exact still");
    expect(first.promptGraph["1"].inputs["images.image_1"]).toEqual(["ref_image_0", 0]);
    expect(first.promptGraph.ref_image_0.inputs.image).toMatch(/opening-01\.png$/);
    expect(first.promptGraph["3"].inputs.seed).toBe(first.seed);
    expect(second.promptGraph["3"].inputs.seed).toBe(second.seed);

    expect(() => resolveGenerationRouting({ kind: "video", mode: "Ref2VA", workflow: "my-stills" }, db)).toThrow(
      /renders stills, not video/,
    );
    expect(() => resolveGenerationRouting({ kind: "image", workflow: "seedance-2-5" }, db)).toThrow(/renders video, not stills/);
    const { GET } = await import("../app/api/workflows/route");
    const listed = await (await GET(new Request("http://127.0.0.1/api/workflows?provider=local"))).json();
    expect(listed.workflows.map((w: any) => w.id)).not.toContain("my-stills");
    // The Create bar asks for still plugins by kind.
    const stills = await (await GET(new Request("http://127.0.0.1/api/workflows?provider=local&kind=image"))).json();
    expect(stills.workflows.map((w: any) => w.id)).toContain("my-stills");
    expect(stills.workflows.map((w: any) => w.id)).not.toContain("seedance-2-5");
    expect(
      (await GET(new Request("http://127.0.0.1/api/workflows?provider=fal&kind=image")).then((r) => r.json())).workflows.map(
        (w: any) => w.id,
      ),
    ).not.toContain("my-stills");
  });

  test("a still plugin takes no duration or frame inputs and is ComfyUI only", () => {
    const raw = comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["2", "image"] }) as any;
    raw.kind = "image";
    expect(plugins.workflowPluginSchema.safeParse(raw).error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "duration_s",
      "runtime.inputs.start_frame",
    ]);
  });

  test("a start frame the workflow has no slot for is refused rather than dropped", async () => {
    await writePlugin("comfy.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }));
    const result = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "my-comfy" }, db).catch((error) => error.data); // Every item failed, so the call is refused with its items.
    expect(result.items[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/takes no Start frame/) });
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });
});

test("estimate prices videos at the plugin rate, not at MiniMax H3 rates", async () => {
  const builtin = await generation.estimateWork(projectId, { videos: [ids.shot] }, db);
  const seedance = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "seedance-2-5" }, db);
  expect(seedance.items[0].estimate_usd).toBe(2.365);
  expect(builtin.items[0].estimate_usd).not.toBe(2.365);
  await expect(generation.estimateWork(projectId, { videos: [ids.shot], workflow: "missing" }, db)).rejects.toThrow(
    /No valid workflow plugin/,
  );
});

test("a ComfyUI video plugin on RunningHub is priced from its measured history, as intake reserves it", async () => {
  db.prepare("INSERT INTO settings (key, value) VALUES ('runninghub_api_key', 'k')").run();
  db.prepare(
    `INSERT OR REPLACE INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('runninghub-default', 'RunningHub', 'runninghub', 'https://www.runninghub.ai', 0, 'connected', datetime('now'))`,
  ).run();
  setRememberedProvider("runninghub-default", db);
  await writePlugin("comfy.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["2", "image"] }));
  // One measured take of more work than this shot asks for: it bounds the estimate as it is.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at, cost_usd, cost_basis)
    VALUES ('measured', ?, 'video_generate', 'done', ?, 'then', 0.2, 'measured')`,
  ).run(
    projectId,
    JSON.stringify({
      routing: { provider: "runninghub", model_id: "workflow:my-comfy" },
      width: 4096,
      height: 4096,
      duration_s: 60,
    }),
  );
  const result = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "my-comfy" }, db);
  expect(result.items[0].estimate_usd).toBeGreaterThan(0);
});
