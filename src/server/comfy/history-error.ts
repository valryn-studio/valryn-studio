/**
 * The readable failure in a ComfyUI history entry. `status.messages` is a list
 * of `[event, data]` pairs in order (`execution_start`, `execution_cached`,
 * ..., `execution_error`); only the error pair says what went wrong.
 */
export function comfyHistoryError(entry: any): string {
  const messages: unknown[] = Array.isArray(entry?.status?.messages) ? entry.status.messages : [];
  for (const message of messages) {
    if (!Array.isArray(message) || message[0] !== "execution_error") continue;
    const d = message[1] || {};
    const node = d.node_type || d.node_id;
    const detail = [d.exception_type, d.exception_message].filter(Boolean).join(": ").trim();
    if (detail) return node ? `ComfyUI node ${node} failed: ${detail}` : `ComfyUI failed: ${detail}`;
    if (node) return `ComfyUI node ${node} failed.`;
  }
  return "ComfyUI execution error";
}
