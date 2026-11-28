import { listProjectAudioAt, countProjectAudio } from "@/src/server/db/accessors/shots";
import { boundedOffset, boundedPageSize } from "@/src/server/db/accessors/cursor";
import { parseMultipart, type UploadedForm } from "@/src/server/media/multipart";
import { withRequestPolicy, withUploadRequestPolicy } from "@/src/server/request-policy";
import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { probeAudioAsync } from "@/src/server/media/probe";
import { getShot, listProjectAudio, unassignGenerations } from "@/src/server/db/accessors/shots";
import { getProject } from "@/src/server/db/accessors/projects";
import { withIngestedUpload } from "@/src/server/media/ingest";
import { stepNameFor } from "@/src/server/media/step-names";
import { projectModel } from "@/src/server/project-fs/model";
import { editProject } from "@/src/server/project-fs/edit";
import { fileStagedMedia } from "@/src/server/project-fs/file-media";

const FILTERS = new Set(["all", "assigned", "unassigned"]);
const MAX_AUDIO_BYTES = 500 * 1024 * 1024; // 500 MB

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
    const audioKindValue = searchParams.get('audioKind');
    const audioKind = ['speech', 'voice', 'music', 'sfx', 'other'].includes(audioKindValue ?? '') ? audioKindValue as 'speech' | 'voice' | 'music' | 'sfx' | 'other' : undefined;

    const db = getDb();
    if (searchParams.has("limit") && !shotId) {
      // A numbered page: the library's pager asks for any page directly.
      const search = searchParams.get("q") || undefined;
      const page = listProjectAudioAt(projectId, filter, boundedPageSize(searchParams.get("limit")), boundedOffset(searchParams.get("offset")), db, search, audioKind);
      return NextResponse.json({ audio: page.audio, total: page.total, counts: countProjectAudio(projectId, db, search, audioKind) });
    }
    const audio = listProjectAudio(projectId, filter, db, { shotId, audioKind });


    return NextResponse.json({ audio });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

/**
 * Upload an audio file into the project's audio library, or a shot's audio/.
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

    const formData = upload = await parseMultipart(request, MAX_AUDIO_BYTES);
    const file = formData.get("file") as File | null;
    const shotId = (formData.get("shotId") as string) || null;

    if (!file) {
      return NextResponse.json({ error: "File is required" }, { status: 400 });
    }
    if (!file.type.startsWith("audio/") && !/\.(mp3|wav|m4a|aac|ogg|flac|wma)$/i.test(file.name)) {
      return NextResponse.json({ error: "Upload must be an audio file" }, { status: 400 });
    }
    if (file.size > MAX_AUDIO_BYTES) {
      return NextResponse.json({ error: "Upload must be an audio file no larger than 500 MB" }, { status: 413 });
    }
    if (shotId && getShot(shotId, db, projectId)?.project_id !== projectId) {
      return NextResponse.json({ error: "Shot not found in this project." }, { status: 404 });
    }

    const result = await withIngestedUpload(
      file,
      { projectId, fallbackExtension: ".m4a", maxBytes: MAX_AUDIO_BYTES, allowedMimePrefixes: ["audio/"] },
      async ({ localPath }) => {
        const probe = await probeAudioAsync(localPath);
        const generation = fileStagedMedia(projectId, localPath, "audio", { shotId }, {
          name: stepNameFor("upload", file.name), original_name: file.name, prompt_mode: "upload",
          duration_s: probe.duration_s,
        }, db);
        return { generation, media_id: generation.id };
      }
    );

    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  } finally { await upload?.dispose(); }
}

/**
 * Update audio: unassign, or rename.
 */
async function handlePATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await params;
    const body = await request.json();
    const { mediaId, mediaIds, name } = body;
    const db = getDb();

    if (body.action === "unassign") {
      const ids: string[] = Array.isArray(mediaIds)
        ? mediaIds.filter((id: unknown): id is string => typeof id === "string")
        : (typeof mediaId === "string" ? [mediaId] : []);
      if (ids.length === 0) {
        return NextResponse.json({ error: "mediaId or mediaIds required for unassign." }, { status: 400 });
      }
      const count = unassignGenerations(ids, projectId, db);
      return NextResponse.json({ success: true, unassigned: count });
    }

    if (!mediaId) {
      return NextResponse.json({ error: "mediaId is required" }, { status: 400 });
    }

    // Favorites are set_favorite and filing into the cut is assign_cut_audio; this renames.
    const fields: Record<string, unknown> = {};

    if (name !== undefined) {
      if (typeof name !== "string" || !name.trim()) {
        return NextResponse.json({ error: "An audio name cannot be empty." }, { status: 400 });
      }
      if (name.trim().length > 120) {
        return NextResponse.json({ error: "An audio name cannot exceed 120 characters." }, { status: 400 });
      }
      fields.name = name.trim();
    }

    if (Object.keys(fields).length === 0) {
      return NextResponse.json({ error: "No valid update field provided" }, { status: 400 });
    }

    if (!projectModel(projectId, db)?.generations.some((item) => item.id === mediaId && item.media_kind === "audio")) {
      return NextResponse.json({ error: "Audio file not found in this project." }, { status: 404 });
    }
    editProject(projectId, db).updateSidecar(mediaId, fields);

    return NextResponse.json({
      success: true,
      ...(name !== undefined ? { name: name.trim() } : {}),
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export const GET = withRequestPolicy(handleGET);
export const POST = withUploadRequestPolicy(handlePOST);
export const PATCH = withRequestPolicy(handlePATCH);
