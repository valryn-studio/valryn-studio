import type { MediaCardProps } from "../ui/MediaCard";
import { formatImageLabel } from "@/src/media/roles";
import { mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { t } from "@/src/i18n";

type ReferenceThumb = NonNullable<MediaCardProps["referenceThumbs"]>[number];

/** The reference stack a shot card shows: attached assets' stills, then direct references. */
export function shotReferenceThumbs(shot: any): ReferenceThumb[] {
  const assetThumbs: ReferenceThumb[] = (shot.attached_assets || []).flatMap((r: any): ReferenceThumb[] => {
    if (r.all_images && r.all_images.length > 0) {
      return r.all_images
        .filter((img: any) => !!img.file_path)
        .map((img: any) => ({
          url: stillPreviewUrl(img.file_path),
          label: r.asset_name ? formatImageLabel(r.asset_name, img.role) : img.label || t("references.image"),
          isMissing: false,
          kind: "image" as const,
        }));
    }
    if (r.image_path) {
      return [{ url: stillPreviewUrl(r.image_path), label: r.asset_name, isMissing: false, kind: "image" }];
    }
    return [
      {
        url: null,
        label: t("references.noImage", { name: r.asset_name || t("references.attachedAsset") }),
        isMissing: true,
        kind: "image",
      },
    ];
  });

  const directThumbs: ReferenceThumb[] = (shot.attached_references || []).map((r: any): ReferenceThumb => {
    if (r.ref_kind === "video") {
      return { url: mediaThumbRequestUrl(r.file_path), label: r.label || t("references.video"), isMissing: false, kind: "video" };
    }
    if (r.ref_kind === "audio") {
      return { url: null, label: r.label || t("references.audio"), isMissing: false, kind: "audio" };
    }
    return { url: stillPreviewUrl(r.file_path), label: r.label || t("references.image"), isMissing: false, kind: "image" };
  });

  return [...assetThumbs, ...directThumbs];
}
