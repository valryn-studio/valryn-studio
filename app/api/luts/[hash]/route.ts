import { readLut } from "@/src/server/media/grade";

export const dynamic = "force-dynamic";

/**
 * A compiled grade, as the timeline names it by hash, for the editor's player
 * to apply as a 3D texture. The renderer reads the same file. Only a hash the
 * grade compiler wrote can be served; nothing else in the cache is reachable.
 */
export async function GET(_request: Request, context: { params: Promise<{ hash: string }> }): Promise<Response> {
  const { hash } = await context.params;
  if (!/^[0-9a-f]{32}$/.test(hash)) return new Response("Not a grade.", { status: 400 });
  const text = await readLut(hash);
  if (text === null) return new Response("Grade not found.", { status: 404 });
  return new Response(text, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, max-age=31536000, immutable" },
  });
}
