import { NextResponse } from "next/server";
import { getMediaInputs, MAX_INPUT_IDS } from "@/src/server/media/record";

export const dynamic = "force-dynamic";

/** Frames and references behind several media at once (`?ids=a,b,c`), for board cards. Read-only. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ids = (new URL(request.url).searchParams.get("ids") || "").split(",").map((value) => value.trim()).filter(Boolean);
    if (ids.length > MAX_INPUT_IDS) {
      return NextResponse.json({ error: `At most ${MAX_INPUT_IDS} media ids per request.` }, { status: 400 });
    }
    return NextResponse.json({ inputs: await getMediaInputs(id, ids) });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Could not read media inputs." }, { status: 500 });
  }
}
