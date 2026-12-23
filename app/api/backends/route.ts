import { NextResponse } from "next/server";
import { redactProviderMessage } from "@/src/server/providers/redact";
import crypto from "crypto";
import { listBackends, upsertBackend } from "@/src/server/db/accessors/backends";
import { assertBackendUrl } from "@/src/server/comfy/client";
export async function GET() {
  try {
    const backends = listBackends();
    return NextResponse.json({ backends });
  } catch (error: any) {
    return NextResponse.json({ error: redactProviderMessage(error.message) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    if (!body.name || !body.url) {
      return NextResponse.json({ error: "Name and URL are required" }, { status: 400 });
    }

    // RunningHub's connection is built in at its own origin; an address is saved only for these.
    const kinds = ["local", "modal", "fal"] as const;
    const kind = (body.kind ?? "local") as (typeof kinds)[number];
    if (!kinds.includes(kind)) {
      return NextResponse.json({ error: `A connection address can be saved only for ${kinds.join(", ")}.` }, { status: 400 });
    }
    try {
      assertBackendUrl(String(body.url).trim(), kind === "modal");
    } catch (error: any) {
      return NextResponse.json({ error: redactProviderMessage(error.message) }, { status: 400 });
    }
    const id = body.id || crypto.randomUUID();
    const is_active = body.is_active ? 1 : 0;

    upsertBackend({
      id,
      name: body.name.trim(),
      kind,
      url: body.url.trim().replace(/\/+$/, ""),
      is_active,
      last_status: "configured",
    });

    return NextResponse.json({ success: true, id }, { status: 201 });
  } catch (error: any) {
    return NextResponse.json({ error: redactProviderMessage(error.message) }, { status: error.status || 500 });
  }
}
