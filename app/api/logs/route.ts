import { NextResponse } from "next/server";
import { clearLog, readCostEvents, readLog, type LogLevel } from "@/src/server/logs";
import { getDb } from "@/src/server/db/connection";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const levelParam = url.searchParams.get("level");
  const level = levelParam === "info" || levelParam === "warn" || levelParam === "error" ? (levelParam as LogLevel) : undefined;
  const limit = Number(url.searchParams.get("limit")) || 1000;

  // SQLite is the durable source. readLog collapses repeated diagnostics for display.
  const recent = url.searchParams.get("costs") === "only" ? [] : readLog({ level, limit });
  // The Jobs table reads costs from a time, then only those after the last it has.
  const since = url.searchParams.get("since") || undefined;
  const after = Number(url.searchParams.get("after")) || undefined;
  const allCosts = level && level !== "info" ? [] : readCostEvents({ since, after });
  const entries = [...new Map([...recent, ...allCosts].map((entry) => [entry.id, entry])).values()].sort((a, b) => b.id - a.id);
  const missing = [...new Set(entries.flatMap((entry) => (entry.cost?.job_id && !entry.cost.request_id ? [entry.cost.job_id] : [])))];
  const requests = new Map<string, string>();
  if (missing.length) {
    const db = getDb();
    for (let offset = 0; offset < missing.length; offset += 500) {
      const ids = missing.slice(offset, offset + 500);
      const placeholders = ids.map(() => "?").join(",");
      const rows = db
        .prepare(`SELECT id, remote_id FROM jobs WHERE id IN (${placeholders}) AND remote_id IS NOT NULL`)
        .all(...ids) as Array<{ id: string; remote_id: string }>;
      for (const row of rows) requests.set(row.id, row.remote_id);
    }
  }
  return NextResponse.json({
    entries: entries.map((entry) => {
      const requestId = entry.cost?.job_id && !entry.cost.request_id ? requests.get(entry.cost.job_id) : undefined;
      return requestId ? { ...entry, cost: { ...entry.cost, request_id: requestId } } : entry;
    }),
  });
}

export async function DELETE() {
  clearLog();
  return NextResponse.json({ success: true });
}

export const dynamic = "force-dynamic";
