import { getProjectRoot } from "@/src/server/project-fs/registry";
import { subscribeProjectChanges, watchProject } from "@/src/server/project-fs/watch";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  const project = getProjectRoot(id);
  if (!project) return Response.json({ error: "Project folder not found." }, { status: 404 });
  watchProject(id, project.absolute_path);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "ping", time: Date.now() })}\n\n`));
      const unsubscribe = subscribeProjectChanges(id, (event) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          unsubscribe();
        }
      });
      const interval = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "ping", time: Date.now() })}\n\n`));
        } catch {
          cleanup();
        }
      }, 15000);
      cleanup = () => {
        clearInterval(interval);
        unsubscribe();
      };
    },
    cancel() {
      cleanup();
    },
  });
  request.signal.addEventListener("abort", cleanup, { once: true });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}
