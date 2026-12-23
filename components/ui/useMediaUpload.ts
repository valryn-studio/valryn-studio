"use client";

import React, { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useT } from "@/src/i18n";
import { useFileDrop } from "./FileDrop";
import { uploadMediaFiles, type UploadMediaResult } from "./media-upload";

/** Upload into a library, by its file input or by dropping files on it. */
export function useMediaUpload({
  projectId,
  focusAssetId,
  focusShotId,
  onUploaded,
  onRefresh,
  setError,
}: {
  projectId: string;
  /** The folder on screen, which the files land in. */
  focusAssetId?: string | null;
  focusShotId?: string | null;
  /** Reload the lists the new files belong in. */
  onUploaded: (counts: UploadMediaResult["counts"]) => Promise<unknown>;
  onRefresh: () => void;
  setError: (error: string | null) => void;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [uploading, setUploading] = useState(false);

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const { uploaded, failed, counts } = await uploadMediaFiles(files, { projectId, focusAssetId, focusShotId });
      if (failed.length > 0) {
        console.error("Some file uploads failed:", failed);
        setError(failed.length === 1 ? failed[0].error : failed.map(({ file, error }) => `${file.name}: ${error}`).join("; "));
      }
      if (uploaded.length > 0) {
        onRefresh();
        queryClient.invalidateQueries({ queryKey: ["project-media"] });
        await onUploaded(counts);
      }
    } catch (err: any) {
      console.error("Failed to upload files:", err);
      setError(err?.message || t("library.uploadFailed"));
    } finally {
      setUploading(false);
    }
  };

  const handleUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    await uploadFiles(Array.from(input.files ?? []));
    // The same file can be chosen again.
    input.value = "";
  };

  return { uploading, handleUpload, ...useFileDrop(uploadFiles) };
}
