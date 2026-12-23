import type Database from "better-sqlite3";
import { z } from "zod";
import { ComfyClient } from "../../comfy/client";
import { getBackend } from "../../db/accessors/backends";
import { topazFfmpeg, topazStarlightReady, TOPAZ_MISSING, TOPAZ_STARLIGHT_MISSING } from "../../media/topaz";
import { DETAIL_FILES, resolveDetail, resolveUpscaler, RTX_VSR_NODE } from "../../media/upscalers";
import { assertWeightsPresent } from "../../models/required";
import {
  DETAIL_CHOICES,
  PROTEUS_MODEL,
  SEEDVR2_MODEL,
  STARLIGHT_MODEL,
  UPSCALER_CHOICES,
  type DetailChoice,
  type Detailer,
  type Upscaler,
  type UpscalerChoice,
} from "../../../providers/fixtures";
import { resolveOperationRouting } from "../../providers/routing";
import { opError } from "../define";

export const upscalerInput = z
  .enum(UPSCALER_CHOICES)
  .optional()
  .describe(
    "Omitted: auto. auto: Topaz Proteus when the Topaz Video app is installed with Proteus downloaded, else rtx-vsr; decided once when the job is queued. topaz-proteus: sharpest and steadiest, about 3 s of GPU per second of video at 2x; needs the Topaz Video app (open it if Proteus fails with a licence error). rtx-vsr: NVIDIA RTX Video Super Resolution in Local ComfyUI, about as fast, the most faithful but plainer; needs an RTX GPU and Comfy-Org's comfyui_nvidia_rtx_nodes.",
  );

export const detailInput = z
  .union([z.boolean(), z.enum([...DETAIL_CHOICES, SEEDVR2_MODEL, STARLIGHT_MODEL])])
  .optional()
  .describe(
    "Opt-in only (omitted/false/'none': no detail pass; Starlight and SeedVR2 can alter faces: aging, eye colour, makeup). 'starlight' (or 'topaz-starlight'): first detail at source resolution with Topaz Starlight Precise 2.6 (slp-26, sharpness 1, ~24 s/s; needs Topaz Video with Starlight 2.6 downloaded). true/'seedvr2' (or 'seedvr2-7b-int8'): first detail with SeedVR2 7B in Local ComfyUI (~16 s/s, needs the SeedVR2 detail pack).",
  );

/** The upscaler and detail an upscale runs with: the call's own, else auto without detail, `auto` decided now. */
export function chooseUpscale(
  upscaler: UpscalerChoice | undefined,
  detail: boolean | DetailChoice | Detailer | undefined,
): { upscaler: Upscaler; detail: Detailer | false } {
  return { upscaler: resolveUpscaler(upscaler ?? "auto"), detail: resolveDetail(detail) };
}

/**
 * Refuse before queueing what cannot run here: Proteus without the Topaz
 * app, Starlight without Topaz neuroserver + slp26 weights, RTX VSR or
 * SeedVR2 detail without a Local ComfyUI, RTX VSR when that ComfyUI answers
 * without the node, SeedVR2 detail when it is measured to lack SeedVR2's
 * weights. A ComfyUI that does not answer is not refused: the job waits for it.
 */
export async function requireUpscale(db: Database.Database, upscaler: Upscaler, detail: Detailer | false): Promise<void> {
  if (upscaler === PROTEUS_MODEL && !topazFfmpeg()) throw opError(400, TOPAZ_MISSING);
  if (detail === STARLIGHT_MODEL && !topazStarlightReady()) throw opError(400, TOPAZ_STARLIGHT_MISSING);
  const needsComfy = upscaler !== PROTEUS_MODEL || detail === SEEDVR2_MODEL;
  if (!needsComfy) return;
  const routing = resolveOperationRouting("video_upscale", undefined, db);
  const backend = routing.connection_id ? getBackend(routing.connection_id, db) : null;
  if (!backend)
    throw opError(
      409,
      `${detail === SEEDVR2_MODEL ? "SeedVR2 detail" : "RTX Video Super Resolution"} runs in Local ComfyUI, which is not set up. Set it up under Settings › Providers.`,
    );
  if (upscaler !== PROTEUS_MODEL) {
    const hasNode = await new ComfyClient(backend.url).hasNode(RTX_VSR_NODE).catch(() => null);
    if (hasNode === false)
      throw opError(
        409,
        `${backend.name} has no ${RTX_VSR_NODE} node. Install Comfy-Org's comfyui_nvidia_rtx_nodes (search RTX in ComfyUI-Manager), restart ComfyUI, and upscale again.`,
      );
  }
  if (detail === SEEDVR2_MODEL) await assertWeightsPresent([{ backendId: backend.id, provider: "local", files: DETAIL_FILES }], db);
}
