import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { buildH3BaseGraph, H3_FULL_STEPS } from "../src/server/comfy/graphs/h3_base";
import { buildH3Ref2VAGraph } from "../src/server/comfy/graphs/h3_ref2va";
import { buildQwenImageGraph, QWEN_IMAGE_MODEL } from "../src/server/comfy/graphs/qwen_image";
import { withKitchenAttention } from "../src/server/comfy/attention";
import { migrate } from "../src/server/db/migrate";
import { setSetting } from "../src/server/db/accessors/settings";
import { upsertBackend } from "../src/server/db/accessors/backends";
import { resolveGenerationRouting } from "../src/server/providers/routing";
import { validateWorkerDispatch } from "../src/server/queue/dispatch-rules";
import { H3_MODEL, H3_TURBO_MODEL, QWEN_STILLS_MODEL, QWEN_STILLS_TURBO_MODEL } from "../src/providers/fixtures";

/** Every node of an official template, top level and inside its subgraphs. */
function templateNodes(fileName: string): any[] {
  const data = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../workflow/${fileName}`), "utf-8"));
  return [...(data.nodes || []), ...(data.definitions?.subgraphs || []).flatMap((sg: any) => sg.nodes || [])];
}
const templateValue = (fileName: string, type: string) => templateNodes(fileName).find((n) => n.type === type)?.widgets_values;
/** The T2V template's subgraph widgets end with turbo_mode, the LoRA, its strength and turbo_steps. */
function templateTurboSteps(fileName: string): number {
  const node = templateNodes(fileName).find((n) => Array.isArray(n.widgets_values) && String(n.widgets_values.at(-3)).includes("_turbo_"));
  return node.widgets_values.at(-1);
}

const loraNode = (graph: Record<string, any>) => Object.entries(graph).find(([, n]) => n.class_type === "LoraLoaderModelOnly");

describe("MiniMax H3 Turbo, as the official templates wire it", () => {
  it("Frames loads the template's fl2v LoRA at strength 1 before the scheduler and guider, at its steps", () => {
    const full = buildH3BaseGraph({ prompt: "p", seed: 1 });
    expect(loraNode(full)).toBeUndefined();
    expect(full["21"].inputs.steps).toBe(H3_FULL_STEPS);

    const turbo = buildH3BaseGraph({ prompt: "p", seed: 1, turbo: true });
    const [id, lora] = loraNode(turbo)!;
    expect(lora.inputs).toEqual({
      model: ["10", 0],
      lora_name: templateValue("Minimax H3 Text to Video.json", "LoraLoaderModelOnly")[0],
      strength_model: 1,
    });
    expect(turbo["21"].inputs.model).toEqual([id, 0]);
    expect(turbo["35"].inputs.model).toEqual([id, 0]);
    expect(turbo["21"].inputs.steps).toBe(templateTurboSteps("Minimax H3 Text to Video.json"));
    expect(turbo["21"].inputs.steps).toBe(8);
  });

  it("References loads the template's ref2v LoRA at its 4 steps", () => {
    const turbo = buildH3Ref2VAGraph({ prompt: "p", seed: 1, imageReferences: [], turbo: true });
    const [id, lora] = loraNode(turbo)!;
    expect(lora.inputs.lora_name).toBe(templateValue("Minimax H3 Reference to Video.json", "LoraLoaderModelOnly")[0]);
    expect(turbo["21"].inputs.model).toEqual([id, 0]);
    expect(turbo["35"].inputs.model).toEqual([id, 0]);
    expect(turbo["21"].inputs.steps).toBe(
      templateNodes("Minimax H3 Reference to Video.json").find((n) => n.title === "Int (Lightning LoRA)").widgets_values[0],
    );
    expect(turbo["21"].inputs.steps).toBe(4);
  });

  it("comfy-kitchen attention sits between the UNET and the LoRA", () => {
    const graph = withKitchenAttention(buildH3BaseGraph({ prompt: "p", seed: 1, turbo: true }));
    const [ckId] = Object.entries(graph).find(([, n]) => n.class_type === "ModelAttentionBackend")!;
    expect(loraNode(graph)![1].inputs.model).toEqual([ckId, 0]);
  });
});

describe("Qwen Image 2.1 Turbo, as the official templates run it", () => {
  const template = "Qwen 2.1 Turbo Text to Image.json";

  it("swaps in the Turbo checkpoint and its 8-step manual schedule, euler at cfg 1", () => {
    const full = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, seed: 1 });
    expect(full["10"].inputs.unet_name).toBe(QWEN_IMAGE_MODEL);

    const turbo = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, seed: 1, turbo: true });
    expect(turbo["10"].inputs.unet_name).toBe(templateValue(template, "UNETLoader")[0]);
    expect(turbo["31"]).toEqual({ class_type: "ManualSigmas", inputs: { sigmas: templateValue(template, "ManualSigmas")[0] } });
    expect(turbo["30"].inputs.sampler_name).toBe(templateValue(template, "KSamplerSelect")[0]);
    expect(turbo["21"].inputs.cfg).toBe(templateValue(template, "CFGGuider")[0]);
    expect(turbo["11"].inputs.clip_name).toBe(templateValue(template, "CLIPLoader")[0]);
    expect(turbo["12"].inputs.vae_name).toBe(templateValue(template, "VAELoader")[0]);
  });

  it("refuses a step count, since the schedule is fixed", () => {
    expect(() => buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, steps: 20, turbo: true })).toThrow(/8-step schedule/);
  });
});

describe("Turbo routing", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    setSetting("fal_api_key", "test-fal-key", db);
    for (const kind of ["local", "fal"] as const) {
      upsertBackend(
        {
          id: `${kind}-default`,
          name: kind,
          kind,
          url: kind === "fal" ? "https://queue.fal.run" : "http://127.0.0.1:8188",
          is_active: 0,
          last_status: "connected",
          last_seen_at: new Date().toISOString(),
        },
        db,
      );
    }
  });
  afterEach(() => db.close());

  it("records the Turbo model ids, which dispatch accepts beside the full ones", () => {
    expect(resolveGenerationRouting({ kind: "video", provider: "local" }, db).model_id).toBe(H3_MODEL);
    expect(resolveGenerationRouting({ kind: "image", provider: "local" }, db).model_id).toBe(QWEN_STILLS_MODEL);
    const video = resolveGenerationRouting({ kind: "video", provider: "local", turbo: true }, db);
    const image = resolveGenerationRouting({ kind: "image", provider: "local", turbo: true }, db);
    expect(video.model_id).toBe(H3_TURBO_MODEL);
    expect(image.model_id).toBe(QWEN_STILLS_TURBO_MODEL);
    expect(() => validateWorkerDispatch("video_generate", { routing: video, promptGraph: {} }, "local")).not.toThrow();
    expect(() =>
      validateWorkerDispatch(
        "image_generate",
        { routing: image, promptGraph: {}, folder: { target_id: null, target_kind: null, subfolder: "images", role: "view" } },
        "local",
      ),
    ).not.toThrow();
  });

  it("refuses Turbo on FAL rather than dropping it", () => {
    expect(() => resolveGenerationRouting({ kind: "video", provider: "fal", turbo: true }, db)).toThrow(/Turbo/);
    expect(() => resolveGenerationRouting({ kind: "image", provider: "fal", turbo: true }, db)).toThrow(/Turbo/);
  });
});
