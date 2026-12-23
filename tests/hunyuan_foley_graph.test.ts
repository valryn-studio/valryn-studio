import { expect, test } from "vitest";
import Database from "better-sqlite3";
import { buildHunyuanFoleyGraph } from "../src/server/comfy/graphs/hunyuan_foley";
import { getSchemaSql } from "../src/server/db/migrate";
import { resolveOperationRouting } from "../src/server/providers/routing";
import { validateWorkerDispatch } from "../src/server/queue/dispatch-rules";
import { FAL_ENDPOINTS, HUNYUAN_FOLEY_MODEL } from "../src/providers/fixtures";
import { weightsNamed } from "../src/server/models/required";

test("the graph follows the pack's example workflow: fp8 model, its dependencies, the template's sampler settings", () => {
  const graph = buildHunyuanFoleyGraph({ prompt: "Rain on a tin roof", duration: 8, seed: 3 });
  expect(graph["10"]).toEqual({
    class_type: "HunyuanModelLoader",
    inputs: { model_name: "hunyuanvideo_foley_fp8_e4m3fn.safetensors", precision: "bf16", quantization: "auto" },
  });
  expect(graph["11"].inputs).toEqual({
    vae_name: "vae_128d_48k_fp16.safetensors",
    synchformer_name: "synchformer_state_dict_fp16.safetensors",
  });
  expect(graph["30"].inputs).toMatchObject({
    prompt: "Rain on a tin roof",
    negative_prompt: "",
    duration: 8,
    seed: 3,
    cfg_scale: 4.5,
    steps: 50,
    sampler: "euler",
    batch_size: 1,
    force_offload: true,
  });
  // From the prompt alone it takes no picture.
  expect(graph["30"].inputs.image).toBeUndefined();
  expect(graph["20"]).toBeUndefined();
  expect(graph["40"]).toEqual({
    class_type: "SaveAudioAdvanced",
    inputs: { audio: ["30", 0], filename_prefix: "Valryn_SFX", format: "mp3", "format.quality": "320k" },
  });
});

test("a take is read by ComfyUI's own video nodes and sets the frame rate", () => {
  const graph = buildHunyuanFoleyGraph({ prompt: "Footsteps", duration: 5, seed: 1, sourceVideoPath: "take.mp4" });
  expect(graph["20"]).toEqual({ class_type: "LoadVideo", inputs: { file: "take.mp4" } });
  expect(graph["21"]).toEqual({ class_type: "GetVideoComponents", inputs: { video: ["20", 0] } });
  expect(graph["30"].inputs).toMatchObject({ image: ["21", 0], frame_rate: ["21", 2] });
});

test("a length the sampler cannot render is refused", () => {
  expect(() => buildHunyuanFoleyGraph({ prompt: "x", duration: 0.5, seed: 1 })).toThrow(/1 to 60 s/);
  expect(() => buildHunyuanFoleyGraph({ prompt: "x", duration: 61, seed: 1 })).toThrow(/1 to 60 s/);
  expect(() => buildHunyuanFoleyGraph({ prompt: " ", duration: 5, seed: 1 })).toThrow(/prompt/);
});

test("the prompt reaches the sampler as written", () => {
  expect(buildHunyuanFoleyGraph({ prompt: "  rain on tin \n", duration: 5, seed: 1 })["30"].inputs.prompt).toBe("  rain on tin \n");
});

test("the graph names the Foley pack, so a Local connection without it is refused before queueing", () => {
  const named = weightsNamed({ graph: buildHunyuanFoleyGraph({ prompt: "x", duration: 5, seed: 1 }) }).map((entry) => entry.id);
  expect(named).toEqual(["hunyuan-foley-fp8", "hunyuan-foley-vae", "hunyuan-foley-synchformer"]);
});

function providers() {
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('local-comfy', 'Local', 'local', 'http://127.0.0.1:8188', 0, 'connected')`,
  ).run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-x', 'Modal', 'modal', 'https://x--valryn-studio-proxy.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 0, 'connected')`,
  ).run();
  return db;
}
const select = (db: Database.Database, connection_id: string) =>
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(JSON.stringify({ connection_id }));

test("sound effects on a ComfyUI provider are Foley, from text or a take, on the provider selected", () => {
  const db = providers();
  for (const [connection, provider] of [
    ["local-comfy", "local"],
    ["modal-x", "modal"],
  ] as const) {
    select(db, connection);
    expect(resolveOperationRouting("audio_generate", { audioKind: "sfx" }, db)).toMatchObject({
      provider,
      connection_id: connection,
      model_id: HUNYUAN_FOLEY_MODEL,
    });
    expect(resolveOperationRouting("audio_generate", { audioKind: "sfx", sourcePath: "take.mp4" }, db).model_id).toBe(HUNYUAN_FOLEY_MODEL);
  }
  db.close();
});

test("FAL keeps its own endpoints: MMAudio V2 for text, Foley for a take", () => {
  const db = providers();
  select(db, "fal-default");
  expect(resolveOperationRouting("audio_generate", { audioKind: "sfx" }, db).model_id).toBe(FAL_ENDPOINTS.audioSfx);
  expect(resolveOperationRouting("audio_generate", { audioKind: "sfx", sourcePath: "take.mp4" }, db).model_id).toBe(
    FAL_ENDPOINTS.audioSyncSfx,
  );
  db.close();
});

test("a worker runs Foley on Local or Modal, and refuses a job queued for MMAudio rather than render it with another model", () => {
  for (const kind of ["local", "modal"] as const) {
    const params = { audio_kind: "sfx", routing: { provider: kind, model_id: HUNYUAN_FOLEY_MODEL } };
    expect(() => validateWorkerDispatch("audio_generate", params, kind)).not.toThrow();
    expect(() => validateWorkerDispatch("audio_generate", { ...params, routing: { provider: kind, model_id: "mmaudio" } }, kind)).toThrow(
      /not supported/,
    );
  }
});
