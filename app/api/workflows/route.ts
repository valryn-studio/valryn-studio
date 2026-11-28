import { NextResponse } from "next/server";
import { listWorkflowPlugins, workflowRunsOn, workflowSummary } from "@/src/server/workflows/plugins";

export const dynamic = "force-dynamic";

/** Workflow plugins of a kind (video, or image with `kind=image`) the given provider can run, plus any plugin files that failed validation. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const provider = params.get("provider");
  const kind = params.get("kind") ?? "video";
  if (kind !== "video" && kind !== "image") return NextResponse.json({ error: "kind must be video or image" }, { status: 400 });
  if (provider !== "fal" && provider !== "local" && provider !== "modal" && provider !== "runninghub") {
    return NextResponse.json({ error: "provider must be fal, local, modal or runninghub" }, { status: 400 });
  }
  const { workflows, invalid } = listWorkflowPlugins();
  return NextResponse.json({
    workflows: workflows.filter((plugin) => plugin.kind === kind && workflowRunsOn(plugin, provider)).map(workflowSummary),
    invalid,
  });
}
