import type { UnifiedMediaItem } from "./UnifiedMediaPickerModal";
import { mediaRequestUrl } from "@/src/media/media-url";
import { t } from "@/src/i18n";

interface UploadedRecord {
  id: string;
  file_path: string;
  thumb_path?: string | null;
  name?: string | null;
  duration_s?: number | null;
  width?: number | null;
  height?: number | null;
  created_at: string;
}

interface PickerUploadResponse {
  image?: UploadedRecord | null;
  generation?: UploadedRecord | null;
  originalName?: string;
}

/** Upload routes return persisted rows; never invent an ID or guess a filename. */
export function pickerItemFromUpload(
  data: PickerUploadResponse,
  file: { name: string; type: string },
): UnifiedMediaItem {
  const row = data.image || data.generation;
  if (!row?.id || !row.file_path) {
    throw new Error(t("upload.missingRecord"));
  }
  const kind = data.image ? "image" : file.type.startsWith("video/") ? "video" : "audio";
  return {
    id: row.id,
    kind,
    name: row.name || data.originalName || file.name,
    url: mediaRequestUrl(row.file_path),
    filePath: row.file_path,
    thumbUrl: row.thumb_path ? mediaRequestUrl(row.thumb_path) : kind === "image" ? mediaRequestUrl(row.file_path) : null,
    duration_s: row.duration_s ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    created_at: row.created_at,
    source: "upload",
  };
}
