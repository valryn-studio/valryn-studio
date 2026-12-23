import { parseMultipart, type UploadedForm } from "@/src/server/media/multipart";
import { withRequestPolicy, withUploadRequestPolicy } from "@/src/server/request-policy";
import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { probeVideoAsync } from "@/src/server/media/probe";
import { assignShotTake } from "@/src/server/project/shots";
import { withIngestedUpload } from "@/src/server/media/ingest";
import { stepNameFor } from "@/src/server/media/step-names";
import { projectModel } from "@/src/server/project-fs/model";
import { fileStagedMedia } from "@/src/server/project-fs/file-media";
import { routeError } from "@/src/server/route-error";

const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;

async function handleGET(_request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id, shotId } = await params;
    const model = projectModel(id);
    if (!model?.shots.some((shot) => shot.id === shotId)) {
      return NextResponse.json({ error: "Shot not found in this project" }, { status: 404 });
    }
    const takes = model.generations
      .filter((item) => item.shot_id === shotId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map(({ path: _path, sidecar: _sidecar, ...take }) => take);
    return NextResponse.json({ takes });
  } catch (error) {
    return routeError(error);
  }
}

async function handlePOST(request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  let upload: UploadedForm | undefined;
  try {
    const { id: projectId, shotId } = await params;
    const db = getDb();
    const model = projectModel(projectId, db);
    if (!model?.shots.some((shot) => shot.id === shotId)) {
      return NextResponse.json({ error: "Shot not found in this project" }, { status: 404 });
    }

    const contentType = request.headers.get("content-type") || "";

    // A video file uploaded straight into the shot's takes/.
    if (contentType.includes("multipart/form-data")) {
      const formData = (upload = await parseMultipart(request, MAX_VIDEO_BYTES));
      const file = formData.get("file") as File | null;

      if (!file) {
        return NextResponse.json({ error: "File is required" }, { status: 400 });
      }
      if (!file.type.startsWith("video/") || file.size > MAX_VIDEO_BYTES) {
        return NextResponse.json({ error: "Upload must be a video no larger than 1 GB" }, { status: 413 });
      }

      /*
        The take joins the folder; nothing is pinned. An upload names a
        destination, which is not the same act as choosing it, and being the
        newest take is what makes it the clip the scene shows.
      */
      const result = await withIngestedUpload(
        file,
        { projectId, fallbackExtension: ".mp4", maxBytes: MAX_VIDEO_BYTES, allowedMimePrefixes: ["video/"] },
        async ({ localPath }) => {
          const probe = await probeVideoAsync(localPath);
          const generation = fileStagedMedia(
            projectId,
            localPath,
            "video",
            { shotId },
            {
              name: stepNameFor("upload", file.name),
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
          return { generation, media_id: generation.id };
        },
      );
      return NextResponse.json({ success: true, ...result }, { status: 201 });
    }

    // An existing unassigned video added to the shot.
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return NextResponse.json({ error: "Send a multipart upload or a JSON body" }, { status: 415 });
    }
    const body = await request.json();

    if (!body.media_id) {
      return NextResponse.json({ error: "media_id is required" }, { status: 400 });
    }

    const generation = model.generations.find((item) => item.id === body.media_id);
    if (!generation) return NextResponse.json({ error: "Take not found in this project" }, { status: 404 });
    if (generation.media_kind !== "video") return NextResponse.json({ error: "Only videos can be selected as takes" }, { status: 400 });
    if (generation.asset_id)
      return NextResponse.json({ error: "Take belongs to an asset. Only unassigned videos can be added to a shot." }, { status: 409 });
    if ((generation.shot_id && generation.shot_id !== shotId) || generation.scene_id)
      return NextResponse.json({ error: "Take is assigned to another shot" }, { status: 409 });
    assignShotTake(shotId, body.media_id, db, projectId);
    return NextResponse.json({ success: true, media_id: body.media_id });
  } catch (error) {
    return routeError(error);
  } finally {
    await upload?.dispose();
  }
}

export const GET = withRequestPolicy(handleGET);
export const POST = withUploadRequestPolicy(handlePOST);
