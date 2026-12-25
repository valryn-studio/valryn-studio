/** Enough for FAL's reasons, never a whole request echoed back. */
const FAL_REASON_LIMIT = 1000;

/**
 * What FAL says went wrong. Its error's own message is only the HTTP status
 * text ("Unprocessable Entity"); the reason and the input it is about are in the
 * body's `detail`. The error's message stands when the body has none. Only for
 * showing: what an error means for the job is read from the error itself.
 */
export function falErrorMessage(error: any): string {
  const fallback = typeof error?.message === "string" && error.message ? error.message : String(error);
  const detail = error?.body?.detail ?? error?.body?.message;
  const reasons = (Array.isArray(detail) ? detail : [detail]).flatMap((item) => {
    const reason = typeof item === "string" ? item : item?.msg;
    if (typeof reason !== "string" || !reason.trim()) return [];
    const input = Array.isArray(item?.loc) ? item.loc.filter((part: unknown) => part !== "body").join(".") : "";
    return [input ? `${reason.trim()} (${input})` : reason.trim()];
  });
  return reasons.length ? `FAL.AI: ${[...new Set(reasons)].join(" ")}`.slice(0, FAL_REASON_LIMIT) : fallback;
}
