/*
  Calling Valryn's API (/api/ops) from tests through the route handlers
  themselves, so a test exercises the same parsing, project resolution, status
  codes and redaction the app and the film agent get.
*/

const ORIGIN = "http://127.0.0.1:3000";
const headers = { host: "127.0.0.1:3000", "content-type": "application/json" };

export interface ApiAnswer<T = any> {
  status: number;
  ok: boolean;
  result: T;
  error?: { code: string; message: string; data?: Record<string, unknown> };
}

async function answer<T>(response: Response): Promise<ApiAnswer<T>> {
  const body = await response.json();
  return { status: response.status, ok: body.ok === true, result: body.result, error: body.error };
}

/** POST a project op, as `/api/projects/<project>/ops/<op>`. */
export async function projectOp<T = any>(project: string, op: string, input: object = {}): Promise<ApiAnswer<T>> {
  const { POST } = await import("../../app/api/projects/[id]/ops/[op]/route");
  return answer<T>(
    await POST(
      new Request(`${ORIGIN}/api/projects/${encodeURIComponent(project)}/ops/${op}`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      }),
      { params: Promise.resolve({ id: project, op }) },
    ),
  );
}

/** POST a studio op, as `/api/ops/<op>`. */
export async function studioOp<T = any>(op: string, input: object = {}): Promise<ApiAnswer<T>> {
  const { POST } = await import("../../app/api/ops/[op]/route");
  return answer<T>(
    await POST(
      new Request(`${ORIGIN}/api/ops/${op}`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      }),
      { params: Promise.resolve({ op }) },
    ),
  );
}

/**
 * Queue work the way the app's create bar does: a generation op with the
 * click's consent (`rerender`, `queue_behind`, `allow_unknown_cost`). The
 * answer lists the job ids when every item queued, else the first item's reason.
 */
export async function queueFromApp(
  project: string,
  op: string,
  input: object,
): Promise<{ status: number; jobIds: string[]; error?: string }> {
  const reply = await projectOp<{ items: Array<{ status: string; reason?: string; job_ids?: string[] }> }>(project, op, {
    ...input,
    rerender: true,
    queue_behind: true,
    allow_unknown_cost: true,
  });
  if (!reply.ok) return { status: reply.status, jobIds: [], error: reply.error?.message };
  const missed = reply.result.items.find((item) => item.status !== "queued");
  if (missed) return { status: 400, jobIds: [], error: missed.reason };
  return { status: 200, jobIds: reply.result.items.flatMap((item) => item.job_ids ?? []) };
}
