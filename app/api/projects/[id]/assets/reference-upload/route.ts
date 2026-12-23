import { parseMultipart, type UploadedForm } from "@/src/server/media/multipart";
import { withUploadRequestPolicy } from "@/src/server/request-policy";
import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { probeAudioAsync, probeVideoAsync } from "@/src/server/media/probe";
import { readImageSizeFromFile } from "@/src/server/media/image-size";
import { withIngestedUpload } from "@/src/server/media/ingest";
import { stepNameFor } from "@/src/server/media/step-names";
import { mediaRequestUrl, mediaThumbRequestUrl } from "@/src/media/media-url";
import { getProject } from "@/src/server/db/accessors/projects";
import { fileStagedMedia } from "@/src/server/project-fs/file-media";
import { routeError } from "@/src/server/route-error";

const MAX_MEDIA_BYTES = 1024 * 1024 * 1024;

/** A reference picked from disk: filed into unassigned/ so any shot or asset can use it. */
async function handlePOST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  let upload: UploadedForm | undefined;
  try {
    const { id: projectId } = await params;
    const db = getDb();
    if (!getProject(projectId, db)) {
      return NextResponse.json({ error: "Project not found." }, { status: 404 });
    }
    const formData = (upload = await parseMultipart(request, MAX_MEDIA_BYTES));
    const file = formData.get("file") as File | null;
    if (!file) return NextResponse.json({ error: "File is required" }, { status: 400 });
    if (!/^(image|video|audio)\//.test(file.type) || file.size > MAX_MEDIA_BYTES) {
      return NextResponse.json({ error: "Upload must be image, video, or audio media no larger than 1 GB" }, { status: 413 });
    }

    const result = await withIngestedUpload(
      file,
      {
        projectId,
        prefix: "ref_",
        fallbackExtension: file.type.startsWith("video/") ? ".mp4" : file.type.startsWith("audio/") ? ".wav" : ".png",
        maxBytes: MAX_MEDIA_BYTES,
        allowedMimePrefixes: ["image/", "video/", "audio/"],
      },
      async ({ localPath }) => {
        const kind: "image" | "video" | "audio" = file.type.startsWith("video/")
          ? "video"
          : file.type.startsWith("audio/")
            ? "audio"
            : "image";
        const name = kind === "image" ? file.name : stepNameFor("upload", file.name);
        let filed;
        if (kind === "video") {
          const probe = await probeVideoAsync(localPath);
          filed = fileStagedMedia(
            projectId,
            localPath,
            "video",
            {},
            {
              name,
              original_name: file.name,
              prompt_mode: "upload",
              duration_s: probe.duration_s,
              fps: probe.fps,
              width: probe.width,
              height: probe.height,
              has_audio: probe.has_audio,
              has_alpha: probe.has_alpha ?? null,
            },
            db,
          );
        } else if (kind === "audio") {
          const probe = await probeAudioAsync(localPath);
          filed = fileStagedMedia(
            projectId,
            localPath,
            "audio",
            {},
            {
              name,
              original_name: file.name,
              prompt_mode: "upload",
              duration_s: probe.duration_s,
            },
            db,
          );
        } else {
          const size = await readImageSizeFromFile(localPath);
          filed = fileStagedMedia(
            projectId,
            localPath,
            "image",
            {},
            {
              name,
              original_name: file.name,
              width: size?.width,
              height: size?.height,
            },
            db,
          );
        }
        const url = mediaRequestUrl(filed.file_path);
        return {
          success: true,
          kind,
          filename: filed.file_path.split("/").pop(),
          originalName: file.name,
          filePath: filed.file_path,
          url,
          thumbUrl: kind === "video" ? mediaThumbRequestUrl(filed.file_path) : null,
          thumbPath: null,
          image: kind === "image" ? filed : null,
          generation: kind === "image" ? null : filed,
        };
      },
    );
    return NextResponse.json(result);
  } catch (error) {
    return routeError(error);
  } finally {
    await upload?.dispose();
  }
}

export const POST = withUploadRequestPolicy(handlePOST);
