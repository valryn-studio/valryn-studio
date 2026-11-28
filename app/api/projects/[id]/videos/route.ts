import { parseMultipart, type UploadedForm } from "@/src/server/media/multipart";
import { withRequestPolicy, withUploadRequestPolicy } from "@/src/server/request-policy";
import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { probeVideoAsync } from "@/src/server/media/probe";
import { assignShotTake, countProjectVideos, getShot, listProjectVideos, listProjectVideosAt } from "@/src/server/db/accessors/shots";
import { boundedOffset, boundedPageSize } from "@/src/server/db/accessors/cursor";
import { setAssetFavoriteMedia } from "@/src/server/db/accessors/assets";
import { getProject } from "@/src/server/db/accessors/projects";
import { withIngestedUpload } from "@/src/server/media/ingest";
import { stepNameFor } from "@/src/server/media/step-names";
import { projectModel } from "@/src/server/project-fs/model";
import { editProject } from "@/src/server/project-fs/edit";
import { fileStagedMedia } from "@/src/server/project-fs/file-media";

const FILTERS = new Set(["all", "assigned", "unassigned"]);
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;

async function handleGET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await params;
    const { searchParams } = new URL(request.url);
    const requested = searchParams.get("filter") || "all";
    const filter = (FILTERS.has(requested) ? requested : "all") as "all" | "assigned" | "unassigned";
    const shotId = searchParams.get("shotId");
    const requestedLimit = searchParams.get("limit");

    const db = getDb();
    if (requestedLimit && !shotId) {
      // A numbered page: the library's pager asks for any page directly.
      const search = searchParams.get("q") || undefined;
      const page = listProjectVideosAt(projectId, filter, boundedPageSize(requestedLimit), boundedOffset(searchParams.get("offset")), db, search);
      return NextResponse.json({ videos: page.videos, total: page.total, counts: countProjectVideos(projectId, db, search) });
    }
    const videos = listProjectVideos(projectId, filter, db, { shotId });

    return NextResponse.json({ videos });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

/**
 * Upload a video file into the project's video library.
 */
async function handlePOST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let upload: UploadedForm | undefined;
  try {
    const { id: projectId } = await params;
    const db = getDb();
    if (!getProject(projectId, db)) {
      return NextResponse.json({ error: "Project not found." }, { status: 404 });
    }

    const formData = upload = await parseMultipart(request, MAX_VIDEO_BYTES);
    const file = formData.get("file") as File | null;
    const shotId = (formData.get("shotId") as string) || null;

    if (!file) {
      return NextResponse.json({ error: "File is required" }, { status: 400 });
    }
    if (!file.type.startsWith("video/") || file.size > MAX_VIDEO_BYTES) {
      return NextResponse.json({ error: "Upload must be a video no larger than 1 GB" }, { status: 413 });
    }
    if (shotId && getShot(shotId, db, projectId)?.project_id !== projectId) {
      return NextResponse.json({ error: "Shot not found in this project." }, { status: 404 });
    }

    /*
      The clip joins the shot's takes/ and nothing is pinned: an upload names a
      destination, not a choice, and being the newest take is what makes it the
      one the scene shows until the next render.
    */
    const result = await withIngestedUpload(
      file,
      { projectId, fallbackExtension: ".mp4", maxBytes: MAX_VIDEO_BYTES, allowedMimePrefixes: ["video/"] },
      async ({ localPath }) => {
        const probe = await probeVideoAsync(localPath);
        const generation = fileStagedMedia(projectId, localPath, "video", { shotId }, {
          name: stepNameFor("upload", file.name), original_name: file.name, prompt_mode: "upload",
          duration_s: probe.duration_s, fps: probe.fps, width: probe.width, height: probe.height,
          has_audio: probe.has_audio,
          // Unmeasured stays unmeasured rather than becoming a confident "opaque".
          has_alpha: probe.has_alpha ?? null,
        }, db);
        return { generation, media_id: generation.id };
      }
    );
    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (error: any) {
    console.error("Video upload error:", error);
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  } finally { await upload?.dispose(); }
}

