import { NextResponse } from "next/server";
import { composeShot } from "@/src/server/prompt/compose";
import { getShot } from "@/src/server/db/accessors/shots";

/** Reference allocation for the create bar; no prompt diagnostics. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id, shotId } = await params;
    if (getShot(shotId, undefined, id)?.project_id !== id) return NextResponse.json({ error: "Shot not found in this project." }, { status: 404 });
    const composed = composeShot(shotId, { projectId: id });

    return NextResponse.json({
      prompt_text: composed.prompt_text,
      is_override: composed.is_override,
      ref_labels: composed.draft.ref_labels,
      dimensions: { width: composed.width, height: composed.height },
      checkpoint: composed.checkpoint,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
