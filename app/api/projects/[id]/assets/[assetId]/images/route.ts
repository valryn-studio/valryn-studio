import { parseMultipart, type UploadedForm } from "@/src/server/media/multipart";
import { withRequestPolicy, withUploadRequestPolicy } from "@/src/server/request-policy";
import { NextResponse } from "next/server";
import { getAsset, getAssetImages, createAssetImage } from "@/src/server/db/accessors/assets";
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
import { readImageSizeFromFile } from "@/src/server/media/image-size";
import { withIngestedUpload } from "@/src/server/media/ingest";

async function handleGET(request: Request, { params }: { params: Promise<{ id: string; assetId: string }> }) {
  try {
    const { id, assetId } = await params;
    const asset = getAsset(assetId, undefined, id);
    if (!asset || asset.project_id !== id) return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    const images = getAssetImages(assetId, undefined, id);
    return NextResponse.json({ images });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

async function handlePOST(request: Request, { params }: { params: Promise<{ id: string; assetId: string }> }) {
  let upload: UploadedForm | undefined;
  try {
    const { id, assetId } = await params;
    const asset = getAsset(assetId, undefined, id);
    if (!asset || asset.project_id !== id) return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    const formData = upload = await parseMultipart(request, MAX_UPLOAD_BYTES);
    const file = formData.get("file") as File | null;
    /*
      "view" is the neutral role. The old default here was "full_body", which
      stopped being a legal value when outfit and full_body merged into "body" —
      an upload that did not name a role failed the CHECK constraint.
    */
    const role = (formData.get("role") as any) || "view";
    const label = (formData.get("label") as string) || null;

    if (!file) {
      return NextResponse.json({ error: "File is required" }, { status: 400 });
    }
    if (!file.type.startsWith("image/") || file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json({ error: "Upload must be an image no larger than 100 MB" }, { status: 413 });
    }

    const image = await withIngestedUpload(
      file,
      { projectId: id, fallbackExtension: ".png", maxBytes: MAX_UPLOAD_BYTES, allowedMimePrefixes: ["image/"] },
      async ({ localPath, relativePath }) => {
        const size = await readImageSizeFromFile(localPath);
        return createAssetImage({
          project_id: id,
          asset_id: assetId,
          role,
          label: label || file.name,
          file_path: relativePath,
          width: size?.width,
          height: size?.height,
          source: "upload",
        });
      }
    );

    return NextResponse.json({ image }, { status: 201 });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  } finally { await upload?.dispose(); }
}


export const GET = withRequestPolicy(handleGET);
export const POST = withUploadRequestPolicy(handlePOST);
