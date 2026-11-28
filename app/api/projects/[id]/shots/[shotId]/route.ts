import { NextResponse } from "next/server";
import { getShot, updateShot } from "@/src/server/db/accessors/shots";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id, shotId } = await params;
    const shot = getShot(shotId, undefined, id);
    if (!shot || shot.project_id !== id) {
      return NextResponse.json({ error: "Shot not found" }, { status: 404 });
    }
    return NextResponse.json({ shot });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id, shotId } = await params;
    const body = await request.json();
    const existing = getShot(shotId, undefined, id);
    if (!existing || existing.project_id !== id) return NextResponse.json({ error: "Shot not found" }, { status: 404 });
    const allowed = new Set(["description", "prompt_override", "duration_s", "mode", "intent"]);
    const rejected = Object.keys(body || {}).filter((key) => !allowed.has(key));
    if (rejected.length) return NextResponse.json({ error: `Not writable on a shot: ${rejected.join(", ")}` }, { status: 400 });
    const patch = { ...body };
    /*
      Rewriting the prompt reopens a shot that has nothing to show, and only
      that shot.

      An unconditional reset marked a shot `ready` while it still held a
      selected take, so editing a word of a finished shot's prompt dropped it
      out of the header's done count while its take went on rendering on the
      card. A shot with a take is done; the take leaves by being replaced or
      trashed, never by an edit to the text beside it.
    */
    if (Object.prototype.hasOwnProperty.call(patch, "prompt_override") && !existing.pinned_take_id) {
      patch.status = "ready";
    }
    updateShot(shotId, patch, undefined, id);
    const updated = getShot(shotId, undefined, id);

    return NextResponse.json({ shot: updated });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