/**
 * Manage videos: add to a shot or asset, favorite, or rename.
 *
 * Adding is a pull from the destination (`shotId` or `assetId`): only an
 * unassigned video can be added, and it moves into that folder. All ids are
 * checked against the project in the URL before anything changes.
 */
async function handlePATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await params;
    const body = await request.json();
    /*
      Favorites and pins are ops (set_favorite, pin_take). Here `favorite`
      only says whether a video filed into an asset becomes its favorite.
    */
    const { mediaId, shotId, assetId, favorite, is_favorite, name } = body;
    const favoriteVal = typeof is_favorite === "boolean" ? is_favorite : (typeof favorite === "boolean" ? favorite : undefined);
    const db = getDb();
    const model = projectModel(projectId, db);
    if (!model) return NextResponse.json({ error: "Project not found." }, { status: 404 });
    const generation = mediaId ? model.generations.find((item) => item.id === mediaId && item.media_kind === "video") : undefined;

    if (mediaId && assetId) {
      const asset = model.assets.find((item) => item.id === assetId && item.kind !== "storyboard");
      if (!asset) return NextResponse.json({ error: "Asset not found in this project." }, { status: 404 });
      const any = model.generations.find((item) => item.id === mediaId);
      if (!any) return NextResponse.json({ error: "Video not found in this project." }, { status: 404 });
      if (any.media_kind !== "video") return NextResponse.json({ error: "Only video can be added to an asset." }, { status: 400 });
      if (any.shot_id || any.scene_id || (any.asset_id && any.asset_id !== assetId)) {
        return NextResponse.json({ error: "Only an unassigned video can be added to an asset." }, { status: 409 });
      }
      const empty = !model.images.some((item) => item.asset_id === assetId)
        && !model.generations.some((item) => item.asset_id === assetId && item.media_kind === "video");
      if (!any.asset_id) editProject(projectId, db).moveMedia(mediaId, `${asset.folder}/videos`, "turnaround");
      if (favoriteVal || empty) setAssetFavoriteMedia(assetId, mediaId, "video", true, db, projectId);
      return NextResponse.json({ success: true, asset_id: assetId });
    }

    if (mediaId && name !== undefined) {
      if (typeof name !== "string" || !name.trim()) {
        return NextResponse.json({ error: "A video name cannot be empty." }, { status: 400 });
      }
      if (name.trim().length > 120) {
        return NextResponse.json({ error: "A video name cannot exceed 120 characters." }, { status: 400 });
      }
      if (!generation) return NextResponse.json({ error: "Video not found in this project." }, { status: 404 });
      editProject(projectId, db).updateSidecar(mediaId, { name: name.trim() });
      return NextResponse.json({ success: true, name: name.trim() });
    }

    if (!mediaId || !shotId) {
      return NextResponse.json({ error: "mediaId and shotId are required" }, { status: 400 });
    }

    const take = model.generations.find((item) => item.id === mediaId);
    if (!take) {
      return NextResponse.json({ error: "No such take in this project." }, { status: 404 });
    }

    if (take.media_kind !== "video") {
      return NextResponse.json({ error: "Only a video take can be assigned to a shot." }, { status: 400 });
    }

    if (take.asset_id) {
      return NextResponse.json(
        { error: "Take belongs to an asset. Only unassigned videos can be added to a shot." },
        { status: 409 }
      );
    }

    if ((take.shot_id && take.shot_id !== shotId) || take.scene_id) {
      return NextResponse.json(
        {
          error:
            "That take already belongs to another shot. Assign an unassigned take from the destination shot.",
        },
        { status: 409 }
      );
    }

    if (!model.shots.some((item) => item.id === shotId)) {
      return NextResponse.json({ error: "No such shot in this project." }, { status: 404 });
    }

    assignShotTake(shotId, mediaId, db, projectId);
    return NextResponse.json({ success: true, media_id: mediaId });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export const GET = withRequestPolicy(handleGET);
export const POST = withUploadRequestPolicy(handlePOST);
export const PATCH = withRequestPolicy(handlePATCH);
