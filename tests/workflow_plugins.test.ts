import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { cp, mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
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
  generateVideoWithFalWorkflow: vi.fn(),
  generateImageWithFalWorkflow: vi.fn(),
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
const { registerProjectRoot } = await import("../src/server/project-fs/registry");

const HAPPYWAN_FRAMES = "alibaba/happy-wan/image-to-video";
const SHIPPED = ["happywan", "kling-4-5", "minimax-h3", "muse-video-2", "nano-banana-3"];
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
    expect(workflows.map((plugin) => [plugin.id, plugin.kind, plugin.runtime.type])).toEqual([
      ["happywan", "video", "fal"],
      ["kling-4-5", "video", "fal"],
      ["minimax-h3", "video", "fal"],
      ["muse-video-2", "video", "fal"],
      ["nano-banana-3", "image", "fal"],
    ]);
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
      JSON.stringify({ ...comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }), id: "happywan" }),
    );
    const { workflows, invalid } = plugins.listWorkflowPlugins();
    expect(workflows.map((plugin) => plugin.id)).toEqual([...SHIPPED, "mine"]);
    expect(plugins.getWorkflowPlugin("mine")?.id).toBe("mine");
    expect(invalid).toEqual([{ file: "data/workflows/clash.json", error: "Another plugin already uses id 'happywan'." }]);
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
    await writePlugin("zz-dupe.json", { ...comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"] }), id: "happywan" });

    const { workflows, invalid } = plugins.listWorkflowPlugins();
    expect(workflows.map((plugin) => plugin.id)).toEqual(SHIPPED);
    const reason = (file: string) => invalid.find((entry) => entry.file === `config/workflows/${file}`)?.error ?? "";
    expect(reason("broken.json")).toMatch(/Not valid JSON/);
    expect(reason("bad-var.json")).toMatch(/exactly \{\{name\}\}/);
    expect(reason("bad-var.json")).toMatch(/Unknown value \{\{nope\}\}/);
    expect(reason("frame-slot.json")).toMatch(/LoadImage/);
    expect(reason("zz-dupe.json")).toMatch(/already uses id 'happywan'/);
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
      /runs on Local, Modal or RunningHub, not FAL\.AI/,
    );
    expect(() => resolveGenerationRouting({ kind: "video", mode: "FL2VA", workflow: "missing" }, db)).toThrow(
      /No valid workflow plugin 'missing'/,
    );
    await writePlugin("framed.json", {
      id: "framed",
      name: "Framed",
      kind: "video",
      duration_s: [4, 8],
      runtime: {
        type: "fal",
        endpoints: { frames: { endpoint: "x/y/i2v", input: { prompt: "{{prompt}}", image_url: "{{start_frame}}" } } },
        resolutions: {},
        pricing: null,
      },
    });
    expect(() => resolveGenerationRouting({ kind: "video", mode: "T2VA", workflow: "framed" }, db)).toThrow(/no text-only endpoint/);
    expect(resolveGenerationRouting({ kind: "video", mode: "FL2VA", workflow: "happywan" }, db)).toMatchObject({
      provider: "fal",
      model_id: HAPPYWAN_FRAMES,
      workflow_id: "happywan",
    });
  });

  test("FAL video without a workflow is refused with the ones it can name, by generate and estimate alike, and nothing is queued", async () => {
    const refusal = /FAL\.AI renders video only with a workflow\. Name one: HappyWan \(happywan\), Kling 4\.5 \(kling-4-5\)/;
    await expect(generation.generateVideos(projectId, { shots: [ids.shot], allow_unknown_cost: true }, db)).rejects.toThrow(refusal);
    await expect(generation.estimateWork(projectId, { videos: [ids.shot] }, db)).rejects.toThrow(refusal);
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });
});

