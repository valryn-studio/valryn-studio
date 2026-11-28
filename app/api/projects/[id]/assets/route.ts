import { NextResponse } from "next/server";
import { listAssets, createAsset } from "@/src/server/db/accessors/assets";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const kind = (searchParams.get("kind") as any) || undefined;

    const assets = listAssets(id, kind);
    return NextResponse.json({ assets });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json();

    if (!body.name || !body.kind) {
      return NextResponse.json({ error: "name and kind are required" }, { status: 400 });
    }

    const asset = createAsset({
      project_id: id,
      kind: body.kind,
      name: body.name.trim(),
      description: body.description ? body.description.trim() : undefined,
      appearance_notes: body.appearance_notes,
      performance_notes: body.performance_notes,
      is_voice_only: body.is_voice_only,
    });

    return NextResponse.json({ asset }, { status: 201 });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
