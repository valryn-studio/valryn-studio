/**
 * Parse a project JSON file's text. A leading UTF-8 byte-order mark is
 * dropped: Windows PowerShell 5.1 writes one by default, and JSON.parse
 * rejects it.
 */
export function parseProjectJson(text: string): any {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