describe("HappyWan on FAL", () => {
  test("queues with its own price and body, then dispatches exactly that body", async () => {
    const result = await generation.generateVideos(
      projectId,
      { shots: [ids.shot], workflow: "happywan", prompt: "  The door swings open.\n", max_usd: 1 },
      db,
    );
    expect(result.items[0].reason ?? null).toBeNull();
    expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0.5 });
    const jobId = result.items[0].job_ids![0];
    const params = jobParams(jobId);
    expect(params).toMatchObject({
      routing: { provider: "fal", model_id: HAPPYWAN_FRAMES, workflow_id: "happywan" },
      workflow: { id: "happywan", runtime: "fal", endpoint: HAPPYWAN_FRAMES, resolution: "720p" },
      cost: { estimated_usd: 0.5 },
    });
    expect(params.promptGraph).toBeUndefined();

    // Editing the plugin file afterwards changes nothing already queued.
    await writePlugin("override.json", {
      id: "other",
      name: "Other",
      kind: "video",
      duration_s: [1, 2],
      runtime: { type: "fal", endpoints: { text: { endpoint: "x/y/z", input: { prompt: "{{prompt}}" } } }, resolutions: {}, pricing: null },
    });

    vi.mocked((fal as any).generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/happywan.mp4");
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    const row = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as any;
    expect(row).toMatchObject({ status: "done", error: null });
    expect((fal as any).generateVideoWithFalWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: HAPPYWAN_FRAMES,
        body: params.workflow.input,
        values: expect.objectContaining({ prompt: "  The door swings open.\n", resolution: "720p", duration_s: 5 }),
        startFramePath: expect.stringContaining("opening-01.png"),
      }),
    );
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
      { shots: [ids.shot], workflow: "happywan", prompt: "She sings @Audio1.", max_usd: 1 },
      db,
    );
    expect(result.items[0]).toMatchObject({ status: "queued" });
    const jobId = result.items[0].job_ids![0];
    expect(jobParams(jobId).reference_audio_paths).toEqual([expect.stringContaining("song-01.wav")]);
    vi.mocked((fal as any).generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/happywan.mp4");
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    expect((fal as any).generateVideoWithFalWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ reference_audio_urls: "{{reference_audio}}" }),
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
        duration_s: 2,
        action: "Short.",
        conditioning: { mode: "start", start: "storyboards/opening-01.png" },
      }),
    );
    await expect(
      generation.generateVideos(
        projectId,
        { shots: [ids.shot], workflow: "kling-4-5", video_quality: "480p", allow_unknown_cost: true },
        db,
      ),
    ).rejects.toMatchObject({
      status: 400,
      data: { items: [{ status: "failed", reason: expect.stringMatching(/3-45 s; this shot is 2 s/) }] },
    });
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });

  test("a plugin on the wrong provider is refused", async () => {
    await writePlugin("comfy.json", comfyPlugin({ prompt: ["1", "text"], seed: ["3", "seed"], start_frame: ["2", "image"] }));
    await expect(
      generation.generateVideos(projectId, { shots: [ids.shot], workflow: "my-comfy", allow_unknown_cost: true }, db),
    ).rejects.toThrow(/runs on Local, Modal or RunningHub, not FAL\.AI/);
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
    expect(() => resolveGenerationRouting({ kind: "image", workflow: "happywan" }, db)).toThrow(/renders video, not stills/);
    const { GET } = await import("../app/api/workflows/route");
    const listed = await (await GET(new Request("http://127.0.0.1/api/workflows?provider=local"))).json();
    expect(listed.workflows.map((w: any) => w.id)).not.toContain("my-stills");
    // The Create bar asks for still plugins by kind.
    const stills = await (await GET(new Request("http://127.0.0.1/api/workflows?provider=local&kind=image"))).json();
    expect(stills.workflows.map((w: any) => w.id)).toContain("my-stills");
    expect(stills.workflows.map((w: any) => w.id)).not.toContain("happywan");
    expect(
      (await GET(new Request("http://127.0.0.1/api/workflows?provider=fal&kind=image")).then((r) => r.json())).workflows.map(
        (w: any) => w.id,
      ),
    ).not.toContain("my-stills");
  });

  test("a still plugin takes no duration or frame inputs", () => {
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

test("estimate prices each kind at its own plugin's rate", async () => {
  const price = async (workflow: string, video_quality?: string) =>
    (await generation.estimateWork(projectId, { videos: [ids.shot], workflow, video_quality }, db)).items[0].estimate_usd;
  expect(await price("happywan")).toBe(0.5);
  expect(await price("kling-4-5", "480p")).toBe(0.33);
  const stills = await generation.estimateWork(projectId, { images: ["unassigned"], workflow: "nano-banana-3", count: 2 }, db);
  expect(stills.items[0].estimate_usd).toBe(0.08);
  await expect(price("missing")).rejects.toThrow(/No valid workflow plugin/);
});

describe("MiniMax H3 on FAL", () => {
  const H3_REFERENCES = "minimax/h3/reference-to-video";
  /** A References shot with this many stills and clips. */
  async function referenceShot(images: number, videos: number, duration_s = 5) {
    const references: string[] = [];
    for (const [count, name] of [
      [images, (n: number) => `still-${n}.png`],
      [videos, (n: number) => `clip-${n}.mp4`],
    ] as const) {
      for (let n = 1; n <= count; n++) {
        await writeFile(join(shotDir(), "storyboards", name(n)), name(n));
        references.push(`storyboards/${name(n)}`);
      }
    }
    await writeFile(
      join(shotDir(), "shot.json"),
      JSON.stringify({ id: ids.shot, duration_s, action: "She walks.", conditioning: { mode: "references", references } }),
    );
  }
  const render = (extra = {}) =>
    generation.generateVideos(projectId, { shots: [ids.shot], workflow: "minimax-h3", prompt: " Exact\n", max_usd: 2, ...extra }, db);
  const jobCount = () => (db.prepare("SELECT count(*) AS n FROM jobs").get() as any).n;

  test("sends image and video references, unchanged since they were queued, and turns FAL's prompt rewriting off", async () => {
    await referenceShot(2, 1);
    const result = await render();
    expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0.3 });
    const jobId = result.items[0].job_ids![0];
    expect(jobParams(jobId)).toMatchObject({
      routing: { provider: "fal", model_id: H3_REFERENCES, workflow_id: "minimax-h3" },
      workflow: { resolution: "768P", input: { prompt_expansion_mode: "disabled", reference_video_urls: "{{reference_videos}}" } },
      cost: { estimated_usd: 0.3 },
    });
    const dispatch = () =>
      worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    vi.mocked((fal as any).generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/h3.mp4");
    await dispatch();
    expect((fal as any).generateVideoWithFalWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: H3_REFERENCES,
        values: expect.objectContaining({ prompt: " Exact\n", resolution: "768P", duration_s: 5 }),
        referenceImagePaths: [expect.stringContaining("still-1.png"), expect.stringContaining("still-2.png")],
        referenceVideoPaths: [expect.stringContaining("clip-1.mp4")],
      }),
    );
  });

  test("a clip changed after it was queued is not sent", async () => {
    await referenceShot(1, 1);
    const jobId = (await render()).items[0].job_ids![0];
    await writeFile(join(shotDir(), "storyboards", "clip-1.mp4"), "another clip");
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    expect((fal as any).generateVideoWithFalWorkflow).not.toHaveBeenCalled();
    expect((db.prepare("SELECT error FROM jobs WHERE id = ?").get(jobId) as any).error).toMatch(/modified after enqueue/);
  });

  test("images past the five FAL includes are priced, in the estimate and the job alike, stills the call adds included", async () => {
    await referenceShot(7, 0);
    const estimate = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "minimax-h3" }, db);
    expect(estimate.items[0].estimate_usd).toBe(0.46);
    await expect(render({ max_usd: 0.4 })).rejects.toThrow();
    expect(jobCount()).toBe(0);
    const result = await render({ references: ["scenes/01-start/shots/01-intro/storyboards/opening-01.png"] });
    expect(result.items[0].estimate_usd).toBe(0.54);
    expect(jobParams(result.items[0].job_ids![0]).cost.estimated_usd).toBe(0.54);
  });

  test("a reference the call names again is sent and priced once", async () => {
    await referenceShot(4, 0);
    const references = [1, 2, 3, 4].map((n) => `scenes/01-start/shots/01-intro/storyboards/still-${n}.png`);
    const result = await render({ references, max_usd: 0.3 });
    expect(result.items[0].estimate_usd).toBe(0.3);
    const params = jobParams(result.items[0].job_ids![0]);
    expect(params.reference_images).toHaveLength(4);
    expect(params.cost.estimated_usd).toBe(0.3);
  });

  test("a shot still waiting for a reference is priced, not refused", async () => {
    await referenceShot(1, 0);
    await rm(join(shotDir(), "storyboards", "still-1.png"));
    for (const [workflow, usd] of [
      ["minimax-h3", 0.3],
      ["happywan", 0.5],
    ] as const) {
      const estimate = await generation.estimateWork(projectId, { videos: [ids.shot], workflow }, db);
      expect(estimate.items[0].estimate_usd).toBe(usd);
    }
  });

  test.each([
    ["ten images", 10, 0, 5, "768p", /up to 9 image references; this has 10/],
    ["four clips", 1, 4, 5, "768p", /up to 3 video references; this has 4/],
    ["a take under 5 s", 1, 0, 4, "768p", /takes of 5-15 s/],
    ["a tier FAL upscales", 1, 0, 5, "1080p", /renders 480p or 768p, not 1080p/],
  ])("refuses %s, and nothing is queued", async (_what, images, videos, duration, video_quality, reason) => {
    await referenceShot(images, videos, duration);
    await expect(render({ video_quality, allow_unknown_cost: true })).rejects.toMatchObject({
      data: { items: [{ reason: expect.stringMatching(reason) }] },
    });
    expect(jobCount()).toBe(0);
  });

  test("counts every kind of reference against the twelve it takes in all", () => {
    const plugin = plugins.getWorkflowPlugin("minimax-h3")!;
    expect(() => plugins.refuseTooManyReferences(plugin, 9, 3, 0)).not.toThrow();
    expect(() => plugins.refuseTooManyReferences(plugin, 9, 3, 1)).toThrow(/up to 12 references in all; this has 13/);
    expect(() => plugins.refuseTooManyReferences(plugin, 1, 0, 4)).toThrow(/up to 3 audio references/);
  });
});

