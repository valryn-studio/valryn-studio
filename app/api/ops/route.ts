import { apiIndex, apiJson } from "@/src/server/ops/http";

export const dynamic = "force-dynamic";

/** The API's own index: every op, its path, kind and description. */
export async function GET() {
  return apiJson(apiIndex());
}
