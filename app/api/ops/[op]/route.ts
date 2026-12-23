import { apiJson, describeOp, runOpRequest } from "@/src/server/ops/http";
import { findOp } from "@/src/server/ops/registry";

export const dynamic = "force-dynamic";

/** One op's description and input schema, whatever its scope. */
export async function GET(_request: Request, { params }: { params: Promise<{ op: string }> }) {
  const op = findOp((await params).op);
  if (!op)
    return apiJson({ ok: false, error: { code: "not_found", message: "No op by that name. GET /api/ops lists them." } }, { status: 404 });
  return apiJson({ ok: true, result: describeOp(op, true) });
}

/** Run a studio op. */
export async function POST(request: Request, { params }: { params: Promise<{ op: string }> }) {
  return runOpRequest(request, (await params).op, null);
}
