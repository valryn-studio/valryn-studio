import { listProjectAudioAt, countProjectAudio } from "@/src/server/project/media-library";
import { boundedOffset, boundedPageSize } from "@/src/server/project/paging";
import { parseMultipart, type UploadedForm } from "@/src/server/media/multipart";
import { withRequestPolicy, withUploadRequestPolicy } from "@/src/server/request-policy";
import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { probeAudioAsync } from "@/src/server/media/probe";
import { getShot } from "@/src/server/project/shots";
import { listProjectAudio } from "@/src/server/project/media-library";
import { getProject } from "@/src/server/db/accessors/projects";
import { withIngestedUpload } from "@/src/server/media/ingest";
import { stepNameFor } from "@/src/server/media/step-names";
import { fileStagedMedia } from "@/src/server/project-fs/file-media";
import { routeError } from "@/src/server/route-error";

const FILTERS = new Set(["all", "assigned", "unassigned"]);
const MAX_AUDIO_BYTES = 500 * 1024 * 1024; // 500 MB

async function handleGET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const { searchParams } = new URL(request.url);
    const requested = searchParams.get("filter") || "all";
    const filter = (FILTERS.has(requested) ? requested : "all") as "all" | "assigned" | "unassigned";
    const shotId = searchParams.get("shotId");
    const audioKindValue = searchParams.get("audioKind");
    const audioKind = ["speech", "voice", "music", "sfx", "other"].includes(audioKindValue ?? "")
      ? (audioKindValue as "speech" | "voice" | "music" | "sfx" | "other")
      : undefined;

    const db = getDb();
    if (searchParams.has("limit") && !shotId) {
      // A numbered page: the library's pager asks for any page directly.
      const search = searchParams.get("q") || undefined;
      const page = listProjectAudioAt(
        projectId,
        filter,
        boundedPageSize(searchParams.get("limit")),
        boundedOffset(searchParams.get("offset")),
        db,
        search,
        audioKind,
      );
      return NextResponse.json({ audio: page.audio, total: page.total, counts: countProjectAudio(projectId, db, search, audioKind) });
    }
    const audio = listProjectAudio(projectId, filter, db, { shotId, audioKind });

    return NextResponse.json({ audio });
  } catch (error) {
    return routeError(error);
  }
}

/**
 * Upload an audio file into the project's audio library, or a shot's audio/.
 */
async function handlePOST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  let upload: UploadedForm | undefined;
  try {
    const { id: projectId } = await params;
    const db = getDb();
    if (!getProject(projectId, db)) {
      return NextResponse.json({ error: "Project not found." }, { status: 404 });
    }

    const formData = (upload = await parseMultipart(request, MAX_AUDIO_BYTES));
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
        const generation = fileStagedMedia(
          projectId,
          localPath,
          "audio",
          { shotId },
          {
            name: stepNameFor("upload", file.name),
            original_name: file.name,
            prompt_mode: "upload",
            duration_s: probe.duration_s,
          },
          db,
        );
        return { generation, media_id: generation.id };
      },
    );

    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (error) {
    return routeError(error);
  } finally {
    await upload?.dispose();
  }
}

export const GET = withRequestPolicy(handleGET);
export const POST = withUploadRequestPolicy(handlePOST);
