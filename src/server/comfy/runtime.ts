import { readFileSync } from "node:fs";
import path from "node:path";
import type { ComfyClient } from "./client";
import { hostEntries, packRunsWithNodes, type ModelPack, type NodeEntry, type PortableEntry } from "./manifest";
import { installRoot } from "../install-root";

/*
  Which ComfyUI a connection runs, and which custom nodes it has: the engine
  beside the weights `list_model_packs` already lists.

  One shape for every ComfyUI-backed connection, whoever hosts it (Local and
  Modal today; a rented GPU such as RunPod or Vast.ai would fill the same
  fields). Each value says where it came from, because the three are
  different claims:

  - measured: asked of the running ComfyUI (`live`), or read from what a
    container wrote down when it booted (`boot_record`, with its time);
  - pinned: the build Valryn installs or deploys, from the file that pins it
    (the bundled ComfyUI's entries in `config/models.json`, Modal's
    `modal/valryn_h3/config.py`), which says what should be there, not what is;
  - unknown: null, shown as unavailable, never guessed.
*/

export interface ComfyRuntimeNode {
  /** The custom node's folder under `custom_nodes/`, which is how ComfyUI names its module. */
  name: string;
  /** `owner/name` on GitHub, when Valryn pins it. */
  repo: string | null;
  /** The commit Valryn installs or deploys; null for a node Valryn does not pin. */
  pinned_revision: string | null;
  /** Measured loaded (true) or measured absent (false); null when nothing could tell. */
  installed: boolean | null;
}

export interface ComfyRuntime {
  /** How the measured values were taken: asked live, read from a boot record, or not at all. */
  source: "live" | "boot_record" | "none";
  /** When they were measured; for a boot record, when that container booted. */
  measured_at: string | null;
  /** Whether `nodes[].installed` was measured at all (a boot record lists node classes, not their packages). */
  nodes_measured: boolean;
  version: {
    /** What ComfyUI itself reported. */
    measured: string | null;
    /** The release Valryn pins, when the pin names one. */
    pinned: string | null;
    /** The commit Valryn pins, when the pin names one. */
    pinned_commit: string | null;
    /** What the pin belongs to: the ComfyUI Valryn bundles, or the one it deploys. */
    pinned_by: "bundle" | "deployment" | null;
  };
  /** Valryn's pinned nodes first, then any other custom node the server loaded. */
  nodes: ComfyRuntimeNode[];
}

/** The custom-node folder a `/object_info` entry was loaded from, or null for ComfyUI's own nodes. */
export function customNodeModule(info: unknown): string | null {
  const pythonModule = (info as { python_module?: unknown } | null)?.python_module;
  if (typeof pythonModule !== "string" || !pythonModule.startsWith("custom_nodes.")) return null;
  return pythonModule.slice("custom_nodes.".length).split(".")[0] || null;
}

function sameName(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}

/** Join what is pinned with what was measured: a pinned node not seen is absent only when nodes were measured. */
function joinNodes(pinned: Omit<ComfyRuntimeNode, "installed">[], loaded: string[] | null): ComfyRuntimeNode[] {
  const rows: ComfyRuntimeNode[] = pinned.map((node) => ({
    ...node,
    installed: loaded ? loaded.some((name) => sameName(name, node.name)) : null,
  }));
  for (const name of loaded ?? []) {
    if (!rows.some((row) => sameName(row.name, name))) rows.push({ name, repo: null, pinned_revision: null, installed: true });
  }
  return rows;
}

/** The bundled ComfyUI's pinned release and nodes, from its host entries in `config/models.json`. */
export function bundledPins() {
  const entries = hostEntries("comfyui");
  const portable = entries.find((entry): entry is PortableEntry => entry.kind === "portable");
  const nodes = entries
    .filter((entry): entry is NodeEntry => entry.kind === "node")
    .map((entry) => ({ name: path.posix.basename(entry.directory), repo: entry.repo, pinned_revision: entry.revision }));
  return { version: portable?.revision ?? null, nodes };
}

/**
 * Modal's pinned ComfyUI commit and custom nodes, read from the deployment's
 * own constants (`COMFY_COMMIT`, and each `<X>_NODE_REPO` with its
 * `<X>_NODE_COMMIT`), so nothing is restated here. Null when the file is not
 * part of this installation.
 */
export function modalPins(file = path.join(installRoot(), "modal", "valryn_h3", "config.py")) {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    return null;
  }
  const constants = new Map<string, string>();
  for (const match of text.matchAll(/^([A-Z][A-Z0-9_]*)\s*=\s*"([^"]*)"\s*$/gm)) constants.set(match[1], match[2]);
  const nodes = [...constants.keys()]
    .filter((key) => key.endsWith("_NODE_REPO"))
    .map((key) => {
      const url = constants.get(key)!;
      const repo = url.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
      return { name: repo.split("/").pop() || repo, repo, pinned_revision: constants.get(key.replace(/_REPO$/, "_COMMIT")) ?? null };
    });
  return { commit: constants.get("COMFY_COMMIT") ?? null, nodes };
}

