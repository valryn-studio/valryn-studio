import { runOpRequest } from "@/src/server/ops/http";

export const dynamic = "force-dynamic";

/** Run a project op on the project named by id or registered folder path. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string; op: string }> }) {
  const { id, op } = await params;
  return runOpRequest(request, op, id);
}
