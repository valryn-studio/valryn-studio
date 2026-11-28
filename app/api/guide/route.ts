import { readGuide } from "@/src/server/guide";
import { apiJson } from "@/src/server/ops/http";

export const dynamic = "force-dynamic";

/** The film guide as Markdown: the core rules and topic list, or one `?topic=`. */
export async function GET(request: Request) {
  const topic = new URL(request.url).searchParams.get("topic") ?? undefined;
  try {
    return new Response(await readGuide(topic), { headers: { "content-type": "text/markdown; charset=utf-8" } });
  } catch (error) {
    return apiJson({ ok: false, error: { code: "not_found", message: (error as Error).message } }, { status: 404 });
  }
}
