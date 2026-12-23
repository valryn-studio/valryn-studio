/**
 * Remove credentials from text that may carry them: provider errors, job
 * errors, log lines. Modal's proxy tokens (`wk-`/`ws-`) are what Valryn sends;
 * its CLI tokens (`ak-`/`as-`) are refused at entry but redacted all the same.
 */
export function redactSecrets(message: string): string {
  return message
    .replace(/sk-or-[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(/\b[aw][ks]-[A-Za-z0-9._-]{16,}/gi, "[redacted]")
    .replace(
      /(?:bearer|authorization|api[-_ ]?key|apikey|secret|token|modal-key|modal-secret)["']?\s*[:=]?\s*["']?[A-Za-z0-9._-]{8,}["']?/gi,
      // A provider's own error code that begins with one of these words (RunningHub's APIKEY_TASK_NOT_FOUND) is the reason, not a credential.
      (match) => (/^[A-Z]+(?:_[A-Z]+)+$/.test(match) ? match : "[redacted]"),
    );
}

const PROVIDER_MESSAGE_LIMIT = 500;
const TOOL_MESSAGE_LIMIT = 1500;

/**
 * What a failed program said, without the command line it ran. Node's error is
 * the whole command and then the program's output, so its first lines say
 * nothing of why; FFmpeg also repeats a whole filter graph it could not use.
 * Other messages come back unchanged.
 */
export function toolFailure(message: string): string {
  const command = /^Command failed: (?:"([^"\n]+)"|(.+?\.exe)(?=\s|$)|(\S+))[^\n]*\n?/i.exec(message);
  if (!command) return message;
  const program = (command[1] ?? command[2] ?? command[3])
    .split(/[\\/]/)
    .pop()!
    .replace(/\.exe$/i, "");
  const said = message
    .slice(command[0].length)
    .replace(/Failed to set value '[\s\S]*?' for option/g, "Failed to set the value for option")
    .replace(/\r/g, "")
    .trim();
  if (!said) return `${program} failed and gave no reason.`;
  return `${program} failed: ${said.length > TOOL_MESSAGE_LIMIT ? `...${said.slice(-TOOL_MESSAGE_LIMIT)}` : said}`;
}

/** Provider errors reach the UI, logs, and API responses; none may carry a secret. */
export function redactProviderMessage(message: string | undefined | null): string {
  if (!message) return "";
  // The end of a program's output names the failure; a provider's message leads with it.
  const said = toolFailure(message);
  return said === message ? redactSecrets(message).slice(0, PROVIDER_MESSAGE_LIMIT) : redactSecrets(said);
}
