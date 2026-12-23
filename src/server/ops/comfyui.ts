import crypto from "node:crypto";
import { defineStudioOp, opError } from "./define";
import { BundledError, bundledStatus, startBundled, stopBundled } from "../comfy/bundled";
import { getBackendByKind, setBackendModelsDir, upsertBackend } from "../db/accessors/backends";
import { listDownloads } from "../db/accessors/model-downloads";
import type Database from "better-sqlite3";

/** The pack's install as the queue records it: what is queued or running now, and the newest failure. */
function installProgress(db: Database.Database) {
  const rows = listDownloads(null, db).filter((row) => row.pack === "comfyui");
  const live = rows.filter((row) => row.status === "queued" || row.status === "running");
  const last = rows.at(-1);
  return {
    installing: live.length > 0,
    bytes_done: live.reduce((sum, row) => sum + row.bytes_done, 0),
    bytes_total: live.reduce((sum, row) => sum + row.bytes_total, 0),
    error: !live.length && last?.status === "failed" ? last.error : null,
  };
}

/*
  The bundled ComfyUI: the one Valryn installs for itself (the `comfyui` host
  pack) and starts and stops on request. It is installed like any host pack,
  with install_model_packs; these ops run it and point the Local connection at it.
*/

function refusal(error: unknown): never {
  if (error instanceof BundledError) throw opError(error.status, error.message);
  throw error;
}

export const getComfyuiStatus = defineStudioOp({
  name: "get_comfyui_status",
  description:
    "The bundled ComfyUI (the comfyui pack, installed with install_model_packs): whether it is installed with its custom nodes, its install progress, and its state: not_installed, stopped, starting, running, or other (a ComfyUI Valryn did not start answers on its port). Gives its URL and models folder. Reads the disk and probes loopback; starts nothing.",
  kind: "read",
  input: {},
  run: async (_input, { db }) => ({ ...(await bundledStatus()), install: installProgress(db) }),
});

export const startComfyui = defineStudioOp({
  name: "start_comfyui",
  description:
    "Only when the user asks: start the bundled ComfyUI on 127.0.0.1:8188. Returns at once with state starting; get_comfyui_status reads running once it answers (a minute or so). Refused when it is not installed, or when a ComfyUI Valryn did not start already answers there. It keeps running when Valryn restarts, until stop_comfyui.",
  kind: "write",
  input: {},
  run: async () => startBundled().catch(refusal),
});

export const stopComfyui = defineStudioOp({
  name: "stop_comfyui",
  description:
    "Only when the user asks: stop the bundled ComfyUI Valryn started. A Local job running on it fails. A ComfyUI Valryn did not start is refused, never stopped.",
  kind: "write",
  input: {},
  run: async () => stopBundled().catch(refusal),
});

export const useBundledComfyui = defineStudioOp({
  name: "use_bundled_comfyui",
  description:
    "Only when the user asks: point the Local connection at the bundled ComfyUI, its URL and its models folder, so Local renders there and install_model_packs installs weights into it. Creates the Local connection when there is none; does not change the selected provider.",
  kind: "write",
  input: {},
  async run(_input, { db }) {
    const status = await bundledStatus();
    if (!status.installed || !status.models_dir) {
      throw opError(
        409,
        'The bundled ComfyUI is not installed. Install the ComfyUI pack first (install_model_packs({packs: ["comfyui"]})).',
      );
    }
    const existing = getBackendByKind("local", db);
    const id = existing?.id ?? crypto.randomUUID();
    upsertBackend(
      {
        id,
        name: existing?.name ?? "Local ComfyUI",
        kind: "local",
        url: status.url,
        is_active: existing?.is_active ?? 0,
        last_status: "configured",
      },
      db,
    );
    setBackendModelsDir(id, status.models_dir, db);
    return { backend_id: id, url: status.url, models_dir: status.models_dir };
  },
});

export const COMFYUI_OPS = [getComfyuiStatus, startComfyui, stopComfyui, useBundledComfyui] as const;
