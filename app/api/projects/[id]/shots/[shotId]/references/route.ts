import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import {
  attachReferenceToShot,
  detachReferenceFromShot,
  listShotReferences,
  getShot,
} from "@/src/server/db/accessors/shots";
import { isStoredProjectMediaPath } from "@/src/server/media/paths";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; shotId: string }> }
) {
  try {
    const { id, shotId } = await params;
    const db = getDb();
    const shot = getShot(shotId, db, id);
    if (!shot || shot.project_id !== id) return NextResponse.json({ error: "Shot not found in this project" }, { status: 404 });
    const references = listShotReferences(shotId, db, id);
    return NextResponse.json({ references });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; shotId: string }> }
) {
  try {
    const { id: projectId, shotId } = await params;
    const body = await request.json();

    if (!body.file_path) {
      return NextResponse.json({ error: "file_path is required" }, { status: 400 });
    }
    if (!isStoredProjectMediaPath(String(body.file_path), projectId)) {
      return NextResponse.json({ error: "Reference media must belong to this project" }, { status: 400 });
    }

    const ext = body.file_path.toLowerCase();
    const isVideo = body.ref_kind === "video" || /\.(mp4|webm|mov|mkv)$/i.test(ext);
    const isAudio = body.ref_kind === "audio" || /\.(mp3|wav|aac|m4a|ogg|flac|wma)$/i.test(ext);
    const refKind: "image" | "video" | "audio" = isVideo ? "video" : isAudio ? "audio" : "image";

    const db = getDb();
    const shot = getShot(shotId, db, projectId);
    if (!shot || shot.project_id !== projectId) {
      return NextResponse.json({ error: "Shot not found in this project" }, { status: 404 });
    }

    attachReferenceToShot(
      shotId,
      {
        ref_kind: refKind,
        ref_id: body.ref_id || null,
        file_path: body.file_path,
        label: body.label || null,
      },
      db,
      projectId
    );

    return NextResponse.json({ shot: getShot(shotId, db, projectId), references: listShotReferences(shotId, db, projectId) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; shotId: string }> }
) {
  try {
    const { id: projectId, shotId } = await params;
    const { searchParams } = new URL(request.url);
    const filePath = searchParams.get("filePath");
    const refId = searchParams.get("refId");

    const identifier = filePath || refId;
    if (!identifier) {
      return NextResponse.json({ error: "filePath or refId is required" }, { status: 400 });
    }

    const db = getDb();
    const shot = getShot(shotId, db, projectId);
    if (!shot || shot.project_id !== projectId) {
      return NextResponse.json({ error: "Shot not found in this project" }, { status: 404 });
    }

    detachReferenceFromShot(shotId, identifier, refId, db, projectId);

    return NextResponse.json({ shot: getShot(shotId, db, projectId), references: listShotReferences(shotId, db, projectId) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
