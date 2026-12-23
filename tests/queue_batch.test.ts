import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject } from "./helpers/project";
import { createScene } from "../src/server/project/scenes";
import { createShot, updateShot } from "../src/server/project/shots";
import { reseedGraph } from "../src/server/comfy/reseed";
import { buildQwenImageGraph } from "../src/server/comfy/graphs/qwen_image";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const queued: any[] = [];
vi.mock("../src/server/queue/worker", () => ({
  queueJob: (jobData: any) => {
    queued.push(jobData);
    return `job-${queued.length}`;
  },
  getQueueWorker: () => ({ getBackendState: () => ({ available: true }), tick: async () => {} }),
}));

const { projectOp, queueFromApp } = await import("./helpers/api");

describe("generation ops from the create bar: batches, seeds and verbatim prompts", () => {
  let projectId: string;
  let shotId: string;

  beforeEach(() => {
    queued.length = 0;
    db = new Database(":memory:");
    migrate(db);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
      JSON.stringify({ connection_id: "local-default" }),
    );
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'local-default'").run();
    projectId = createProject({ name: "Batch Test", aspect_ratio: "16:9" }, db).id;
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    shotId = createShot(
      {
        project_id: projectId,
        scene_id: scene.id,
        duration_s: 5,
        mode: "T2VA",
        intent: { action: "A cinematic truck in a factory" },
      },
      db,
    ).id;
  });

  afterEach(() => {});

  it("queues 4 video jobs with distinct seeds when count=4", async () => {
    const res = await queueFromApp(projectId, "generate_videos", { shots: [shotId], count: 4, prompt: "A cinematic truck in a factory" });

    expect(res.status).toBe(200);
    expect(res.jobIds).toHaveLength(4);
    expect(queued).toHaveLength(4);

    const seeds = queued.map((j: any) => j.params.seed);
    const uniqueSeeds = new Set(seeds);
    expect(uniqueSeeds.size).toBe(4);
  });

  it("queues 4 image jobs with distinct seeds when count=4", async () => {
    const res = await queueFromApp(projectId, "generate_images", {
      targets: ["unassigned"],
      new_view: true,
      count: 4,
      prompt: "A blueprint of a cybernetic engine",
      aspect_ratio: "16:9",
      image_quality: "1080p",
    });

    expect(res.status).toBe(200);
    expect(res.jobIds).toHaveLength(4);
    expect(queued).toHaveLength(4);

    const seeds = queued.map((j: any) => j.params.seed);
    const uniqueSeeds = new Set(seeds);
    expect(uniqueSeeds.size).toBe(4);
  });

  // A count the op cannot honour is refused whole, rather than queuing a different batch than asked.
  it("refuses a count above 4 and queues nothing", async () => {
    const res = await queueFromApp(projectId, "generate_images", {
      targets: ["unassigned"],
      new_view: true,
      count: 10,
      prompt: "A blueprint",
    });
    expect(res.status).toBe(400);
    expect(res.error).toMatch(/count/);
    expect(queued).toHaveLength(0);
  });

  it("refuses a fractional count instead of queuing an accidental extra job", async () => {
    const res = await queueFromApp(projectId, "generate_images", {
      targets: ["unassigned"],
      new_view: true,
      count: 1.9,
      prompt: "A blueprint",
    });
    expect(res.status).toBe(400);
    expect(queued).toHaveLength(0);
  });

  /*
   * Prompt diagnostics are retired by user decision (AGENTS.md): whatever the box
   * holds is queued and wired byte-for-byte, and the response carries no
   * warnings. Every shape below was once linted or rejected.
   */
  it("queues any submitted prompt verbatim, uninspected, over a stored one", async () => {
    updateShot(shotId, { prompt_override: "Stored text must not win" }, db);
    for (const prompt of [
      "short",
      "  arbitrary prose\n\nKeep my whitespace.  ",
      "[Shot 1] At 99:99.999 <Picture 999> (S99) no required sections",
      "",
      "x".repeat(7001),
    ]) {
      queued.length = 0;
      const res = await projectOp(projectId, "generate_videos", {
        shots: [shotId],
        count: 2,
        prompt,
        rerender: true,
        queue_behind: true,
        allow_unknown_cost: true,
      });
      expect(res.status).toBe(200);
      expect(res.result.items[0].status).toBe("queued");
      for (const key of ["warnings", "blockers", "lint", "diagnostics"]) {
        expect(res.result).not.toHaveProperty(key);
        expect(res.result.items[0]).not.toHaveProperty(key);
      }
      expect(queued).toHaveLength(2);
      for (const job of queued) {
        expect(job.params.prompt_json.text).toBe(prompt);
        const promptNode = Object.values(job.params.promptGraph).find((node: any) => typeof node.inputs?.prompt === "string") as any;
        expect(promptNode.inputs.prompt).toBe(prompt);
      }
    }
    // Five whole generate_videos round trips: under a full parallel run they outlast the 5 s default.
  }, 20_000);

  it("returns reference data without a compiler or diagnostic payload", async () => {
    const { GET } = await import("../app/api/projects/[id]/shots/[shotId]/prompt/route");
    const res = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: projectId, shotId }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ref_labels).toEqual([]);
    for (const key of ["compiled", "lint", "warnings", "blockers", "diagnostics", "notes"]) expect(body).not.toHaveProperty(key);
  });

  it("changes the noise seed and nothing else when reseeding a graph", () => {
    const base = buildQwenImageGraph({ prompt: "a lighthouse", width: 1024, height: 1024, seed: 111 });
    const reseeded = reseedGraph(base, 222);

    const seedOf = (graph: Record<string, any>) =>
      (Object.values(graph) as any[]).find((n) => n?.inputs && "noise_seed" in n.inputs).inputs.noise_seed;

    expect(seedOf(base)).toBe(111);
    expect(seedOf(reseeded)).toBe(222);
    expect(reseeded).not.toBe(base);

    const strip = (graph: Record<string, any>) => {
      const copy = structuredClone(graph);
      for (const node of Object.values(copy) as any[]) {
        if (node?.inputs && "noise_seed" in node.inputs) node.inputs.noise_seed = 0;
      }
      return JSON.stringify(copy);
    };
    expect(strip(reseeded)).toBe(strip(base));
  });

  it("refuses a graph with no seed rather than silently rendering the same take twice", () => {
    expect(() => reseedGraph({ "1": { class_type: "X", inputs: {} } }, 5)).toThrow(/noise_seed/);
  });
});
