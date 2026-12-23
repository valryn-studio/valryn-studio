/** Activity and cost events live in SQLite alongside jobs and projects. */
import { getDb } from "./db/connection";
import { redactSecrets } from "./providers/redact";

export type LogLevel = "info" | "warn" | "error";

export interface CostEvent {
  system: "local" | "modal" | "fal" | "runninghub";
  kind: "video" | "image" | "audio" | "boot" | "idle" | "other";
  status: "done" | "failed";
  usd: number | null;
  basis?: "measured" | "estimated" | null;
  clip_s?: number;
  render_s?: number;
  width?: number;
  height?: number;
  job_id?: string;
  /** The job whose dispatch caused a boot. Not `job_id`, which would make it that job's cost. */
  for_job_id?: string;
  attempt?: number;
  request_id?: string;
  formula?: string;
  project_id?: string;
  shot_id?: string;
}

export interface LogEntry {
  id: number;
  at: string;
  level: LogLevel;
  source: string;
  message: string;
  detail?: string;
  cost?: CostEvent;
  count?: number;
  last_at?: string;
}

const MAX_ENTRIES = 1000;
const REPEAT_WINDOW_MS = 60_000;
const REPEAT_LOOKBACK = 20;

type EventRow = Omit<LogEntry, "cost" | "count" | "last_at"> & { detail: string | null; cost_json: string | null };

export function normalizeLogEntry<T extends { source?: string; message: string; detail?: string | null }>(entry: T): T {
  if (entry.source !== "cost") return entry;
  const match = entry.message.match(/^(.+?)\s*-\s*Estimated\s+(.+?)\s*=\s*(\$[\d.]+)$/);
  if (!match) return entry;
  return { ...entry, message: `${match[1].trim()} - Estimated ${match[3].trim()}`, detail: match[2].trim() };
}

function decode(row: EventRow): LogEntry {
  const entry: LogEntry = { id: row.id, at: row.at, level: row.level, source: row.source, message: row.message };
  if (row.detail !== null) entry.detail = row.detail;
  if (row.cost_json) {
    try {
      entry.cost = JSON.parse(row.cost_json) as CostEvent;
    } catch {
      /* Skip unreadable cost metadata. */
    }
  }
  return normalizeLogEntry(entry);
}

