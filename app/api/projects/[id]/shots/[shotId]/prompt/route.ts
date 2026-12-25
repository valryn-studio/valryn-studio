import { NextResponse } from "next/server";
import { resolveShotInputs } from "@/src/server/prompt/snapshot";
import { getShot } from "@/src/server/project/shots";
import { routeError } from "@/src/server/route-error";

/**
 * Reference allocation for the create bar; no prompt diagnostics. It builds no
 * render graph: H3 refuses a 1080p project's frame, and its references are the
 * same whichever model renders the shot.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; shotId: string }> }) {
  try {
    const { id, shotId } = await params;
    if (getShot(shotId, undefined, id)?.project_id !== id)
      return NextResponse.json({ error: "Shot not found in this project." }, { status: 404 });
    const inputs = resolveShotInputs(shotId, { projectId: id });

    return NextResponse.json({
      prompt_text: inputs.promptText,
      is_override: inputs.isOverride,
      ref_labels: inputs.draft.ref_labels,
      dimensions: { width: inputs.dims.width, height: inputs.dims.height },
    });
  } catch (error) {
    return routeError(error);
  }
}
