import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { getBackend } from "@/src/server/db/accessors/backends";
import { getModalBilling } from "@/src/server/compute/modal-billing";
import { resolveFalApiKey, getFalBilling } from "@/src/server/fal/client";
import { redactProviderMessage } from "@/src/server/providers/redact";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const forceRefresh = url.searchParams.get("refresh") === "true";
    const backendId = url.searchParams.get("backendId");

    if (!backendId) {
      return NextResponse.json({ ok: false, error: "backendId is required" }, { status: 400 });
    }

    const db = getDb();
    const backend = getBackend(backendId, db);

    if (!backend) {
      return NextResponse.json({ ok: false, error: "Connection not found" }, { status: 404 });
    }

    if (backend.kind === "modal") {
      const billing = await getModalBilling(forceRefresh);
      return NextResponse.json({
        ok: true,
        kind: "modal",
        billing,
      });
    }

    if (backend.kind === "fal") {
      const falKey = resolveFalApiKey(db);
      const billing = falKey ? await getFalBilling(falKey, forceRefresh) : null;
      return NextResponse.json({
        ok: true,
        kind: "fal",
        billing,
      });
    }

    return NextResponse.json({
      ok: true,
      kind: "local",
      billing: null,
    });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: redactProviderMessage(error?.message) || "Failed to fetch compute balance" },
      { status: 500 },
    );
  }
}
