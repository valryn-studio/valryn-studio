import { t } from "@/src/i18n";
/**
 * What a shot is called in the spine, on a take, and in the create bar.
 *
 * `Act 2 - Shot 3`, from the numbers the accessor computed — and those are
 * RANKS among siblings, not `order_index`. Two things were wrong before:
 *
 * The act number was parsed out of the scene's NAME with
 * `/^(?:Act|Scene)\s*(\d+)/i`, in three separate copies, so a scene the user
 * called "Scene 3" displayed as "Act 3" wherever it actually sat, and one called
 * "Act of Violence" fell through to its index.
 *
 * And the fallback, `order_index + 1`, assumed a sort key was a human number.
 * Import writes `order_index` 1-based while the add path writes it 0-based, so
 * the last of seven acts announced itself as **Act 8** on every take, while the
 * scene list — which numbered by position — called the same scene 07.
 *
 * The accessor ranks with ROW_NUMBER over the same ordering the lists use, and
 * this formats what it returns. Nothing here recomputes a number.
 */
export interface ShotPosition {
  /** 1-based rank of the scene within its project. */
  scene_number?: number | null;
  /** 1-based rank of the shot within its scene. */
  shot_number?: number | null;
}

/** `Scene 2 - Shot 3`, or `Shot 3` when the scene is unknown. */
export function formatShotIdentifier(position: ShotPosition): string {
  const { scene_number: scene, shot_number: shot } = position;
  if (shot === null || shot === undefined) return t("media.unassigned");
  return scene === null || scene === undefined ? t("media.shotNumber", { shot }) : t("media.sceneShotNumber", { scene, shot });
}

/** The same label for a take, which reads the original filename or `Unassigned` until it belongs to a shot. */
export function formatTakeIdentifier(
  take: ShotPosition & { shot_id?: string | null; original_filename?: string | null }
): string {
  if (!take.shot_id) return take.original_filename || t("media.unassigned");
  return formatShotIdentifier(take);
}
