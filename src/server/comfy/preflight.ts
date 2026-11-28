import {
  ComfyClient,
  modalAuthHeaders,
  assertBackendUrl,
  modalControlPlaneOrigin,
  type ComfyClientOptions,
} from "./client";
import { loadManifest, modelUrl, resolvePacks, type FileEntry, type ModelEntry } from "./manifest";

/**
 * One manifest entry and whether the backend has it.
 *
 * Identified by the manifest `id`, not by `filename`. The three Qwen3-TTS
 * folders all prove themselves with a file called `model.safetensors`, so a
 * presence map keyed by filename collapsed them into one entry and reported
 * two of the three as present whenever any one of them was.
 */
export interface ModelPresence {
  id: string;
  pack: string;
  /** The name ComfyUI reports, for a `file` entry; a folder's `key_file`. */
  filename: string;
  role: string;
  type: string;
  directory: string;
  size_bytes: number;
  license: string;
  license_type: string;
  /** Derived from repo, revision and path; absent for a folder, which is staged whole. */
  url: string | null;
  present: boolean;
}

/** A manifest entry as a presence row, before anything is known about the backend. */
export function presenceRow(entry: ModelEntry): ModelPresence {
  return {
    id: entry.id,
    pack: entry.pack,
    filename: entry.kind === "file" ? entry.filename : entry.key_file,
    role: entry.role,
    type: entry.type,
    directory: entry.directory,
    size_bytes: entry.size_bytes,
    license: entry.license,
    license_type: entry.license_type,
    url: entry.kind === "file" ? modelUrl(entry) : null,
    present: false,
  };
}

export interface PreflightReport {
  ok: boolean;
  /** The deployment answered. Not a claim that ComfyUI itself is up. */
  reachable: boolean;
  /**
   * Where model presence came from. `modal-volume` means the CPU status
   * endpoint listed files on the Volume without waking the GPU container, so
   * ComfyUI was never contacted.
   */
  source: "comfyui" | "modal-volume";
  /**
   * Whether the node list was actually measured. When false, `missing_nodes` is
   * empty because nothing was checked — never because everything is present.
   *
   * On the Modal path this can be true without ComfyUI being contacted: the GPU
   * container writes what it saw at boot to the Volume, and the CPU probe reads
   * it back. That is a real measurement of a real container, but of a past one —
   * `nodes_verified_at` carries when, and callers must show it rather than
   * present a stale reading as live.
   */
  nodes_verified: boolean;
  /** When the node list was measured, if it was measured at boot. */
  nodes_verified_at?: string;
  /** Measured GPU-container boot time from the same boot record. */
  boot_seconds?: number;
  comfyui_version?: string;
  gpu?: {
    name: string;
    vram_total_gb: number;
    vram_free_gb: number;
  };
  missing_nodes: string[];
  models: ModelPresence[];
  present_count: number;
  total_count: number;
  error?: string;
}

export const REQUIRED_NODES = [
  "MiniMaxH3ReferenceToVideo",
  "MiniMaxH3ImageToVideo",
  "UNETLoader",
  "CLIPLoader",
  "VAELoader",
  "VAEDecode",
  "VAEDecodeAudio",
  "CreateVideo",
  "SaveVideo",
  "KSamplerSelect",
  "SamplerCustomAdvanced",
  "BasicScheduler",
  "BasicGuider",
  "RandomNoise",
];

/** Every manifest entry, in manifest order. */
export function loadModelManifest(): ModelEntry[] {
  return loadManifest().models;
}

/**
 * The weights a connection cannot render anything without: the entries of the
 * manifest's `required` packs.
 *
 * Every other pack is a capability someone may not have installed, and asking
 * for one that is absent is refused before it runs by `assertGraphRunnable`,
 * naming the file. So this deliberately does NOT cover Images, Speech, Music,
 * SFX or the editor utilities — reporting a connection broken because someone
 * chose not to install the 16 GiB Images package would
 * be a false failure. `packPresence` is how a caller reports those.
 */
export function loadConnectionModels(): FileEntry[] {
  const manifest = loadManifest();
  const required = new Set(manifest.packs.filter((p) => p.required).map((p) => p.id));
  // Only `file` entries: ComfyUI never lists a folder a custom node loads itself,
  // so a folder can never be found present through `/object_info`.
  return manifest.models.filter((m): m is FileEntry => m.kind === "file" && required.has(m.pack));
}

