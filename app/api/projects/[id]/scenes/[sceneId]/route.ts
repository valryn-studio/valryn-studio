import { NextResponse } from "next/server";
import {
  getScene,
  updateScene,
  getSceneDeletionImpact,
} from "@/src/server/db/accessors/scenes";
import { projectModel } from "@/src/server/project-fs/model";

/**
 * One scene, always scoped to the project in the path.
 *
 * The scope is the point: a scene id addressed under the wrong project must
 * read as "not found", never as a cross-project edit that quietly succeeds.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; sceneId: string }> }
) {
  try {
    const { id, sceneId } = await params;
    const scene = getScene(sceneId, id);
    if (!scene) {
      return NextResponse.json({ error: "Scene not found" }, { status: 404 });
    }
    // What a delete would take with it, so the confirm can say it out loud.
    return NextResponse.json({ scene, impact: getSceneDeletionImpact(sceneId, id) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; sceneId: string }> }
) {
  try {
    const { id, sceneId } = await params;
    const body = await request.json();
    if (body.location_asset_id && !projectModel(id)?.assets.some((asset) => asset.id === body.location_asset_id && asset.kind === "location")) {
      return NextResponse.json({ error: "Location asset not found in this project" }, { status: 404 });
    }

    // An empty name is not a rename. Blanking the field in the UI has to fail
    // loudly rather than leave a scene nobody can point at in the spine.
    let name: string | undefined;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim()) {
        return NextResponse.json({ error: "A scene name cannot be empty." }, { status: 400 });
      }
      name = body.name.trim();
    }

    const updated = updateScene(sceneId, id, {
      name,
      // A description may legitimately be blanked, unlike a name.
      description:
        body.description !== undefined ? String(body.description).trim() || null : undefined,
      location_asset_id: body.location_asset_id !== undefined ? body.location_asset_id : undefined,
      order_index: typeof body.order_index === "number" ? body.order_index : undefined,
    });

    if (!updated) {
      return NextResponse.json({ error: "Scene not found" }, { status: 404 });
    }

    return NextResponse.json({ scene: getScene(sceneId, id) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

