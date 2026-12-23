import type Database from "better-sqlite3";
import { loadManifest, type ModelEntry } from "../comfy/manifest";
import { ComfyClient } from "../comfy/client";
import { probeComfyModels, probeModalVolume } from "../comfy/preflight";
import { getBackend, type Backend } from "../db/accessors/backends";
import { getSetting } from "../db/accessors/settings";
import { opError } from "../errors";
import { entryInstalled } from "./download";
import { QWEN_TTS_CLONE_MODEL, QWEN_TTS_DESIGN_MODEL } from "../comfy/graphs/qwen_tts";
import { BREEZE_TTS_FOLDER } from "../comfy/graphs/breeze_tts";
import { DRAMA3_TTS_FOLDER } from "../comfy/graphs/drama3_tts";

/*
  Refuse work whose weights the connection does not have, before anything is
  queued.

  A job names its weights in the graph intake built for it, so the weights it
  needs are the manifest entries that graph names: a file by its filename, a
  folder by its last path segment. The Qwen3-TTS nodes choose their model by
  node rather than by input, so each node stands for its folder, and a folder a
  node loads on its own beside a named weight (the speech tokenizer, BigVGAN)
  comes with it: same package, same top folder. Work that builds its
  graph later, in segments (upscale, background removal), names its files
  instead. Nothing is inferred from a job's type, so a Frames take never asks
  for the References checkpoint.

  Only a measured absence refuses. A local connection is measured from its
  models folder, or, with none set, from what its running ComfyUI's /models
  lists, which also reaches a ComfyUI on another machine; Modal
  from its Volume through the CPU status probe. A connection that cannot be
  asked is not refused here: the worker pauses work on a missing connection,
  and dispatch still checks every file against ComfyUI's /object_info.
*/

export interface WeightNeed {
  /** The connection the job was routed to; FAL and unrouted work need none. */
  backendId: string | null;
  provider: string;
  graph?: unknown;
  files?: readonly string[];
}

export interface MissingModel {
  id: string;
  pack: string;
  pack_name: string;
  filename: string;
  directory: string;
  size_bytes: number;
}

export interface MissingOnConnection {
  backend_id: string;
  backend_name: string;
  models: MissingModel[];
}

/** Custom nodes that pick their model folder by node, not by an input. */
const NODE_MODELS: Record<string, string> = {
  FB_Qwen3TTSVoiceDesign: QWEN_TTS_DESIGN_MODEL,
  FB_Qwen3TTSVoiceClone: QWEN_TTS_CLONE_MODEL,
  // The loader picks its checkpoint by label inside this folder.
  BreezeTTS2LoadModel: BREEZE_TTS_FOLDER,
  // The generator loads its checkpoint from this fixed folder.
  RHDrama3Generate: DRAMA3_TTS_FOLDER,
};

/** Every string an input of a graph's nodes holds, and the folder each model-picking node loads. */
function graphStrings(graph: unknown): Set<string> {
  const strings = new Set<string>();
  if (!graph || typeof graph !== "object") return strings;
  for (const node of Object.values(graph as Record<string, unknown>)) {
    const { class_type, inputs } = (node ?? {}) as { class_type?: string; inputs?: Record<string, unknown> };
    if (class_type && NODE_MODELS[class_type]) strings.add(NODE_MODELS[class_type]);
    if (!inputs) continue;
    for (const value of Object.values(inputs)) if (typeof value === "string") strings.add(value);
  }
  return strings;
}

/** The last segment of a name, whichever separator ComfyUI used for a subfolder. */
function baseName(name: string): string {
  return name.split(/[\\/]/).pop() ?? name;
}

const topFolder = (entry: ModelEntry) => entry.directory.split("/")[0];

