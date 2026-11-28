import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { countProjectImages } from "@/src/server/db/accessors/assets";
import { projectModel } from "@/src/server/project-fs/model";

/** Small workspace counters. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const db = getDb();
    const model = projectModel(projectId, db);
    if (!model) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    // The badges count what the libraries list: the same folder, read the same way.
    const images = countProjectImages(projectId, db);
    const counts = {
      video: model.generations.filter((item) => item.media_kind === "video").length,
      audio: model.generations.filter((item) => item.media_kind === "audio").length,
    };

    return NextResponse.json({
      images: images.all,
      videos: counts.video || 0,
      audio: counts.audio || 0,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
