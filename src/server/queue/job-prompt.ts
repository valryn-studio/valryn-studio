/**
 * The prompt a job sent, read from its params: what its output's sidecar
 * records byte for byte, and what the lightbox shows for an output whose
 * sidecar has none. A video's prompt lives in its snapshot, an audio job's in
 * `prompt` or `text`, a still's in `prompt`.
 */
export function jobPrompt(kind: "image" | "video" | "audio", params: any): string | undefined {
  if (!params) return undefined;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  if (kind === "video") return text(params.snapshot?.text?.prompt) ?? text(params.prompt_json?.text) ?? text(params.prompt);
  if (kind === "audio") return text(params.prompt) ?? text(params.text);
  return text(params.prompt);
}
