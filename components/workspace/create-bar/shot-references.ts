/**
 * Shot reference requests and the shape the create bar shows them in.
 * No React state: callers own optimistic updates and error display.
 */
import { checkedFetch } from "../../ui/request";
import type { AttachedReference } from "./model";
import type { ShotReferenceGap, ShotReferenceTile } from "./ReferenceStrip";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { t } from "@/src/i18n";

/** The composed prompt and the labelled pictures the open shot resolves to. */
export async function fetchShotPrompt(projectId: string, shotId: string): Promise<{ promptText: string; tiles: ShotReferenceTile[] }> {
  const res = await checkedFetch(`/api/projects/${projectId}/shots/${shotId}/prompt`);
  const data = await res.json();
  const labels: any[] = data?.ref_labels || [];
  const tiles = labels
    .filter((l) => l.file_path)
    .map((l) => {
      const kind = (l.ref_kind || "image") as "image" | "video" | "audio";
      const mediaUrl = mediaRequestUrl(String(l.file_path));
      const thumbUrl = kind === "video" ? mediaThumbRequestUrl(String(l.file_path)) : stillPreviewUrl(String(l.file_path));
      return {
        refId: l.ref_id || l.file_path,
        assetId: l.asset_id ?? null,
        name: l.asset_name || t("references.reference"),
        role: l.role || "",
        label: l.label,
        kind,
        filePath: l.file_path,
        url: mediaUrl,
        thumbUrl,
      };
    });
  return { promptText: data.prompt_text, tiles };
}

/**
 * An attachment that contributes no picture. Only assets actually attached to
 * the shot can be gaps, so media and asset generations never show one.
 */
export function shotReferenceGaps(shot: any): ShotReferenceGap[] {
  return (shot?.attached_assets || [])
    .filter((a: any) => !a.image_count)
    .map((a: any) => ({ assetId: a.asset_id, name: a.asset_name, kind: a.asset_kind }));
}

/** Detach an asset (optionally one image of it) and/or a direct reference from a shot. */
export async function detachFromShot(opts: {
  projectId: string;
  shotId: string;
  assetId: string | null;
  targetId: string | null;
  targetPath: string | null;
}): Promise<void> {
  if (opts.assetId) {
    const url = `/api/projects/${opts.projectId}/shots/${opts.shotId}/assets?assetId=${opts.assetId}${
      opts.targetId ? `&assetImageId=${encodeURIComponent(opts.targetId)}` : ""
    }`;
    await checkedFetch(url, { method: "DELETE" });
  }

  if (opts.targetPath || opts.targetId) {
    const params = new URLSearchParams();
    if (opts.targetPath) params.set("filePath", opts.targetPath);
    if (opts.targetId && opts.targetId !== opts.targetPath) params.set("refId", opts.targetId);
    const url = `/api/projects/${opts.projectId}/shots/${opts.shotId}/references?${params.toString()}`;
    await checkedFetch(url, { method: "DELETE" });
  }
}

/** Attach a reference to a shot: as an asset image when it has an asset, else as a direct file. */
export async function attachToShot(projectId: string, shotId: string, ref: AttachedReference): Promise<void> {
  if (ref.assetId) {
    await checkedFetch(`/api/projects/${projectId}/shots/${shotId}/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        asset_id: ref.assetId,
        asset_image_id: ref.id || undefined,
        role: ref.role || undefined,
      }),
    });
  } else {
    await checkedFetch(`/api/projects/${projectId}/shots/${shotId}/references`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_path: ref.filePath,
        ref_kind: ref.kind || "image",
        ref_id: ref.id || undefined,
        label: ref.name || undefined,
      }),
    });
  }
}

/** Attach an uploaded file to a shot as a direct reference, labelled with its original name. */
export async function attachUploadToShot(projectId: string, shotId: string, ref: AttachedReference): Promise<void> {
  await checkedFetch(`/api/projects/${projectId}/shots/${shotId}/references`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      file_path: ref.filePath,
      ref_kind: ref.kind || "image",
      label: ref.name,
    }),
  });
}

/** Upload a local file as a project reference. Returns null when the server did not accept it. */
export async function uploadReferenceFile(projectId: string, file: File): Promise<AttachedReference | null> {
  const formData = new FormData();
  formData.append("file", file);
  const res = await checkedFetch(`/api/projects/${projectId}/assets/reference-upload`, {
    method: "POST",
    body: formData,
  });
  const data = await res.json();
  if (!data.success) return null;
  return {
    id: data.filename,
    name: data.originalName,
    url: data.url,
    filePath: data.filePath,
    kind: data.kind || "image",
    thumbUrl: data.thumbUrl || null,
  };
}
