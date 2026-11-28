/**
 * Remove credentials from text that may carry them: provider errors, job
 * errors, log lines. Modal's proxy tokens (`wk-`/`ws-`) are what Valryn sends;
 * its CLI tokens (`ak-`/`as-`) are refused at entry but redacted all the same.
 */
export function redactSecrets(message: string): string {
  return message
    .replace(/sk-or-[A-Za-z0-9._-]+/gi, '[redacted]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[A-Za-z0-9._-]+/gi, '[redacted]')
    .replace(/\b[aw][ks]-[A-Za-z0-9._-]{16,}/gi, '[redacted]')
    .replace(/(?:bearer|authorization|api[-_ ]?key|apikey|secret|token|modal-key|modal-secret)["']?\s*[:=]?\s*["']?[A-Za-z0-9._-]{8,}["']?/gi, '[redacted]');
}

/** Provider errors reach the UI, logs, and API responses; none may carry a secret. */
export function redactProviderMessage(message: string | undefined | null): string {
  if (!message) return '';
  return redactSecrets(message).slice(0, 500);
}
