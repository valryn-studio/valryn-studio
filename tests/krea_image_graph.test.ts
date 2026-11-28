import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { buildKreaImageGraph, KREA_IMAGE_MODEL, KREA_IMAGE_TEXT_ENCODER, KREA_IMAGE_VAE } from "../src/server/comfy/graphs/krea_image";
import { reseedGraph } from "../src/server/comfy/reseed";
import { migrate } from "../src/server/db/migrate";
import { setSetting } from "../src/server/db/accessors/settings";
import { upsertBackend } from "../src/server/db/accessors/backends";
import { weightsNamed } from "../src/server/models/required";
import { KREA_STILLS_MODEL, QWEN_STILLS_MODEL } from "../src/server/providers/fixtures";
import { resolveGenerationRouting } from "../src/server/providers/routing";
import { validateWorkerDispatch } from "../src/server/queue/dispatch-rules";

const input = { prompt: "A lighthouse, dusk.\n  Two spaces  kept.", width: 1920, height: 1088, seed: 7 };

describe("Krea 2 Turbo graph", () => {
  it("is the official template's: its weights, euler on simple for 8 steps at cfg 1, the prompt byte for byte", () => {
    const graph = buildKreaImageGraph(input);
    const of = (type: string) => Object.values(graph).filter((node) => node.class_type === type).map((node) => node.inputs);
    expect(of("UNETLoader")[0].unet_name).toBe(KREA_IMAGE_MODEL);
    expect(of("CLIPLoader")[0]).toMatchObject({ clip_name: KREA_IMAGE_TEXT_ENCODER, type: "krea2" });
    expect(of("VAELoader")[0].vae_name).toBe(KREA_IMAGE_VAE);
    expect(of("CLIPTextEncode").map((node) => node.text)).toEqual([input.prompt]);
    expect(of("CFGGuider")[0].cfg).toBe(1);
    expect(of("BasicScheduler")[0]).toMatchObject({ scheduler: "simple", steps: 8, denoise: 1 });
    expect(of("KSamplerSelect")[0].sampler_name).toBe("euler");
    expect(of("EmptyLatentImage")[0]).toMatchObject({ width: 1920, height: 1088, batch_size: 1 });
    // No prompt enhancer: no LLM runs.
    expect(of("TextGenerate")).toEqual([]);
    expect(reseedGraph(graph, 9)["32"].inputs.noise_seed).toBe(9);
  });

  it("refuses references and sizes it cannot draw", () => {
    expect(() => buildKreaImageGraph({ ...input, referenceImages: ["a.png"] })).toThrow(/text alone/);
    expect(() => buildKreaImageGraph({ ...input, height: 1080 })).toThrow(/multiples of 16/);
  });

  it("needs its own pack and nothing of Qwen Image's", () => {
    expect(weightsNamed({ graph: buildKreaImageGraph(input) }).map((model) => [model.id, model.pack]))
      .toEqual([["krea-2-text-encoder", "krea"], ["krea-2-turbo", "krea"], ["krea-2-vae", "krea"]]);
  });
});

describe("Krea 2 Turbo routing", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    setSetting("fal_api_key", "test-fal-key", db);
    for (const kind of ["local", "fal"] as const) {
      upsertBackend({ id: `${kind}-default`, name: kind, kind, url: kind === "fal" ? "https://queue.fal.run" : "http://127.0.0.1:8188",
        is_active: 0, last_status: "connected", last_seen_at: new Date().toISOString() }, db);
    }
  });
  afterEach(() => db.close());

  it("is drawn only when named, and dispatch accepts it", () => {
    expect(resolveGenerationRouting({ kind: "image", provider: "local" }, db).model_id).toBe(QWEN_STILLS_MODEL);
    const routing = resolveGenerationRouting({ kind: "image", provider: "local", model: "krea" }, db);
    expect(routing.model_id).toBe(KREA_STILLS_MODEL);
    expect(() => validateWorkerDispatch("image_generate", { routing, promptGraph: {}, folder: { target_id: null, target_kind: null, subfolder: "images", role: "view" } }, "local")).not.toThrow();
  });

  it("is refused on FAL, with references, with Turbo and with a plugin, never drawn by another model", () => {
    const route = (more: object) => () => resolveGenerationRouting({ kind: "image", provider: "local", model: "krea", ...more } as any, db);
    expect(route({ provider: "fal" })).toThrow(/not on FAL/);
    expect(route({ referenceCount: 1 })).toThrow(/no reference images/);
    expect(route({ turbo: true })).toThrow(/Drop one/);
    expect(route({ workflow: "mine" })).toThrow(/not both/);
  });
});