describe("Kling 4.5 on FAL", () => {
  test("renders 480p and 1080p, and refuses 768p rather than render another size", async () => {
    await expect(
      generation.generateVideos(projectId, { shots: [ids.shot], workflow: "kling-4-5", allow_unknown_cost: true }, db),
    ).rejects.toMatchObject({ data: { items: [{ reason: expect.stringMatching(/renders 480p or 1080p, not 768p/) }] } });
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });
});

describe("Muse Video 2 on FAL", () => {
  test("refuses an End frame, never drops it", async () => {
    const file = join(shotDir(), "shot.json");
    const shot = JSON.parse(await readFile(file, "utf8"));
    shot.conditioning = { mode: "start_end", start: "storyboards/opening-01.png", end: "storyboards/opening-01.png" };
    await writeFile(file, JSON.stringify(shot));
    await expect(
      generation.generateVideos(projectId, { shots: [ids.shot], workflow: "muse-video-2", allow_unknown_cost: true }, db),
    ).rejects.toMatchObject({ data: { items: [{ reason: expect.stringMatching(/Muse Video 2 takes no End frame/) }] } });
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });
});

describe("Nano Banana 3 on FAL", () => {
  const reference = "scenes/01-start/shots/01-intro/storyboards/opening-01.png";
  const still = (input: object) =>
    generation.generateImages(
      projectId,
      { targets: ["unassigned"], prompt: "  Exact still\n", workflow: "nano-banana-3", max_usd: 1, ...input },
      db,
    );

  test("queues its own endpoint by references, its own body and its published price, then dispatches exactly that", async () => {
    const plain = jobParams((await still({})).items[0].job_ids![0]);
    expect(plain).toMatchObject({
      routing: { provider: "fal", model_id: "google/nano-banana-3", workflow_id: "nano-banana-3" },
      workflow: { endpoint: "google/nano-banana-3", resolution: "1K" },
      cost: { estimated_usd: 0.04 },
    });
    expect(plain).not.toHaveProperty("fal_quality");
    db.prepare("DELETE FROM jobs").run();

    const edited = await still({ references: [reference], seed: 5 });
    expect(edited.items[0]).toMatchObject({ status: "queued", estimate_usd: 0.04 });
    const jobId = edited.items[0].job_ids![0];
    vi.mocked(fal.generateImageWithFalWorkflow).mockResolvedValue({ imageUrl: "https://fal.media/still.png", costUsd: 0.05 });
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId), db, "fal-default", "test-fal-key");
    expect(fal.generateImageWithFalWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "google/nano-banana-3/edit",
        body: expect.objectContaining({ image_urls: "{{reference_images}}" }),
        values: { prompt: "  Exact still\n", seed: 5, resolution: "1K", aspect_ratio: "16:9" },
        referenceImagePaths: [expect.stringContaining("opening-01.png")],
      }),
    );
    expect(db.prepare("SELECT status, cost_usd FROM jobs WHERE id = ?").get(jobId)).toEqual({ status: "done", cost_usd: 0.05 });
  });

  test("a quality level it does not take is refused, never dropped", async () => {
    await expect(still({ fal_quality: "high" })).rejects.toThrow(/fal_quality is GPT Image's/);
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });
});

