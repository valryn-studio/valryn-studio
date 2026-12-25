/**
 * The names the product calls a provider and the models that provider fixes.
 *
 * No database access here, so the client bundles can share the same definition the server uses.
 */
export type ProviderLabelKind = "fal" | "local" | "modal" | "runninghub";

/** The model the selected provider fixes for this media kind. */
export function getProviderModelLabel(provider: ProviderLabelKind | string, kind: "image" | "video"): string {
  if (kind === "image") return provider === "fal" ? "GPT Image 2.6" : "Qwen Image 2.1";
  // FAL has no built-in video model: its workflow plugins name themselves.
  return provider === "fal" ? "FAL.AI" : "MiniMax H3";
}

/** What the user calls the provider itself. */
export function getProviderDisplayName(provider: ProviderLabelKind | string): string {
  if (provider === "fal") return "FAL.AI";
  if (provider === "modal") return "Modal";
  if (provider === "runninghub") return "RunningHub";
  return "Local";
}

/** The model the selected provider fixes for audio kinds. */
export function getProviderAudioModelLabel(provider: ProviderLabelKind | string, kind: "speech" | "voice" | "music" | "sfx"): string {
  // FAL scores a take with Hunyuan Video Foley and text with MMAudio; Local and Modal run Foley for both.
  if (kind === "sfx") return provider === "fal" ? "MMAudio V2 · Foley for a take" : "Hunyuan Foley";
  if (kind === "speech" || kind === "voice") return "Qwen3-TTS";
  // FAL hosts Lyria 3.5; Local and Modal run ACE Music Flash, with YuE2 in the model menu.
  return provider === "fal" ? "Lyria 3.5" : "ACE Music Flash";
}
