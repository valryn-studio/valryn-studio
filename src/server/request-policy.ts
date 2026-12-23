/**
 * Browser origin boundary for a loopback-only, deliberately unauthenticated app.
 *
 * Binding to 127.0.0.1 keeps other machines out; it does nothing about a page on
 * another origin making requests to this app inside the user's own browser. Host
 * and origin are therefore checked on every route, and a mutating request has to
 * carry a content type that a cross-site form cannot send.
 */
export function requestBoundaryError(request: Request): { status: number; error: string } | null {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const target = host ? new URL(`${url.protocol}//${host}`) : url;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
    return { status: 403, error: "Only loopback hosts may access this API." };
  }
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site" || (origin && origin !== target.origin)) {
    return { status: 403, error: "Cross-origin API requests are not allowed." };
  }
  return null;
}

export function requestPolicyError(request: Request): { status: number; error: string } | null {
  const boundary = requestBoundaryError(request);
  if (boundary) return boundary;
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && hasRequestBody(request)) {
    const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json" && type !== "multipart/form-data") {
      return { status: 415, error: "Use application/json or multipart/form-data." };
    }
  }
  return null;
}

/*
  Whether this request carries a body, read from headers rather than the stream.

  `request.body !== null` is not the question: a bodyless DELETE and an empty
  POST both reach here, and rejecting them for lacking a JSON content type
  refused ordinary calls. The headers say what a body would be.
*/
function hasRequestBody(request: Request): boolean {
  const contentType = request.headers.get("content-type");
  if (contentType) return true;
  const contentLength = request.headers.get("content-length");
  if (contentLength && contentLength !== "0") return true;
  if (request.headers.get("transfer-encoding")) return true;
  return false;
}

/** Apply the full request policy to JSON and small-body handlers. */
export function withRequestPolicy<C>(handler: (request: Request, context: C) => Promise<Response>) {
  return async (request: Request, context: C): Promise<Response> => {
    try {
      const rejected = requestPolicyError(request);
      if (rejected) return Response.json({ error: rejected.error }, { status: rejected.status });
    } catch {
      return Response.json({ error: "Invalid request origin." }, { status: 400 });
    }
    return handler(request, context);
  };
}

/**
 * The same boundary, for handlers that middleware deliberately never sees.
 *
 * The upload routes sit outside the matcher in `middleware.ts` so Next never
 * clones a potentially gigabyte-sized body just to hand it on. That exemption is
 * the whole reason this wrapper exists, and it is only safe while every exported
 * handler on those routes carries one of these two wrappers — which
 * `tests/request_policy.test.ts` checks, because nothing else would fail if one
 * were added without it. The multipart parser owns content-type and size
 * validation after this point.
 */
export function withUploadRequestPolicy<C>(handler: (request: Request, context: C) => Promise<Response>) {
  return async (request: Request, context: C): Promise<Response> => {
    try {
      const rejected = requestBoundaryError(request);
      if (rejected) return Response.json({ error: rejected.error }, { status: rejected.status });
    } catch {
      return Response.json({ error: "Invalid request origin." }, { status: 400 });
    }
    return handler(request, context);
  };
}

/**
 * The routes `middleware.ts` deliberately does not match.
 *
 * Kept beside the wrappers so the matcher and the guard that proves it are read
 * together. Each entry is the path shape as it appears in the matcher's negative
 * lookahead.
 */
export const MIDDLEWARE_EXEMPT_UPLOAD_ROUTES = [
  "app/api/projects/[id]/audio/route.ts",
  "app/api/projects/[id]/videos/route.ts",
  "app/api/projects/[id]/assets/reference-upload/route.ts",
  "app/api/projects/[id]/assets/[assetId]/images/route.ts",
  "app/api/projects/[id]/shots/[shotId]/takes/route.ts",
] as const;
