import { NextResponse } from "next/server";
import { listScenes, createScene } from "@/src/server/project/scenes";
import { projectModel } from "@/src/server/project-fs/model";
import { routeError } from "@/src/server/route-error";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const scenes = listScenes(id);
    return NextResponse.json({ scenes });
  } catch (error) {
    return routeError(error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const name = body.name ? body.name.trim() : "New Scene";
    if (
      body.location_asset_id &&
      !projectModel(id)?.assets.some((asset) => asset.id === body.location_asset_id && asset.kind === "location")
    ) {
      return NextResponse.json({ error: "Location asset not found in this project" }, { status: 404 });
    }

    const scene = createScene(id, name, body.location_asset_id, body.description ?? null);
    return NextResponse.json({ scene }, { status: 201 });
  } catch (error) {
    return routeError(error);
  }
}
