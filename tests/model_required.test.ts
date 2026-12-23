import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate } from "../src/server/db/migrate";
import { loadManifest } from "../src/server/comfy/manifest";
import { ComfyClient } from "../src/server/comfy/client";
import { buildQwenTtsGraph } from "../src/server/comfy/graphs/qwen_tts";
import { buildBreezeTtsGraph } from "../src/server/comfy/graphs/breeze_tts";
import { buildDrama3TtsGraph } from "../src/server/comfy/graphs/drama3_tts";
import { buildDrama3W4A8TtsGraph } from "../src/server/comfy/graphs/drama3_w4a8_tts";
import { assertWeightsPresent, missingWeights, weightsNamed } from "../src/server/models/required";

/**
 * Generation is refused, with nothing queued, when the connection it routes
 * to is measured to lack a weight the job's graph names — and only then.
 */

let db: Database.Database;
let dir: string;

beforeEach(async () => {
  db = new Database(":memory:");
  migrate(db);
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "valryn-required-"));
  // A local connection with no folder asks ComfyUI; no test reaches a real one.
  vi.spyOn(ComfyClient.prototype, "listModelFolders").mockRejectedValue(new Error("ComfyUI not running"));
});

afterEach(async () => {
  db.close();
  vi.restoreAllMocks();
  await fsp.rm(dir, { recursive: true, force: true });
});

const manifest = loadManifest();
const entry = (id: string) => manifest.models.find((model) => model.id === id)!;
const fileName = (id: string) => {
  const found = entry(id);
  return found.kind === "file" ? found.filename : "";
};
const speechGraph = () => buildQwenTtsGraph({ mode: "design", text: "Hello.", description: "A calm voice.", seed: 1 });
const speechModel = () => entry("qwen3-tts-12hz-1.7b-voicedesign");

async function install(id: string) {
  const found = entry(id);
  const target = path.join(dir, found.directory, found.kind === "file" ? found.filename : found.key_file);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const handle = await fsp.open(target, "w");
  await handle.truncate(found.kind === "file" ? found.size_bytes : 2 * 1024 * 1024);
  await handle.close();
}

describe("the weights a job needs", () => {
  it("are the ones its graph names, not everything of its type", () => {
    const graph = { "1": { class_type: "UNETLoader", inputs: { unet_name: fileName("h3-fl2va") } } };
    // A Frames take does not need the References checkpoint, though both are Video.
    expect(weightsNamed({ graph }).map((model) => model.id)).toEqual(["h3-fl2va"]);
  });

  it("finds the folder a speech node loads, with the tokenizer it loads beside it", () => {
    // Voice design never loads the cloning model.
    expect(weightsNamed({ graph: speechGraph() }).map((model) => model.id)).toEqual([
      "qwen3-tts-tokenizer-12hz",
      "qwen3-tts-12hz-1.7b-voicedesign",
    ]);
  });
});

describe("refusing work whose weights are missing", () => {
  it("finds the Drama 3 folder its generator loads from a fixed path, and nothing of another engine", () => {
    const graph = buildDrama3TtsGraph({ text: "Hello.", referenceAudioPath: "a.wav", referenceText: "Hi.", seed: 1 });
    expect(weightsNamed({ graph }).map((model) => model.id)).toEqual(["fish-drama-3"]);
  });

  it("finds Local Drama 3's W4A8 checkpoint and codec, never the FP8 folder", () => {
    const graph = buildDrama3W4A8TtsGraph({ text: "Hello.", referenceAudioPath: "a.wav", referenceText: "Hi.", seed: 1 });
    expect(weightsNamed({ graph }).map((model) => model.id)).toEqual(["fish-drama-3-w4a8", "fish-drama-3-codec"]);
  });

  it("finds the Breeze TTS 2 folder its loader picks a checkpoint from, and nothing of Qwen3-TTS", () => {
    const graph = buildBreezeTtsGraph({ mode: "design", text: "Hello.", description: "A calm voice.", seed: 1 });
    expect(weightsNamed({ graph }).map((model) => model.id)).toEqual(["breeze-tts-2-int8-hybrid"]);
  });

  it("refuses a local connection missing a weight in its models folder, naming the package", async () => {
    db.prepare("UPDATE backends SET models_dir = ? WHERE id = 'local-default'").run(dir);
    const need = { backendId: "local-default", provider: "local", graph: speechGraph() };

    const refusal = await assertWeightsPresent([need], db).catch((error) => error);
    expect(refusal.status).toBe(409);
    expect(refusal.message).toMatch(/Qwen3-TTS/);
    expect(refusal.data.missing_models[0].models.map((model: { id: string }) => model.id)).toEqual([
      "qwen3-tts-tokenizer-12hz",
      speechModel().id,
    ]);

    await install(speechModel().id);
    await install("qwen3-tts-tokenizer-12hz");
    await expect(assertWeightsPresent([need], db)).resolves.toBeUndefined();
  });

  it("asks the running ComfyUI when no models folder is set", async () => {
    vi.spyOn(ComfyClient.prototype, "listModelFolders").mockResolvedValue(["background_removal"]);
    vi.spyOn(ComfyClient.prototype, "listModels").mockResolvedValue([]);
    const missing = await missingWeights([{ backendId: "local-default", provider: "local", files: [fileName("birefnet")] }], db);
    expect(missing[0].models.map((model) => model.filename)).toEqual([fileName("birefnet")]);
  });

  it("measures the folders a custom node loads through ComfyUI's listing, by their key file", async () => {
    // qwen-tts registered, holding only the tokenizer: a Windows host answers with backslashes.
    vi.spyOn(ComfyClient.prototype, "listModelFolders").mockResolvedValue(["qwen-tts"]);
    vi.spyOn(ComfyClient.prototype, "listModels").mockResolvedValue(["Qwen3-TTS-Tokenizer-12Hz\\model.safetensors"]);
    const need = { backendId: "local-default", provider: "local", graph: speechGraph() };
    const missing = await missingWeights([need], db);
    expect(missing[0].models.map((model) => model.id)).toEqual([speechModel().id]);

    // A folder ComfyUI does not register holds nothing it can load.
    vi.spyOn(ComfyClient.prototype, "listModelFolders").mockResolvedValue([]);
    expect((await missingWeights([need], db))[0].models.map((model) => model.id)).toEqual(["qwen3-tts-tokenizer-12hz", speechModel().id]);
  });

  it("does not refuse what it could not measure, or work on FAL", async () => {
    const graph = { "1": { class_type: "UNETLoader", inputs: { unet_name: fileName("h3-fl2va") } } };
    await expect(assertWeightsPresent([{ backendId: "local-default", provider: "local", graph }], db)).resolves.toBeUndefined();
    await expect(assertWeightsPresent([{ backendId: "fal-default", provider: "fal", graph }], db)).resolves.toBeUndefined();
  });
});
