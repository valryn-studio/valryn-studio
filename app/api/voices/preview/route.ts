import { readFile } from "fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { stockVoiceFile } from "@/src/server/voices/stock";

/** A stock voice's sample, served from the install's voices/. */
export async function GET(request: NextRequest) {
  const file = stockVoiceFile((request.nextUrl.searchParams.get("id") || "").trim());
  if (!file) return NextResponse.json({ error: "No such stock voice." }, { status: 404 });
  const buffer = await readFile(file);
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: { "Content-Type": "audio/mpeg", "Content-Length": String(buffer.length), "Cache-Control": "public, max-age=3600" },
  });
}
