/**
 * The one answer a page route gives a failure: the error's message, with the
 * status it carries (`errors.ts`), else 500. An unexpected failure is logged,
 * since its cause is nowhere else. Routes whose errors can echo a credential
 * redact them first and answer for themselves.
 */
export function routeError(error: unknown): Response {
  const failure = error as { message?: string; status?: number } | null;
  const status = failure?.status || 500;
  if (status >= 500) console.error("Request failed:", error);
  return Response.json({ error: failure?.message || "Request failed." }, { status });
}
