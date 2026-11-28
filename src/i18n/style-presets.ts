import type { MessageKey } from "./index";

/*
  Style preset ids to the message key that *displays* them.

  This is the display side only. Prompt composition keeps its own English
  constants in `components/workspace/create-bar/model.ts`
  (`STYLE_PRESET_LABELS`, `getStyleLabel`), and the two must not be merged: a
  style label reaches the model inside a prompt, and a translated prompt is the
  hidden rewrite Valryn refuses to make. The lists are expected to hold the same
  preset ids, and to mean different things.

  Two ids are aliases that display as another preset's name, which is why this
  is a map and not a naming rule.
*/
const STYLE_PRESET_KEYS: Record<string, MessageKey> = {
  cinematic: "style.cinematic",
  "3d-animation": "style.3dAnimation",
  corporate: "style.corporate",
  documentary: "style.documentary",
  "16mm-doc": "style.documentary",
  anime: "style.anime",
  "social-media": "style.socialMedia",
  illustrated: "style.3dAnimation",
};

/** The message key for a preset's display name, or null when the id is unknown. */
export function stylePresetKey(presetId?: string | null): MessageKey | null {
  if (!presetId) return null;
  return STYLE_PRESET_KEYS[presetId] ?? null;
}
