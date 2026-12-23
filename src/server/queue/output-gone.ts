/*
  A finished render whose file its provider says is not there (404 or 410).
  Asked for once, that can be a file still being published; asked for over
  GONE_GRACE_MS it is a file that will never come, and waiting on would hold
  the lane behind it for good. Any other failure (a dropped connection, a
  server error, a full disk) is not an answer about the file, and is retried.
*/
export const GONE_GRACE_MS = 10 * 60_000;
const firstMissing = new Map<string, number>();

/** Whether collecting this job's output can be given up. `graceMs` 0 believes the first answer: a ComfyUI on this machine reads its own disk. */
export function outputIsGone(jobId: string, error: unknown, graceMs = GONE_GRACE_MS): boolean {
  const status =
    (error as { downloadStatus?: number })?.downloadStatus ??
    ((error as { cause?: unknown })?.cause as { downloadStatus?: number } | undefined)?.downloadStatus;
  if (status !== 404 && status !== 410) {
    firstMissing.delete(jobId);
    return false;
  }
  const since = firstMissing.get(jobId) ?? Date.now();
  firstMissing.set(jobId, since);
  if (Date.now() - since < graceMs) return false;
  firstMissing.delete(jobId);
  return true;
}
