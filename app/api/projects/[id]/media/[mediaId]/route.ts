import { NextResponse } from "next/server";
import { getMediaRecord } from "@/src/server/media/record";

export const dynamic = "force-dynamic";

/** The generation record behind one image, video or audio row: prompt, frames, references. Read-only. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; mediaId: string }> }) {
  try {
    const { id, mediaId } = await params;
    const record = await getMediaRecord(id, mediaId);
    if (!record) return NextResponse.json({ error: "Media not found in this project" }, { status: 404 });
    return NextResponse.json({ record });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Could not read the media record." }, { status: 500 });
  }
}
