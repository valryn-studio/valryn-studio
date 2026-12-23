import type { AttachedReference, GeneratorMode } from "../workspace/create-bar/model";
import { mediaRequestUrl } from "@/src/media/media-url";
import { t } from "@/src/i18n";

/** The fields Reuse Prompt reads off any image card. */
export interface ReusableImage {
  id: string;
  name: string;
  file_path: string;
  prompt?: string | null;
  reference_images?: string[];
  asset_id?: string | null;
  asset_kind?: string | null;
  origin_asset_id?: string | null;
  role?: string | null;
}

export interface ImageReuseOptions {
  mode: GeneratorMode;
  prompt: string;
  targetAssetId?: string;
  attachedRefs: AttachedReference[];
}

/**
 * What Reuse Prompt hands the generator, for every surface that shows
 * an image card: its prompt, its references, and its folder as the target.
 */
export function imageReuseOptions(img: ReusableImage, allAssets: Array<{ id: string; kind: string }>): ImageReuseOptions {
  const targetAssetId = img.asset_id || img.origin_asset_id;
  const targetAsset = targetAssetId ? allAssets.find((a) => a.id === targetAssetId) : null;
  const kind = targetAsset?.kind || img.asset_kind;

  const mode: GeneratorMode =
    kind === "location"
      ? "location"
      : kind === "object"
        ? "object"
        : kind === "character"
          ? ((img.role === "face" || img.role === "body" || img.role === "full" ? img.role : "face") as GeneratorMode)
          : "media";

  const attachedRefs: AttachedReference[] = (img.reference_images || []).map((filePath, i) => ({
    id: `${img.id}-ref-${i}`,
    synthetic: true,
    name: t("media.referenceNumber", { number: i + 1 }),
    url: mediaRequestUrl(filePath),
    filePath,
  }));

  return {
    mode,
    prompt: img.prompt || "",
    targetAssetId: targetAsset?.id || img.asset_id || undefined,
    attachedRefs,
  };
}
