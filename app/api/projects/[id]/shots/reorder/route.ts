import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { ReorderError } from "@/src/server/db/accessors/reorder-error";
import { reorderShots } from "@/src/server/db/accessors/shots";

export async function PUT(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;
  const projectId = params.id;

  try {
    const body = await request.json();
    const { shotIds, targetSceneId } = body;

    if (!Array.isArray(shotIds) || shotIds.length === 0) {
      return NextResponse.json(
        { error: "shotIds must be a non-empty array of shot IDs." },
        { status: 400 }
      );
    }

    const db = getDb();
    const success = reorderShots(projectId, shotIds, targetSceneId, db);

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
    if (!rejected) console.error("Failed to reorder shots:", err);
    return NextResponse.json(
      { error: err?.message || "Failed to reorder shots" },
      { status: rejected ? 400 : 500 }
    );
  }
}
