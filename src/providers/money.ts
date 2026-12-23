/** Format dollar amounts cleanly (e.g. $0.0006, $0.157, $1.25) */
export function formatUsd(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(4)}`;
}

/** A per-second rate, at the precision the smallest of them needs. */
export function formatRate(usdPerSecond: number): string {
  return `$${usdPerSecond.toFixed(6)}/s`;
}
