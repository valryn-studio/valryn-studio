import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { attachAssetToShot, detachAssetFromShot, getShot } from "@/src/server/db/accessors/shots";
import Database from "better-sqlite3";
import { projectModel } from "@/src/server/project-fs/model";

/**
 * Both ids have to belong to the project in the URL.
 *
 * A shot id and an asset id arriving in a request body are user input like any
 * other; without this a shot in one project could be given a reference from
 * another, and the copy-on-import rule that keeps projects independent would
 * quietly stop holding.
 */
function scopeCheck(
  db: Database.Database,
  projectId: string,
  shotId: string,
  assetId: string
): string | null {
  const model = projectModel(projectId, db);
  if (!model?.shots.some((shot) => shot.id === shotId)) return "No such shot in this project.";

  const asset = model.assets.find((item) => item.id === assetId);
  if (!asset) return "No such asset in this project.";
  // A storyboard reaches a shot through its Start or End frame slot, not as a reference.
  if (asset.kind === "storyboard") return "Storyboards are set as a shot's Start or End frame, not attached as references.";

  return null;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id: projectId, shotId } = await params;
    const body = await request.json();

    if (!body.asset_id) {
      return NextResponse.json({ error: "asset_id is required" }, { status: 400 });
    }

    const db = getDb();
    const problem = scopeCheck(db, projectId, shotId, body.asset_id);
    if (problem) return NextResponse.json({ error: problem }, { status: 404 });

    /*
      The picture must be one of that asset's own. Attaching a still belonging to
      a different asset would compose one character's reference under another's
      subject definition.
    */
    const assetImageId = body.asset_image_id || null;
    if (assetImageId) {
      const image = projectModel(projectId, db)?.images.find((item) => item.id === assetImageId);
      if (!image || image.asset_id !== body.asset_id) {
        return NextResponse.json({ error: "That image does not belong to this asset." }, { status: 400 });
      }
    }

    attachAssetToShot(
      shotId,
      body.asset_id,
      {
        assetImageId,
        slotIndex: typeof body.slot_index === "number" ? body.slot_index : undefined,
      },
      db,
      projectId
    );

    return NextResponse.json({ shot: getShot(shotId, db, projectId) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id: projectId, shotId } = await params;
    const { searchParams } = new URL(request.url);
    const assetId = searchParams.get("assetId");
    const rawImageId = searchParams.get("assetImageId");

    if (!assetId) {
      return NextResponse.json({ error: "assetId is required" }, { status: 400 });
    }

    const db = getDb();
    const problem = scopeCheck(db, projectId, shotId, assetId);
    if (problem) return NextResponse.json({ error: problem }, { status: 404 });

    // A query string carries the literal words when a caller interpolates undefined.
    const assetImageId =
      !rawImageId || rawImageId === "undefined" || rawImageId === "null" ? null : rawImageId;

    detachAssetFromShot(shotId, assetId, assetImageId, db, projectId);

    return NextResponse.json({ shot: getShot(shotId, db, projectId) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