/** The manifest entries a job names, and the folders loaded beside them, in manifest order. */
export function weightsNamed(need: Pick<WeightNeed, "graph" | "files">, models: ModelEntry[] = loadManifest().models): ModelEntry[] {
  const named = new Set([...graphStrings(need.graph), ...(need.files ?? [])].map(baseName));
  const key = (entry: ModelEntry) => (entry.kind === "file" ? entry.filename : baseName(entry.directory));
  const direct = models.filter((entry) => named.has(key(entry)));
  const selectable = new Set(Object.values(NODE_MODELS));
  return models.filter(
    (entry) =>
      direct.includes(entry) ||
      (entry.kind === "folder" &&
        !selectable.has(key(entry)) &&
        direct.some((other) => other.pack === entry.pack && topFolder(other) === topFolder(entry))),
  );
}

/**
 * The entries of `entries` this connection is measured to lack, or null when it
 * could not be measured.
 */
async function measureMissing(backend: Backend, entries: ModelEntry[], db: Database.Database): Promise<ModelEntry[] | null> {
  if (backend.kind === "local") {
    if (backend.models_dir) {
      const missing: ModelEntry[] = [];
      for (const entry of entries) if (!(await entryInstalled(entry, backend.models_dir))) missing.push(entry);
      return missing;
    }
    // No folder named: ask the running ComfyUI, wherever it runs, what it can load.
    const present = await probeComfyModels(new ComfyClient(backend.url), entries);
    return present && entries.filter((entry) => !present.has(entry.id));
  }
  if (backend.kind === "modal") {
    const report = await probeModalVolume(backend.url, entries, {
      modalTokenId: getSetting("modal_token_id", db),
      modalTokenSecret: getSetting("modal_token_secret", db),
    });
    if (!report) return null;
    const present = new Set(report.models.filter((model) => model.present).map((model) => model.id));
    return entries.filter((entry) => !present.has(entry.id));
  }
  return null;
}

/** What each connection is measured to lack for these jobs; empty when nothing is. */
export async function missingWeights(needs: WeightNeed[], db: Database.Database): Promise<MissingOnConnection[]> {
  const manifest = loadManifest();
  const packNames = new Map(manifest.packs.map((pack) => [pack.id, pack.name]));
  const byBackend = new Map<string, Map<string, ModelEntry>>();
  for (const need of needs) {
    if (need.provider === "fal" || !need.backendId) continue;
    const wanted = byBackend.get(need.backendId) ?? new Map<string, ModelEntry>();
    for (const entry of weightsNamed(need, manifest.models)) wanted.set(entry.id, entry);
    byBackend.set(need.backendId, wanted);
  }

  const result: MissingOnConnection[] = [];
  for (const [backendId, wanted] of byBackend) {
    const backend = getBackend(backendId, db);
    if (!backend || wanted.size === 0) continue;
    const missing = await measureMissing(backend, [...wanted.values()], db);
    if (!missing?.length) continue;
    result.push({
      backend_id: backend.id,
      backend_name: backend.name,
      models: missing.map((entry) => ({
        id: entry.id,
        pack: entry.pack,
        pack_name: packNames.get(entry.pack) ?? entry.pack,
        filename: entry.kind === "file" ? entry.filename : baseName(entry.directory),
        directory: entry.directory,
        size_bytes: entry.size_bytes,
      })),
    });
  }
  return result;
}

/**
 * Refuse, with nothing queued, when a connection is measured to lack a weight
 * these jobs name. The refusal names the packages and files, and carries them
 * as `data.missing_models` for the app to show.
 */
export async function assertWeightsPresent(needs: WeightNeed[], db: Database.Database): Promise<void> {
  const missing = await missingWeights(needs, db);
  if (!missing.length) return;
  const lines = missing.map((connection) => {
    const packs = [...new Set(connection.models.map((model) => model.pack_name))].join(", ");
    const files = connection.models.map((model) => `${model.directory}/${model.filename}`).join(", ");
    return `${connection.backend_name} is missing ${packs} weights: ${files}.`;
  });
  throw opError(
    409,
    `${lines.join(" ")} Nothing was queued. Install them under Settings › Providers › Local (install_model_packs), or choose another connection.`,
    { missing_models: missing },
  );
}
