import { t, type MessageKey } from "@/src/i18n";
/**
 * What a reference image is called, everywhere it is named: one label rule,
 * so every surface that shows a still gives it the same name.
 */
export type ImageRole = "face" | "body" | "full" | "view";

/**
 * The standard label for a still: `${asset_name} - ${roleLabel}`.
 *
 * An unfiled still says so rather than borrowing a name it does not have — that
 * is what the Unassigned library is, and a still that looks filed when it is not
 * is the auto-named-asset problem in miniature.
 */
export function formatImageLabel(assetName?: string | null, _role?: string | null, label?: string | null): string {
  if (!assetName) return label || t("media.unassigned");
  return label ? t("media.assetLabel", { asset: assetName, label }) : assetName;
}

/** Framing order for a character's reference set: identity first, then build. */
export const ROLE_ORDER: Record<string, number> = { face: 1, body: 2, full: 3, view: 4 };

export const CAMERA_FRAMING_OPTIONS = ["Wide", "Medium-Wide", "Medium", "Close-up", "Over-the-Shoulder", "Full Body"] as const;
export const CAMERA_MOVEMENT_OPTIONS = ["Static", "Follow", "Push In", "Pull Out", "Pan"] as const;

const FRAMING_KEYS: Record<string, MessageKey> = {
  Wide: "framing.wide",
  "Medium-Wide": "framing.mediumWide",
  Medium: "framing.medium",
  "Close-up": "framing.closeUp",
  "Over-the-Shoulder": "framing.overShoulder",
  "Full Body": "framing.fullBody",
};
const MOVEMENT_KEYS: Record<string, MessageKey> = {
  Static: "movement.static",
  Follow: "movement.follow",
  "Push In": "movement.pushIn",
  "Pull Out": "movement.pullOut",
  Pan: "movement.pan",
};

/**
 * A framing or movement in the interface language. The values themselves stay
 * English: they are written to shot.json and composed into prompts.
 */
export function framingLabel(value: string): string {
  return FRAMING_KEYS[value] ? t(FRAMING_KEYS[value]) : value;
}

export function movementLabel(value: string): string {
  return MOVEMENT_KEYS[value] ? t(MOVEMENT_KEYS[value]) : value;
}
