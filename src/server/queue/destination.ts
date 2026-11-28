/**
 * Where a generated still is filed.
 *
 * There are two libraries — Assets and Media — and every image belongs to one
 * of them, named before the job runs. An `asset_id` binds the still to an
 * asset; `sketch: true` binds it to the unsorted Media library, which is a
 * destination someone chose, not a place work lands when the app lost track.
 *
 * Jobs Valryn queues name their folder outright (`params.folder`); this is
 * the check for one that does not. A job carrying no destination is a bug, so
 * the API route (before any GPU second is spent) and the worker (for a job
 * queued another way) both refuse it.
 */
export interface ImageDestination {
  asset_id: string | null;
  /** True when the still belongs to the unsorted Media library. */
  media_library: boolean;
  /** The framing, normalised to the closed set of image roles. */
  role: ImageRole;
}

/**
 * The framings a still can have. A role arrives from the request body, so
 * anything unrecognised is a plain view rather than an error found after the
 * GPU was paid for.
 */
export const IMAGE_ROLES = ["face", "body", "full", "view"] as const;
export type ImageRole = (typeof IMAGE_ROLES)[number];

export function coerceImageRole(role: unknown): ImageRole {
  return (IMAGE_ROLES as readonly string[]).includes(role as string) ? (role as ImageRole) : "view";
}

export const IMAGE_DESTINATION_ERROR =
  "Image generation requires an asset_id, or sketch: true to file into the Media library.";

export function resolveImageDestination(params: {
  asset_id?: string | null;
  sketch?: boolean;
  role?: unknown;
}): ImageDestination | null {
  const role = coerceImageRole(params.role);
  if (params.asset_id) return { asset_id: params.asset_id, media_library: false, role };
  if (params.sketch) return { asset_id: null, media_library: true, role };
  return null;
}
