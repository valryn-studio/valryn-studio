import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { reorderScenes } from "@/src/server/project/scenes";
import { routeError } from "@/src/server/route-error";

export async function PUT(request: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const projectId = params.id;

  try {
    const body = await request.json();
    const { sceneIds } = body;

    if (!Array.isArray(sceneIds) || sceneIds.length === 0) {
      return NextResponse.json({ error: "sceneIds must be a non-empty array of scene IDs." }, { status: 400 });
    }

    const db = getDb();
    const success = reorderScenes(projectId, sceneIds, db);

    return NextResponse.json({ success });
  } catch (error) {
    return routeError(error);
  }
}
