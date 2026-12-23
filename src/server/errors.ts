/*
  A refusal: an error the caller can act on, carrying the HTTP status the API
  answers with (`src/server/ops/http.ts`). Anything thrown without one is an
  unexpected failure and answers 500.
*/

/** An error the API answers with this status; `data` rides along in the error body. */
export function opError(status: number, message: string, data?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { status, ...(data ? { data } : {}) });
}

/** The request cannot be done as asked; the message says what would change that. */
export const refused = (message: string) => opError(400, message);
/** What the request names is not in this project. */
export const notFound = (message: string) => opError(404, message);
/** The request clashes with the project's current state, such as work still queued. */
export const conflict = (message: string, data?: Record<string, unknown>) => opError(409, message, data);