export interface PackPresence {
  id: string;
  name: string;
  unlocks: string;
  required: boolean;
  requires: string[];
  size_bytes: number;
  present_count: number;
  total_count: number;
  /** Every entry of the pack is on the backend. */
  installed: boolean;
}

/**
 * Pack-level presence, which is what an installer and the setup screen ask
 * about: not "is this one file there" but "can this backend do speech yet".
 *
 * `presence` carries whatever was measured. An entry the caller could not
 * measure must be absent from it rather than present-and-false, so that a
 * folder ComfyUI cannot list is not reported as missing on a backend that has
 * it; such a pack reports `present_count` below `total_count` and
 * `installed: false`, which is honest about not knowing.
 */
export function packPresence(presence: ModelPresence[], manifest = loadManifest()): PackPresence[] {
  const seen = new Map(presence.map((row) => [row.id, row]));
  return manifest.packs.map((pack) => {
    const entries = manifest.models.filter((m) => m.pack === pack.id);
    const present = entries.filter((m) => seen.get(m.id)?.present === true);
    return {
      id: pack.id,
      name: pack.name,
      unlocks: pack.unlocks,
      required: pack.required,
      requires: pack.requires,
      size_bytes: entries.reduce((sum, m) => sum + m.size_bytes, 0),
      present_count: present.length,
      total_count: entries.length,
      installed: present.length === entries.length,
    };
  });
}

export { resolvePacks };

/** The loader inputs that name a weight file, across the core and Hunyuan Foley loaders. */
const MODEL_FILE_INPUTS: Array<[string, string]> = [
  ["UNETLoader", "unet_name"],
  ["CLIPLoader", "clip_name"],
  ["VAELoader", "vae_name"],
  ["CheckpointLoaderSimple", "ckpt_name"],
  ["LoraLoaderModelOnly", "lora_name"],
  ["HunyuanModelLoader", "model_name"],
  ["HunyuanDependenciesLoader", "vae_name"],
  ["HunyuanDependenciesLoader", "synchformer_name"],
  ["LoadBackgroundRemovalModel", "bg_removal_name"],
];

/** Every model filename ComfyUI reports across the loader combos. */
export function collectAvailableFiles(objectInfo: Record<string, any>): Set<string> {
  const files = new Set<string>();
  for (const [node, input] of MODEL_FILE_INPUTS) {
    // A combo is listed as [choices, config], or in newer nodes as ["COMBO", {options: choices}].
    const spec = objectInfo[node]?.input?.required?.[input];
    const choices = spec?.[0] === "COMBO" ? spec?.[1]?.options : spec?.[0];
    if (Array.isArray(choices)) for (const file of choices) files.add(file);
  }
  return files;
}

/**
 * Ask a running ComfyUI which manifest weights it can load, by manifest `id`,
 * or null when it could not be asked.
 *
 * ComfyUI's `/models/<folder>` lists every file under a registered folder,
 * the folders a custom node loads whole included, so this measures each entry
 * by its path inside its top folder: a file by its filename, a folder by its
 * key file. That is what a local check needs when ComfyUI runs on another
 * machine whose disk Valryn cannot read, and it sees `extra_model_paths.yaml`.
 * It has no sizes, so a weight copied in short reads as present; an install
 * from Valryn only appears under its name once complete.
 *
 * A top folder ComfyUI does not register holds nothing it can load, so its
 * entries are absent, not unmeasured.
 */
export async function probeComfyModels(client: ComfyClient, entries: ModelEntry[]): Promise<Set<string> | null> {
  try {
    const folders = await client.listModelFolders();
    if (!Array.isArray(folders)) return null;
    const listings = new Map<string, Set<string>>();
    const present = new Set<string>();
    for (const entry of entries) {
      const [top, ...rest] = entry.directory.split("/");
      if (!folders.includes(top)) continue;
      if (!listings.has(top)) {
        const files = await client.listModels(top);
        if (!Array.isArray(files)) return null;
        // A Windows host answers with backslashes.
        listings.set(top, new Set(files.map((file) => String(file).replace(/\\/g, "/"))));
      }
      const name = entry.kind === "file" ? entry.filename : entry.key_file;
      if (listings.get(top)!.has([...rest, name].join("/"))) present.add(entry.id);
    }
    return present;
  } catch {
    return null;
  }
}

