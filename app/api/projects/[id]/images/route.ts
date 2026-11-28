import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import {
  ALREADY_ASSIGNED_ERROR,
  CROSS_PROJECT_IMAGE_ERROR,
  countProjectImages,
  listProjectImages,
  listProjectImagesAt,
  moveImageToAsset,
  coerceImageRoleOrDefault,
  type ImageFilter,
} from "@/src/server/db/accessors/assets";
import { boundedOffset, boundedPageSize } from "@/src/server/db/accessors/cursor";
import { projectModel } from "@/src/server/project-fs/model";
import { editProject } from "@/src/server/project-fs/edit";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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
      const page = listProjectImagesAt(projectId, filter, boundedPageSize(requestedLimit), boundedOffset(searchParams.get("offset")), db, search);
      return NextResponse.json({ images: page.images, total: page.total, counts: countProjectImages(projectId, db, search) });
    }
    const images = listProjectImages(projectId, filter, db, { assetId });

    return NextResponse.json({ images });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

/**
 * File an image into an asset folder, or rename one.
 *
 * Assignment is a pull from the destination, and only an unassigned image can
 * be pulled — so `assetId` is required rather than optional, and an image that
 * already belongs to another folder is refused. Filing an image never evicts
 * an existing member of the destination folder.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await params;
    const body = await request.json();
    const { imageId, assetId, role, name } = body;

    const db = getDb();
    const model = projectModel(projectId, db);
    if (!model) return NextResponse.json({ error: "Project not found." }, { status: 404 });
    const image = imageId ? model.images.find((item) => item.id === imageId) : undefined;

    if (imageId && name !== undefined) {
      if (typeof name !== "string" || !name.trim()) {
        return NextResponse.json({ error: "An image name cannot be empty." }, { status: 400 });
      }
      if (name.trim().length > 120) {
        return NextResponse.json({ error: "An image name cannot exceed 120 characters." }, { status: 400 });
      }
      if (!image) return NextResponse.json({ error: "Image not found in this project." }, { status: 404 });
      editProject(projectId, db).updateSidecar(imageId, { name: name.trim() });
      return NextResponse.json({ success: true, name: name.trim() });
    }

    if (!imageId || !assetId) {
      return NextResponse.json({ error: "imageId and assetId are required" }, { status: 400 });
    }

    const asset = model.assets.find((item) => item.id === assetId && item.kind !== "storyboard");
    if (!asset) {
      return NextResponse.json({ error: "No such asset in this project." }, { status: 404 });
    }

    try {
      moveImageToAsset(imageId, assetId, coerceImageRoleOrDefault(role, asset.kind), db, projectId);
    } catch (err: any) {
      if (err?.message === ALREADY_ASSIGNED_ERROR) {
        return NextResponse.json({ error: ALREADY_ASSIGNED_ERROR }, { status: 409 });
      }
      if (err?.message === CROSS_PROJECT_IMAGE_ERROR) {
        return NextResponse.json({ error: CROSS_PROJECT_IMAGE_ERROR }, { status: 404 });
      }
      throw err;
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

