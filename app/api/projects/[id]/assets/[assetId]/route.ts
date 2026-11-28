import { NextResponse } from "next/server";
import { getAsset, updateAsset } from "@/src/server/db/accessors/assets";
import { getProject } from "@/src/server/db/accessors/projects";
import { draftReferencePrompt } from "@/src/prompt/reference-draft";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; assetId: string }> }) {
  try {
    const { id, assetId } = await params;
    const asset = getAsset(assetId, undefined, id);
    if (!asset || asset.project_id !== id) {
      return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    }
    return NextResponse.json({ asset });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

/**
 * Fields an asset PATCH may write.
 *
 * `updateAsset` builds its SET clause from the keys it is handed, so an
 * unfiltered body is a client choosing column names — including ones that are
 * not columns. The allowlist is what makes the auto-saving fields on the asset
 * screen safe to call on every blur.
 */
const PATCHABLE_ASSET_FIELDS = new Set([
  "name",
  "description",
  "camera_framing",
  "reference_prompt",
  "reference_prompt_source",
  "appearance_notes",
  "performance_notes",
  "qwen_voice",
  "is_voice_only",
]);

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; assetId: string }> }) {
  try {
    const { id, assetId } = await params;
    const existing = getAsset(assetId, undefined, id);
    if (!existing || existing.project_id !== id) return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    const body = await request.json();

    const patch: Record<string, any> = {};
    for (const [key, value] of Object.entries(body ?? {})) {
      if (PATCHABLE_ASSET_FIELDS.has(key)) patch[key] = value;
    }

    if (Object.prototype.hasOwnProperty.call(body ?? {}, "reference_prompt")) {
      patch.reference_prompt_source = body?.reference_prompt_source === "drafted" ? "drafted" : "authored";
    } else if (Object.prototype.hasOwnProperty.call(body ?? {}, "description") && existing.reference_prompt_source !== "authored") {
      const project = getProject(id);
      patch.reference_prompt = draftReferencePrompt({
        asset: {
          kind: existing.kind,
          name: typeof body?.name === "string" ? body.name : existing.name,
          description: typeof body?.description === "string" ? body.description : null,
          is_infant: /（新生儿|婴儿|爬行儿|newborn|infant|baby/i.test(existing.name),
        },
        style: project?.style_preset || "cinematic",
      });
      patch.reference_prompt_source = "drafted";
    }

    const rejected = Object.keys(body ?? {}).filter((k) => !PATCHABLE_ASSET_FIELDS.has(k));
    if (rejected.length > 0) {
      return NextResponse.json(
        { error: `Not writable on an asset: ${rejected.join(", ")}` },
        { status: 400 }
      );
    }

    updateAsset(assetId, patch, undefined, id);
    const updated = getAsset(assetId, undefined, id);

    return NextResponse.json({ asset: updated });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

