import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { ReorderError } from "@/src/server/db/accessors/reorder-error";
import { reorderScenes } from "@/src/server/db/accessors/scenes";

export async function PUT(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;
  const projectId = params.id;

  try {
    const body = await request.json();
    const { sceneIds } = body;

    if (!Array.isArray(sceneIds) || sceneIds.length === 0) {
      return NextResponse.json(
        { error: "sceneIds must be a non-empty array of scene IDs." },
        { status: 400 }
      );
    }

    const db = getDb();
    const success = reorderScenes(projectId, sceneIds, db);

    return NextResponse.json({ success });
  } catch (err: any) {
    /*
      A rejected order is the caller's mistake, not the server falling over.

      Duplicate, missing, foreign and cross-project ids are all refused by the
      accessor, and every one of them came back as a 500 — so the client, which
      rolls back its optimistic reorder on any failure, could not tell "you sent
      a bad list" from "the database is down", and neither could the log.
    */
    const rejected = err instanceof ReorderError;
    if (!rejected) console.error("Failed to reorder scenes:", err);
    return NextResponse.json(
      { error: err?.message || "Failed to reorder scenes" },
      { status: rejected ? 400 : 500 }
    );
  }
}
