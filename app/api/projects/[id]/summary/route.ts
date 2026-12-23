import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { countProjectImageStacks } from "@/src/server/project/media-library";
import { countProjectVideoStacks } from "@/src/server/project/media-library";
import { projectModel } from "@/src/server/project-fs/model";
import { routeError } from "@/src/server/route-error";

/** Small workspace counters. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const db = getDb();
    const model = projectModel(projectId, db);
    if (!model) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    // The badges count what the libraries list: stacks, so a take and its versions are one.
    const images = countProjectImageStacks(projectId, db);
    const counts = {
      video: countProjectVideoStacks(projectId, db).all,
      audio: model.generations.filter((item) => item.media_kind === "audio").length,
    };

    return NextResponse.json({
      images: images.all,
      videos: counts.video || 0,
      audio: counts.audio || 0,
    });
  } catch (error) {
    return routeError(error);
  }
}
