import { t } from "@/src/i18n";
export type DetectedMediaType = "image" | "video" | "audio";

export function detectMediaType(file: File): DetectedMediaType | null {
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();

  // SVG is scriptable and never accepted as project media
  if (mime === "image/svg+xml" || /\.svg$/i.test(name)) {
    return null;
  }
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif|tiff?)$/i.test(name)) {
    return "image";
  }
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|mkv|avi|m4v|flv|wmv)$/i.test(name)) {
    return "video";
  }
  if (mime.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|flac|wma|opus|aiff?)$/i.test(name)) {
    return "audio";
  }
  return null;
}

export function normalizeFileMime(file: File, kind: DetectedMediaType): File {
  if (file.type && file.type.toLowerCase().startsWith(`${kind}/`)) {
    return file;
  }

  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const mimeMap: Record<string, string> = {
    // Images
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    avif: "image/avif",
    tif: "image/tiff",
    tiff: "image/tiff",
    // Videos
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    // Audio
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    flac: "audio/flac",
    aif: "audio/aiff",
    aiff: "audio/aiff",
  };

  const fallback =
    kind === "video" ? "video/mp4" : kind === "audio" ? "audio/mpeg" : "image/png";
  const resolvedMime = mimeMap[ext] || fallback;

  return new File([file], file.name, {
    type: resolvedMime,
    lastModified: file.lastModified,
  });
}

export interface UploadMediaOptions {
  projectId: string;
  focusAssetId?: string | null;
  focusShotId?: string | null;
}

export interface UploadMediaResult {
  uploaded: Array<{ file: File; kind: DetectedMediaType; data: any }>;
  failed: Array<{ file: File; error: string }>;
  counts: { image: number; video: number; audio: number };
}

/**
 * Upload multiple files to their respective endpoints by auto-detecting the media type.
 * - Images land in the asset folder (if focused) or project images library.
 * - Videos land in the shot folder (if focused) or project videos library.
 * - Audio lands in the shot folder (if focused) or project audio library.
 */
export async function uploadMediaFiles(
  files: File[],
  options: UploadMediaOptions
): Promise<UploadMediaResult> {
  const result: UploadMediaResult = {
    uploaded: [],
    failed: [],
    counts: { image: 0, video: 0, audio: 0 },
  };

  for (const rawFile of files) {
    const kind = detectMediaType(rawFile);
    if (!kind) {
      result.failed.push({
        file: rawFile,
        error: t("upload.unrecognized", { name: rawFile.name }),
      });
      continue;
    }

    const file = normalizeFileMime(rawFile, kind);
    const formData = new FormData();
    formData.append("file", file);

    let endpoint = "";
    if (kind === "image") {
      if (options.focusAssetId) {
        endpoint = `/api/projects/${options.projectId}/assets/${options.focusAssetId}/images`;
        formData.append("role", "view");
      } else {
        endpoint = `/api/projects/${options.projectId}/assets/reference-upload`;
      }
    } else if (kind === "video") {
      endpoint = `/api/projects/${options.projectId}/videos`;
      if (options.focusShotId) {
        formData.append("shotId", options.focusShotId);
      }
    } else {
      endpoint = `/api/projects/${options.projectId}/audio`;
      if (options.focusShotId) {
        formData.append("shotId", options.focusShotId);
      }
    }

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        result.failed.push({
          file: rawFile,
          error: data.error || t("upload.failed", { name: rawFile.name, status: res.status }),
        });
      } else {
        result.uploaded.push({ file: rawFile, kind, data });
        result.counts[kind]++;
      }
    } catch (err: any) {
      result.failed.push({
        file: rawFile,
        error: err?.message || t("upload.networkError", { name: rawFile.name }),
      });
    }
  }

  return result;
}
