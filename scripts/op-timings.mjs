// Sum up data/logs/ops.jsonl: for each op, its calls, median, 90th percentile and total seconds, slowest total first.
// Usage: npm run op-timings [-- --since 2026-12-01] [--caller agent|app]
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const since = flag("since");
const caller = flag("caller");
const file = path.resolve(process.cwd(), "data", "logs", "ops.jsonl");
const rows = [file.replace(/\.jsonl$/, ".1.jsonl"), file]
  .filter(existsSync)
  .flatMap((name) =>
    readFileSync(name, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      }),
  )
  .filter((row) => row && (!since || row.at >= since) && (!caller || row.caller === caller));
if (!rows.length) {
  console.log("No op timings recorded yet.");
  process.exit(0);
}
const byOp = new Map();
for (const row of rows) (byOp.get(row.op) ?? byOp.set(row.op, []).get(row.op)).push(row.ms);
const at = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
const table = [...byOp]
  .map(([op, times]) => {
    const sorted = [...times].sort((a, b) => a - b);
    return {
      op,
      calls: times.length,
      median_s: +(at(sorted, 0.5) / 1000).toFixed(2),
      p90_s: +(at(sorted, 0.9) / 1000).toFixed(2),
      total_s: +(times.reduce((a, b) => a + b, 0) / 1000).toFixed(1),
    };
  })
  .sort((a, b) => b.total_s - a.total_s);
console.table(table);