test("more image references than a FAL plugin takes are refused, never trimmed", async () => {
  const images = ["storyboards/opening-01.png", "storyboards/opening-02.png"];
  await writeFile(join(shotDir(), images[1]), "second-frame-bytes");
  await writeFile(
    join(shotDir(), "shot.json"),
    JSON.stringify({ id: ids.shot, duration_s: 5, action: "Pair.", conditioning: { mode: "references", references: images } }),
  );
  const endpoint = { endpoint: "x/y/ref", input: { prompt: "{{prompt}}", image_urls: "{{reference_images}}" } };
  const runtime = { type: "fal", endpoints: { references: endpoint }, max_image_references: 1, pricing: null };
  const kinds = { video: { duration_s: [2, 10], tier: "768p" }, image: { tier: "1080p" } };
  for (const [kind, { tier, ...rest }] of Object.entries(kinds)) {
    await writePlugin(`one-${kind}.json`, {
      id: `one-${kind}`,
      name: "One",
      kind,
      ...rest,
      runtime: { ...runtime, resolutions: { [tier]: tier } },
    });
  }
  const refusal = /One takes up to 1 image references; this has 2/;
  const outcome = async (call: Promise<{ items: Array<{ reason?: string }> }>) => {
    const reply = await call.catch((error) => error.data ?? { items: [{ reason: error.message }] });
    return reply.items[0].reason;
  };
  expect(
    await outcome(generation.generateVideos(projectId, { shots: [ids.shot], workflow: "one-video", allow_unknown_cost: true }, db)),
  ).toMatch(refusal);
  const references = images.map((image) => `scenes/01-start/shots/01-intro/${image}`);
  expect(
    await outcome(
      generation.generateImages(
        projectId,
        { targets: ["unassigned"], prompt: "x", references, workflow: "one-image", allow_unknown_cost: true },
        db,
      ),
    ),
  ).toMatch(refusal);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("a FAL still plugin has no frames endpoint, and each kind names its own tiers and its own rate", () => {
  const body = { endpoint: "x/y/z", input: { prompt: "{{prompt}}", image: "{{start_frame}}" } };
  const issues = (plugin: object) => plugins.workflowPluginSchema.safeParse(plugin).error?.issues.map((issue) => issue.path.join("."));
  const pricing = { source: "https://fal.ai/x", retrieved: "2026-12-24" };
  expect(
    issues({
      id: "still",
      name: "Still",
      kind: "image",
      runtime: {
        type: "fal",
        endpoints: { frames: body },
        resolutions: { "768p": "720p" },
        pricing: { ...pricing, per_second_usd: { "720p": 1 } },
      },
    }),
  ).toEqual(["runtime.endpoints.frames", "runtime.resolutions.768p", "runtime.pricing"]);
  expect(
    issues({
      id: "video",
      name: "Video",
      kind: "video",
      duration_s: [2, 4],
      runtime: {
        type: "fal",
        endpoints: { frames: body },
        resolutions: { "2K": "2K" },
        pricing: { ...pricing, per_image_usd: { "2K": 1 } },
      },
    }),
  ).toEqual(["runtime.resolutions.2K", "runtime.pricing"]);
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