/** Custom nodes no Local graph uses: Drama 3 is its W4A8 build there, through ComfyUI-Drama3 (intake.ts). */
const NOT_LOCAL_NODES = new Set(["rh-runninghub/comfyui-rh-drama-3"]);

/**
 * Whether a connection runs a pack, by the custom nodes its ComfyUI pins. A
 * ComfyUI on this computer or the user's own machine is whatever the user
 * installed, so every pack a Local graph loads is offered there and preflight
 * measures what is missing. A cloud ComfyUI Valryn deploys runs what its image pins: Modal's
 * from `modal/valryn_h3/config.py`; a RunPod or Vast.ai image would answer
 * from its own pins here, with no edit to any pack.
 */
export function connectionRunsPack(
  kind: string,
  pack: ModelPack,
  pins: { nodes: { repo: string }[] } | null = kind === "modal" ? modalPins() : null,
): boolean {
  if (kind !== "modal") return !pack.nodes.some((repo) => NOT_LOCAL_NODES.has(repo.toLowerCase()));
  return packRunsWithNodes(pack, pins ? pins.nodes.map((node) => node.repo) : null);
}

/*
  A local ComfyUI answers `/object_info` by building every node's schema, which
  can take a second or more, and `list_model_packs` polls every 1.5 s while an
  install runs. Custom nodes only change when ComfyUI restarts, so a measurement
  is kept for a minute per address; a failed one is not kept.
*/
const LIVE_TTL_MS = 60_000;
const liveCache = new Map<string, { at: number; value: { version: string | null; nodes: string[]; measured_at: string } }>();

async function measureLive(client: ComfyClient, key: string, now: () => number) {
  const cached = liveCache.get(key);
  if (cached && now() - cached.at < LIVE_TTL_MS) return cached.value;
  try {
    const [stats, info] = await Promise.all([client.getSystemStats(), client.getObjectInfo()]);
    if (!info || typeof info !== "object") return null;
    const nodes = [
      ...new Set(
        Object.values(info)
          .map(customNodeModule)
          .filter((name): name is string => Boolean(name)),
      ),
    ].sort();
    const version = typeof stats?.system?.comfyui_version === "string" ? stats.system.comfyui_version : null;
    const value = { version, nodes, measured_at: new Date(now()).toISOString() };
    liveCache.set(key, { at: now(), value });
    return value;
  } catch {
    liveCache.delete(key);
    return null;
  }
}

/** For tests: forget cached measurements. */
export function clearRuntimeCache() {
  liveCache.clear();
}

/**
 * A local ComfyUI, asked directly. `bundled` adds the pinned build Valryn
 * installed; a ComfyUI the user installed has no pin, and Valryn's own nodes
 * are still listed so a missing one shows.
 */
export async function localRuntime(
  client: ComfyClient,
  options: { key: string; bundled: boolean; now?: () => number },
): Promise<ComfyRuntime> {
  const pins = bundledPins();
  const live = await measureLive(client, options.key, options.now ?? Date.now);
  const known = pins.nodes.map((node) => (options.bundled ? node : { ...node, pinned_revision: null }));
  return {
    source: live ? "live" : "none",
    measured_at: live?.measured_at ?? null,
    nodes_measured: Boolean(live),
    version: {
      measured: live?.version ?? null,
      pinned: options.bundled ? pins.version : null,
      pinned_commit: null,
      pinned_by: options.bundled && pins.version ? "bundle" : null,
    },
    nodes: joinNodes(known, live?.nodes ?? null),
  };
}

/**
 * Modal, from the CPU status probe's boot record (never the GPU endpoint) and
 * the deployment's pins. The record lists node classes, not the packages they
 * came from, so whether each pinned node loaded stays unmeasured.
 */
export function modalRuntime(record: { comfyui_version?: string; nodes_verified_at?: string } | null, pins = modalPins()): ComfyRuntime {
  const recorded = Boolean(record?.nodes_verified_at);
  return {
    source: recorded ? "boot_record" : "none",
    measured_at: recorded ? record!.nodes_verified_at! : null,
    nodes_measured: false,
    version: {
      measured: (recorded && record?.comfyui_version) || null,
      pinned: null,
      pinned_commit: pins?.commit ?? null,
      pinned_by: pins?.commit ? "deployment" : null,
    },
    nodes: joinNodes(pins?.nodes ?? [], null),
  };
}