function persist(raw: Omit<LogEntry, "id">): LogEntry {
  // Provider and CLI text can echo a key; the activity log is shown and exported.
  const entry = { ...raw, message: redactSecrets(raw.message), ...(raw.detail ? { detail: redactSecrets(raw.detail) } : {}) };
  try {
    const cost = entry.cost;
    const db = getDb();
    const projectId = cost?.project_id ?? null;
    // A late event must not recreate history for a project already deleted.
    if (projectId && !db.prepare("SELECT 1 FROM project_roots WHERE project_id = ?").get(projectId)) {
      return { ...entry, id: 0 };
    }
    const result = db
      .prepare(
        `INSERT INTO activity_events
      (at, level, source, message, detail, cost_json, project_id, job_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.at,
        entry.level,
        entry.source,
        entry.message,
        entry.detail ?? null,
        cost ? JSON.stringify(cost) : null,
        projectId,
        cost?.job_id ?? null,
      );
    return { ...entry, id: Number(result.lastInsertRowid) };
  } catch (error) {
    console.error("Could not persist activity event:", error);
    return { ...entry, id: 0 };
  }
}

export function log(level: LogLevel, source: string, message: string, detail?: string): LogEntry {
  return persist({ at: new Date().toISOString(), level, source, message, detail });
}

/** Cost events remain individual records, even when their display text matches. */
export function logCost(cost: CostEvent, message: string, detail?: string): LogEntry {
  return persist({ at: new Date().toISOString(), level: "info", source: "cost", message, detail, cost });
}

export const logInfo = (source: string, message: string, detail?: string) => log("info", source, message, detail);
export const logWarn = (source: string, message: string, detail?: string) => log("warn", source, message, detail);
export const logError = (source: string, message: string, detail?: string) => log("error", source, message, detail);

/** Newest first, with repeated diagnostic lines collapsed for display. */
export function readLog(options: { level?: LogLevel; limit?: number } = {}): LogEntry[] {
  const limit = Math.max(1, Math.min(MAX_ENTRIES, options.limit ?? MAX_ENTRIES));
  const rows = (
    options.level
      ? getDb()
          .prepare("SELECT id, at, level, source, message, detail, cost_json FROM activity_events WHERE level = ? ORDER BY id DESC LIMIT ?")
          .all(options.level, limit)
      : getDb().prepare("SELECT id, at, level, source, message, detail, cost_json FROM activity_events ORDER BY id DESC LIMIT ?").all(limit)
  ) as EventRow[];
  const entries: LogEntry[] = [];
  for (const row of rows.reverse()) {
    const entry = decode(row);
    if (!entry.cost) {
      const recent = entries
        .slice(-REPEAT_LOOKBACK)
        .reverse()
        .find(
          (candidate) =>
            !candidate.cost &&
            candidate.level === entry.level &&
            candidate.source === entry.source &&
            candidate.message === entry.message &&
            candidate.detail === entry.detail &&
            Date.parse(entry.at) - Date.parse(candidate.last_at || candidate.at) < REPEAT_WINDOW_MS,
        );
      if (recent) {
        recent.count = (recent.count || 1) + 1;
        recent.last_at = entry.at;
        continue;
      }
    }
    entries.push(entry);
  }
  return entries.reverse();
}

/** Cost history is not bounded by the diagnostic display window; `since` (an ISO time) keeps only events at or after it. */
export function readCostEvents(options: { since?: string } = {}): LogEntry[] {
  const rows = (
    options.since
      ? getDb()
          .prepare(
            "SELECT id, at, level, source, message, detail, cost_json FROM activity_events WHERE cost_json IS NOT NULL AND at >= ? ORDER BY id DESC",
          )
          .all(options.since)
      : getDb()
          .prepare(
            "SELECT id, at, level, source, message, detail, cost_json FROM activity_events WHERE cost_json IS NOT NULL ORDER BY id DESC",
          )
          .all()
  ) as EventRow[];
  return rows.map(decode);
}

/** The film agent's changing calls a project keeps for its Activity panel; older ones are dropped. */
export const AGENT_ACTIVITY_KEEP = 500;

/** What a call names. `unknown` is only in calls recorded before subjects had a kind. */
export type SubjectKind =
  | "shot"
  | "scene"
  | "asset"
  | "file"
  | "composition"
  | "item"
  | "cue"
  | "clip"
  | "cut"
  | "note"
  | "job"
  | "batch"
  | "catalog_item"
  | "unknown";

/**
 * What a call was about, read when it was made: one thing, by the shot, scene
 * or asset `id` or the project-relative `path` it has, or `count` of a kind.
 */
export interface CallSubject {
  kind: SubjectKind;
  id?: string;
  path?: string;
  /** The shot, scene or asset whose folder holds `path`. */
  owner?: { kind: "shot" | "scene" | "asset"; id: string };
  count?: number;
  /** An `unknown` subject, as the call wrote it. */
  name?: string;
}

export interface AgentCall {
  at: string;
  op: string;
  ok: boolean;
  /** The refusal's code when the call did not succeed. */
  code?: string;
  subject?: CallSubject;
  /** A dry run or a plan, which changed nothing. */
  check?: boolean;
  /** The caller's own name (`x-valryn-client`), else its user agent. */
  client?: string;
  /** Whether the caller named itself. */
  named?: boolean;
}

/**
 * Record one call the film agent made that changes something, under its
 * project. Only the op's name, outcome, subject and whether it was a dry run
 * are kept, never its input, so nothing a caller sent (a key, a prompt) lands
 * in the log.
 */
export function logAgentCall(projectId: string, call: Omit<AgentCall, "at">, db = getDb()): void {
  try {
    if (!db.prepare("SELECT 1 FROM project_roots WHERE project_id = ?").get(projectId)) return;
    db.prepare(
      `INSERT INTO activity_events (at, level, source, message, detail, project_id)
      VALUES (?, ?, 'agent', ?, ?, ?)`,
    ).run(
      new Date().toISOString(),
      call.ok ? "info" : "warn",
      call.op,
      JSON.stringify({ ok: call.ok, code: call.code, subject: call.subject, check: call.check, client: call.client, named: call.named }),
      projectId,
    );
    db.prepare(
      `DELETE FROM activity_events WHERE source = 'agent' AND project_id = ? AND id <= (
      SELECT id FROM activity_events WHERE source = 'agent' AND project_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    ).run(projectId, projectId, AGENT_ACTIVITY_KEEP);
  } catch (error) {
    console.error("Could not record the agent's call:", error);
  }
}

/** The counts older calls recorded as English text, such as `3 shots`. */
const OLD_COUNT = /^(\d+) (shots|scenes|assets|media|job|batch)$/;
const OLD_COUNT_KINDS: Record<string, SubjectKind> = {
  shots: "shot",
  scenes: "scene",
  assets: "asset",
  media: "file",
  job: "job",
  batch: "batch",
};

/** A stored subject; older calls kept a string, the id, path or count the call named. */
function storedSubject(subject: unknown): CallSubject | undefined {
  if (subject && typeof subject === "object" && typeof (subject as CallSubject).kind === "string") return subject as CallSubject;
  if (typeof subject !== "string" || !subject) return undefined;
  const count = OLD_COUNT.exec(subject);
  return count ? { kind: OLD_COUNT_KINDS[count[2]], count: Number(count[1]) } : { kind: "unknown", name: subject };
}

/** A project's agent calls, newest first. */
export function readAgentCalls(projectId: string, limit = 100, db = getDb()): AgentCall[] {
  const rows = db
    .prepare(
      `SELECT at, message, detail FROM activity_events
    WHERE source = 'agent' AND project_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(projectId, limit) as Array<{ at: string; message: string; detail: string | null }>;
  return rows.map((row) => {
    let detail: Partial<AgentCall> = {};
    try {
      detail = JSON.parse(row.detail || "{}");
    } catch {
      /* An unreadable row still names its op. */
    }
    const subject = storedSubject(detail.subject);
    return {
      at: row.at,
      op: row.message,
      ok: detail.ok !== false,
      ...(detail.code ? { code: detail.code } : {}),
      ...(subject ? { subject } : {}),
      ...(detail.check ? { check: true } : {}),
      ...(detail.client ? { client: detail.client } : {}),
      ...(detail.named ? { named: true } : {}),
    };
  });
}

/** Clear diagnostic activity only; job costs remain part of the durable ledger. */
export function clearLog(): void {
  getDb().prepare("DELETE FROM activity_events WHERE cost_json IS NULL").run();
}
