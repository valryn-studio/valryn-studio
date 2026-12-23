import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { reorderShots } from "@/src/server/project/shots";
import { routeError } from "@/src/server/route-error";

export async function PUT(request: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const projectId = params.id;

  try {
    const body = await request.json();
    const { shotIds, targetSceneId } = body;

    if (!Array.isArray(shotIds) || shotIds.length === 0) {
      return NextResponse.json({ error: "shotIds must be a non-empty array of shot IDs." }, { status: 400 });
    }

    const db = getDb();
    const success = reorderShots(projectId, shotIds, targetSceneId, db);

    return NextResponse.json({ success });
  } catch (error) {
    return routeError(error);
  }
}
