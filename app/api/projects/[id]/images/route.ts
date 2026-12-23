import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { moveImageToAsset, coerceImageRoleOrDefault, type ImageFilter } from "@/src/server/project/assets";
import { countProjectImageStacks, listProjectImages, listProjectImageStacksAt } from "@/src/server/project/media-library";
import { boundedOffset, boundedPageSize } from "@/src/server/project/paging";
import { projectModel } from "@/src/server/project-fs/model";
import { routeError } from "@/src/server/route-error";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const { searchParams } = new URL(request.url);
    const filter = (searchParams.get("filter") || "all") as ImageFilter;
    const assetId = searchParams.get("assetId");
    const requestedLimit = searchParams.get("limit");

    const db = getDb();
    if (requestedLimit && !assetId) {
      // A numbered page: the library's pager asks for any page directly.
      const search = searchParams.get("q") || undefined;
      const page = listProjectImageStacksAt(
        projectId,
        filter,
        boundedPageSize(requestedLimit),
        boundedOffset(searchParams.get("offset")),
        db,
        search,
      );
      return NextResponse.json({ images: page.images, total: page.total, counts: countProjectImageStacks(projectId, db, search) });
    }
    const images = listProjectImages(projectId, filter, db, { assetId });

    return NextResponse.json({ images });
  } catch (error) {
    return routeError(error);
  }
}

/**
 * File an image into an asset folder. Renaming one is rename_media.
 *
 * Assignment is a pull from the destination, and only an unassigned image can
 * be pulled — so `assetId` is required rather than optional, and an image that
 * already belongs to another folder is refused. Filing an image never evicts
 * an existing member of the destination folder.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const body = await request.json();
    const { imageId, assetId, role } = body;

    const db = getDb();
    const model = projectModel(projectId, db);
    if (!model) return NextResponse.json({ error: "Project not found." }, { status: 404 });

    if (!imageId || !assetId) {
      return NextResponse.json({ error: "imageId and assetId are required" }, { status: 400 });
    }

    const asset = model.assets.find((item) => item.id === assetId && item.kind !== "storyboard");
    if (!asset) {
      return NextResponse.json({ error: "No such asset in this project." }, { status: 404 });
    }

    moveImageToAsset(imageId, assetId, coerceImageRoleOrDefault(role, asset.kind), db, projectId);

    return NextResponse.json({ success: true });
  } catch (error) {
    return routeError(error);
  }
}
