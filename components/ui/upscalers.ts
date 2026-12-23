import type { MessageKey } from "@/src/i18n";

/*
  The upscaler choices Export offers for each export, as the upscale ops
  take them. `auto` is Topaz Proteus
  when the Topaz Video app is ready, else RTX Video Super Resolution, decided
  when the job is queued.
*/

export type UpscalerChoice = "auto" | "topaz-proteus" | "rtx-vsr";
export type DetailChoice = "none" | "starlight" | "seedvr2";

export const UPSCALER_OPTIONS: Array<{ value: UpscalerChoice; label: MessageKey }> = [
  { value: "auto", label: "upscale.auto" },
  { value: "topaz-proteus", label: "upscale.proteus" },
  { value: "rtx-vsr", label: "upscale.rtxVsr" },
];

export const DETAIL_OPTIONS: Array<{ value: DetailChoice; label: MessageKey }> = [
  { value: "none", label: "upscale.detailNone" },
  { value: "starlight", label: "upscale.detailStarlight" },
  { value: "seedvr2", label: "upscale.detailSeedvr2" },
];

/**
  The custom node RTX VSR runs on, as `list_model_packs`' runtime names it: its
  folder under custom_nodes (the bundled ComfyUI's entry in config/models.json).
*/
export const RTX_VSR_NODE_FOLDER = "nvidia_rtx_nodes_comfyui";

/** What get_upscaler_status reports (the fields the app reads). */
export interface UpscalerStatus {
  auto: Exclude<UpscalerChoice, "auto">;
  topaz: {
    installed: boolean;
    proteus: boolean;
    starlight: boolean;
    app_open: boolean | null;
    last_test: { status: "passed" | "failed"; checked_at: string; ms: number; error: string | null } | null;
  };
  rtx_vsr: { node: boolean | null };
  detail: { missing: Array<{ filename: string; directory: string }> | null };
}
