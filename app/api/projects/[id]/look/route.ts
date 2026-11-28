import { NextResponse } from "next/server";
import { LookConflictError, MAX_LOOK_CHARS, readProjectLook, writeProjectLook } from "@/src/server/project-fs/look";

const FOLDER_ONLY = "The look is kept in look.md, so it is available for project folders only.";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const look = await readProjectLook(id);
    if (look === null) return NextResponse.json({ error: FOLDER_ONLY }, { status: 404 });
    return NextResponse.json({ look });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (typeof body?.look !== "string" || typeof body?.expected !== "string") {
      return NextResponse.json({ error: "Send look and expected as text." }, { status: 400 });
    }
    if (body.look.length > MAX_LOOK_CHARS) {
      return NextResponse.json({ error: `The look is limited to ${MAX_LOOK_CHARS} characters.` }, { status: 400 });
    }
    const look = await writeProjectLook(id, body.look, body.expected);
    if (look === null) return NextResponse.json({ error: FOLDER_ONLY }, { status: 404 });
    return NextResponse.json({ look });
  } catch (error: any) {
    if (error instanceof LookConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