/**
 * URL of the CPU status endpoint that sits beside a Modal ComfyUI deployment.
 *
 * Modal names a web endpoint `<workspace>--<app>-<function>.modal.run`, so the
 * app segment is rewritten and the workspace prefix is left alone. Returns the
 * input unchanged when it does not match, and the caller treats that as "no
 * status endpoint" rather than guessing.
 */
export function deriveModalCheckStatusUrl(backendUrl: string): string {
  const origin = modalControlPlaneOrigin(backendUrl);
  return origin ? `${origin}/status` : backendUrl;
}

/**
 * Ask the Modal Volume what weights are staged, on CPU.
 *
 * Waking the GPU container to answer "are the files there" costs a cold start
 * and real money, so this asks a 0.25-core function instead. The tradeoff is
 * that it learns *nothing* about ComfyUI: not its version, not its custom
 * nodes, not VRAM. The report says so via `nodes_verified: false` rather than
 * reporting an empty `missing_nodes` that reads like a clean bill of health.
 */
export async function probeModalVolume(
  backendUrl: string,
  configuredModels: ModelEntry[],
  options?: ComfyClientOptions
): Promise<PreflightReport | null> {
  const checkStatusUrl = deriveModalCheckStatusUrl(backendUrl);
  if (checkStatusUrl === backendUrl) return null;

  try {
    assertBackendUrl(checkStatusUrl, !!(options?.modalTokenId || options?.modalTokenSecret));
    const res = await fetch(checkStatusUrl, {
      method: "GET",
      redirect: 'error',
      headers: modalAuthHeaders(options),
      // A cold 0.25-core replica plus a Volume reload routinely exceeds 5s.
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;

    const data = await res.json();
    if (!data || !Array.isArray(data.models)) return null;

    /*
      Keyed by the manifest `id` the staging reports back — never by filename
      alone, because the three Qwen3-TTS folders are each proven by a file
      called `model.safetensors`, so a filename key made any one of them
      present mean all three were.

      A deployment that has not been redeployed since ids were added reports
      rows with `directory` and `filename` and no `id`. That pair is itself
      unambiguous (it was the bare filename that collided), so it is used as a
      fallback rather than reading the whole Volume as empty: a staged Volume
      reported as 0 of 24 sends someone to re-download 112 GiB they already
      have, and tells the connection test to call a working backend broken.
      Remove the fallback once no older deployment is in use.
    */
    const byId = new Map<string, boolean>();
    const byPath = new Map<string, boolean>();
    for (const row of data.models as Array<Record<string, unknown>>) {
      if (typeof row.id === "string" && row.id) byId.set(row.id, Boolean(row.present));
      if (typeof row.directory === "string" && typeof row.filename === "string") {
        byPath.set(`${row.directory}/${row.filename}`, Boolean(row.present));
      }
    }

    const models: ModelPresence[] = configuredModels.map((entry) => {
      const row = presenceRow(entry);
      const reported = byId.has(entry.id) ? byId.get(entry.id) : byPath.get(`${row.directory}/${row.filename}`);
      return { ...row, present: reported === true };
    });
    const present_count = models.filter((m) => m.present).length;

    /*
      The boot record is the one thing this probe can report about ComfyUI
      without waking anything: the GPU container wrote down its node list and
      version the last time it booted, and committed it to the same Volume.
      It is a measurement, so it is reported — carrying the timestamp that says
      how old it is. No record means `nodes_verified: false`, as before.
    */
    const record = (data as any).boot_record;
    const recordedNodes: string[] | null = Array.isArray(record?.nodes) ? record.nodes : null;

    return {
      ok: present_count === models.length,
      // The deployment answered. Whether ComfyUI is up right now is a separate
      // question this endpoint cannot answer, which is what `source` records.
      reachable: true,
      source: "modal-volume",
      nodes_verified: Boolean(recordedNodes),
      nodes_verified_at: recordedNodes ? record.recorded_at : undefined,
      boot_seconds:
        recordedNodes && Number.isFinite(Number(record.boot_seconds))
          ? Number(record.boot_seconds)
          : undefined,
      // Version and GPU are quoted from the record, never synthesised: with no
      // record they stay absent.
      comfyui_version: recordedNodes ? record.comfyui_version || undefined : undefined,
      missing_nodes: recordedNodes ? REQUIRED_NODES.filter((n) => !recordedNodes.includes(n)) : [],
      models,
      present_count,
      total_count: models.length,
    };
  } catch {
    return null;
  }
}

/*
  `runPreflight` lived here: a second model-preflight implementation serving
  `/api/models`, whose UI (ConnectionWidget and the settings model panel) was
  removed. The live check is `app/api/backends/test`, which diffs the manifest
  against ComfyUI's `/object_info` for a local backend and against
  `probeModalVolume` for Modal, and records the result on the connection.
*/

export interface GraphValidationIssue {
  node_id: string;
  class_type: string;
  problem: "missing_node" | "unknown_input" | "missing_required_input" | "missing_model_file";
  detail: string;
}

/**
 * Validate a built graph against a backend's /object_info before dispatch.
 *
 * This is the guard that turns "ComfyUI HTTP 400" into "MiniMaxH3ImageToVideo
 * has no input named start_image on this backend". Node schemas move between
 * ComfyUI releases, and we build graphs in code precisely so we can check them.
 */
export function validateGraph(
  graph: Record<string, any>,
  objectInfo: Record<string, any>
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = [];
  const availableFiles = collectAvailableFiles(objectInfo);

  for (const [nodeId, node] of Object.entries(graph)) {
    const classType = (node as any)?.class_type;
    if (!classType) continue;

    const schema = objectInfo[classType];
    if (!schema) {
      issues.push({
        node_id: nodeId,
        class_type: classType,
        problem: "missing_node",
        detail: `Node type "${classType}" is not installed on this backend.`,
      });
      continue;
    }

    const required = schema.input?.required || {};
    const optional = schema.input?.optional || {};
    const known = new Set([...Object.keys(required), ...Object.keys(optional)]);
    const provided = (node as any).inputs || {};

    for (const inputName of Object.keys(provided)) {
      // Dynamic multi-inputs are declared under their group name ("ref_images")
      // and addressed per-slot ("ref_images.ref_image_0").
      const groupName = inputName.includes(".") ? inputName.split(".")[0] : inputName;
      if (!known.has(inputName) && !known.has(groupName)) {
        issues.push({
          node_id: nodeId,
          class_type: classType,
          problem: "unknown_input",
          detail: `"${classType}" has no input named "${inputName}". Available: ${[...known].join(", ")}.`,
        });
      }
    }

    for (const inputName of Object.keys(required)) {
      /*
        An autogrow input ("images" on Qwen Image's encoder) is declared once
        with a template and supplied per slot ("images.image_1"). It is
        satisfied by as many slots as its template's `min` — which is 0 for
        Qwen, so a text-only still is valid. Reading it as a plain required
        input refused every Qwen still without references.
      */
      const template = (required[inputName] as any)?.[1]?.template;
      if (template) {
        const slots = Object.keys(provided).filter((key) => key.startsWith(`${inputName}.`)).length;
        const min = Number(template.min ?? 0);
        if (slots < min) {
          issues.push({
            node_id: nodeId,
            class_type: classType,
            problem: "missing_required_input",
            detail: `"${classType}" needs at least ${min} "${inputName}" input${min === 1 ? "" : "s"}; got ${slots}.`,
          });
        }
        continue;
      }
      if (provided[inputName] === undefined) {
        issues.push({
          node_id: nodeId,
          class_type: classType,
          problem: "missing_required_input",
          detail: `"${classType}" requires input "${inputName}".`,
        });
      }
    }

    // Model files referenced by loaders must actually exist on this backend.
    for (const fileInput of MODEL_FILE_INPUTS.filter(([node]) => node === classType).map(([, input]) => input)) {
      const value = provided[fileInput];
      if (typeof value === "string" && !availableFiles.has(value)) {
        issues.push({
          node_id: nodeId,
          class_type: classType,
          problem: "missing_model_file",
          detail: `Model file "${value}" is not present on this backend.`,
        });
      }
    }
  }

  return issues;
}

export class PreflightError extends Error {
  issues: GraphValidationIssue[];
  constructor(issues: GraphValidationIssue[]) {
    super(`Preflight failed:\n${issues.map((i) => `  • [node ${i.node_id}] ${i.detail}`).join("\n")}`);
    this.name = "PreflightError";
    this.issues = issues;
  }
}

export async function assertGraphRunnable(graph: Record<string, any>, client: ComfyClient): Promise<void> {
  const objectInfo = await client.getObjectInfo();
  const issues = validateGraph(graph, objectInfo);
  if (issues.length > 0) throw new PreflightError(issues);
}
