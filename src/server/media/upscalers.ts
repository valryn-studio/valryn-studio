import type Database from "better-sqlite3";
import { getBackendByKind } from "../db/accessors/backends";
import { ComfyClient } from "../comfy/client";
import { missingWeights, type MissingModel } from "../models/required";
import {
  PROTEUS_MODEL,
  RTX_VSR_MODEL,
  SEEDVR2_MODEL,
  STARLIGHT_MODEL,
  type DetailChoice,
  type Detailer,
  type Upscaler,
  type UpscalerChoice,
} from "../../providers/fixtures";
import { SEEDVR2_UNET, SEEDVR2_VAE } from "../comfy/graphs/seedvr2";
import { topazReady, topazStatus, type TopazStatus } from "./topaz";

/*
  Which upscaler an upscale uses, and whether it adds detail first, is chosen
  for each upscale (upscale, upscale_film, assemble, Export); there is no
  studio-wide default. A call that names neither gets `auto` without detail.

  `auto` is decided once, when the job is queued: Topaz Proteus when the
  Topaz Video app is installed with Proteus downloaded, else NVIDIA RTX Video
  Super Resolution in Local ComfyUI. The job records the upscaler it was
  queued with and never switches: a Proteus job whose Topaz goes missing
  fails, it is not rendered with RTX VSR instead.
*/

/** The upscaler a choice names; `auto` is Proteus when Topaz is ready, else RTX VSR. */
export function resolveUpscaler(choice: UpscalerChoice, ready: boolean = topazReady()): Upscaler {
  if (choice !== "auto") return choice;
  return ready ? PROTEUS_MODEL : RTX_VSR_MODEL;
}

/** Normalize any detail input (legacy boolean, choice name, or model id) to a Detailer model id or false. */
export function resolveDetail(value: boolean | DetailChoice | Detailer | null | undefined): Detailer | false {
  if (value === true || value === "seedvr2" || value === SEEDVR2_MODEL) return SEEDVR2_MODEL;
  if (value === "starlight" || value === STARLIGHT_MODEL) return STARLIGHT_MODEL;
  return false;
}

/** The ComfyUI node RTX VSR needs (Comfy-Org's comfyui_nvidia_rtx_nodes). */
export const RTX_VSR_NODE = "RTXVideoSuperResolution";
/** The weights the detail pass loads. */
export const DETAIL_FILES = [SEEDVR2_UNET, SEEDVR2_VAE] as const;

export interface UpscalerStatus {
  /** What `auto` would queue now. */
  auto: Upscaler;
  topaz: TopazStatus;
  /** RTX VSR: whether the Local ComfyUI has the node; null when there is no Local connection or it did not answer. */
  rtx_vsr: { node: boolean | null };
  /** The detail pass: the SeedVR2 weights the Local connection is measured to lack; null when it could not be measured. */
  detail: { missing: MissingModel[] | null };
}

/** Everything Settings shows about upscaling: reads the disk, the task list and Local ComfyUI's node list; renders nothing. */
export async function upscalerStatus(db: Database.Database): Promise<UpscalerStatus> {
  const topaz = await topazStatus(db);
  const local = getBackendByKind("local", db);
  let node: boolean | null = null;
  let missing: MissingModel[] | null = null;
  if (local) {
    node = await new ComfyClient(local.url).hasNode(RTX_VSR_NODE).catch(() => null);
    missing = await missingWeights([{ backendId: local.id, provider: "local", files: DETAIL_FILES }], db).then(
      (lacks) => lacks.flatMap((connection) => connection.models),
      () => null,
    );
  }
  return { auto: resolveUpscaler("auto", topaz.installed && topaz.proteus), topaz, rtx_vsr: { node }, detail: { missing } };
}
