import { z } from "zod";
import { getDb } from "../db/connection";
import { setSetting } from "../db/accessors/settings";
import { redactProviderMessage, redactSecrets } from "../providers/redact";
import { logAgentCall, type CallSubject } from "../logs";
import type Database from "better-sqlite3";
import type { ScannedProject } from "../project-fs/scan";
import { callSubject, countSubject, isDryRun } from "./call-subject";
import { resolveProject, type Op, type OpProject } from "./define";
import { findOp, OPS } from "./registry";
import { recordOpTiming } from "./timing";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Error data can quote provider text too, so its strings are redacted like the message. */
function redactData(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return data;
  return JSON.parse(JSON.stringify(data), (_key, value) => (typeof value === "string" ? redactSecrets(value) : value));
}

/*
  The one binding of the op layer: Valryn's HTTP API, which the app and the
  film agent both call. Every op path contains /ops/: studio ops at
  /api/ops/<op>, project ops at /api/projects/<project>/ops/<op>; the guide
  is /api/guide. An op is POSTed with its input as JSON and answers
  `{ ok: true, result }`, or `{ ok: false, error: { code, message } }` with an
  HTTP status. GET /api/ops indexes the ops and GET /api/ops/<op> describes
  one, so the API documents itself.
*/

/** Every op lives under /api: studio ops at /api/ops/<op>, project ops at /api/projects/<project>/ops/<op>. */
export const API_BASE = "/api";

type Failure = { status: number; code: string; message: string; data?: Record<string, unknown> };

const CODES: Record<number, string> = {
  400: "refused",
  402: "budget",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  415: "unsupported_media_type",
};

/** A JSON answer that names its charset, so a client never decodes it as anything but UTF-8. */
export function apiJson(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { ...init, headers: { ...init.headers, "content-type": "application/json; charset=utf-8" } });
}

function fail({ status, code, message, data }: Failure): Response {
  return apiJson({ ok: false, error: { code, message, ...(data ? { data } : {}) } }, { status });
}

/** An op's path: studio ops at /ops/<name>, project ops under the project. */
export function opPath(op: Op): string {
  return op.scope === "studio" ? `${API_BASE}/ops/${op.name}` : `${API_BASE}/projects/{project}/ops/${op.name}`;
}

function inputSchema(op: Op) {
  return z.toJSONSchema(z.object(op.input), { io: "input", unrepresentable: "any" });
}

/** One op as the index lists it; with `schema`, its input as JSON Schema too. */
export function describeOp(op: Op, schema = false) {
  return {
    name: op.name,
    scope: op.scope,
    kind: op.kind,
    method: "POST",
    path: opPath(op),
    description: op.description,
    ...(schema ? { input: inputSchema(op) } : {}),
  };
}

export function apiIndex() {
  return {
    name: "Valryn Studio API",
    version: 1,
    index: `${API_BASE}/ops`,
    guide: `${API_BASE}/guide`,
    calling:
      "POST the op's input as a JSON object (Content-Type: application/json) to its path; {project} is the project id from valryn.json or its registered folder path, URL-encoded. GET an op's path without {project} (/api/ops/<name>) for its input schema. Send your name in an x-valryn-client header (claude-code/2.1): Activity and Settings show the user who called.",
    answers: '{ "ok": true, "result": ... } or { "ok": false, "error": { "code", "message" } } with an HTTP status.',
    ops: OPS.map((op) => describeOp(op)),
  };
}

/** How stale "last seen" may get before an unchanged caller is written again. */
const CLIENT_SEEN_REFRESH_MS = 60_000;
let lastClient: { db: unknown; label: string; at: number } | null = null;

/**
 * Who calls the API from outside the browser, for Settings. A browser's own
 * requests are the app. Written when the caller changes or once a minute, not
 * on every call: an agent polling wait_for_jobs made two SQLite writes a poll.
 */
function recordClient(request: Request) {
  if (request.headers.get("sec-fetch-mode")) return;
  const label = (request.headers.get("x-valryn-client") || request.headers.get("user-agent") || "unknown").slice(0, 100);
  try {
    const db = getDb();
    const now = Date.now();
    if (lastClient && lastClient.db === db && lastClient.label === label && now - lastClient.at < CLIENT_SEEN_REFRESH_MS) return;
    setSetting("agent_last_client", label, db);
    setSetting("agent_last_seen_at", new Date(now).toISOString(), db);
    lastClient = { db, label, at: now };
  } catch {
    /* A label is never worth failing the call. */
  }
}

/** What Activity keeps of a call: from outside the browser, to an op that can change a project. */
interface RecordedCall {
  subject?: CallSubject;
  check?: true;
  client?: string;
  named?: true;
}

/** What a call was about, read before its op runs; null for a call Activity does not list. */
async function agentCall(
  request: Request,
  op: Op,
  project: OpProject,
  scan: ScannedProject | null,
  input: unknown,
  db: Database.Database,
): Promise<RecordedCall | null> {
  if (request.headers.get("sec-fetch-mode") || op.kind === "read") return null;
  const subject = scan
    ? await callSubject(op.name, input, { projectId: project.id, root: project.root, scan, db })
    : countSubject(op.name, input);
  const name = request.headers.get("x-valryn-client");
  return {
    ...(subject ? { subject } : {}),
    ...(isDryRun(input) ? { check: true } : {}),
    client: (name || request.headers.get("user-agent") || "").slice(0, 100) || undefined,
    ...(name ? { named: true } : {}),
  };
}

/**
 * Run one op for a request. `projectKey` is the URL's {project} for a project
 * op, and null on the studio path.
 */
export async function runOpRequest(request: Request, name: string, projectKey: string | null): Promise<Response> {
  const op = findOp(name);
  if (!op) return fail({ status: 404, code: "not_found", message: `No op named ${name}. GET ${API_BASE}/ops lists them.` });
  if (op.scope === "project" && projectKey === null) {
    return fail({
      status: 404,
      code: "not_found",
      message: `${name} acts on a project: POST it to ${API_BASE}/projects/{project}/ops/${name}.`,
    });
  }
  // A studio op that takes an optional project answers on the project path too, for that project.
  const projectInput = op.scope === "studio" && "project" in op.input;
  if (op.scope === "studio" && projectKey !== null && !projectInput) {
    return fail({ status: 404, code: "not_found", message: `${name} acts on the studio: POST it to ${API_BASE}/ops/${name}.` });
  }
  recordClient(request);
  // Op inputs are small JSON; a huge body is refused before it is buffered in full.
  const declared = Number(request.headers.get("content-length"));
  if (declared > MAX_BODY_BYTES) return fail({ status: 413, code: "invalid_input", message: `The body is over ${MAX_BODY_BYTES} bytes.` });
  const text = await request.text().catch(() => "");
  // A character can be up to four bytes: the cap is on bytes, as Content-Length is.
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES)
    return fail({ status: 413, code: "invalid_input", message: `The body is over ${MAX_BODY_BYTES} bytes.` });
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return fail({ status: 400, code: "invalid_input", message: "The body is not valid JSON." });
    }
  }
  if (projectInput && projectKey !== null && body && typeof body === "object" && !Array.isArray(body)) {
    const named = (body as { project?: unknown }).project;
    if (named !== undefined && named !== projectKey) {
      return fail({
        status: 400,
        code: "invalid_input",
        message: `project: the path names ${projectKey}; leave project out of the body or POST to ${API_BASE}/ops/${name}.`,
      });
    }
    body = { ...body, project: projectKey };
  }
  // Unknown fields are refused, not dropped, so a misnamed field never reports success while doing nothing.
  const parsed = z
    .object(op.input)
    .strict()
    .safeParse(body ?? {});
  if (!parsed.success) {
    const { issues } = parsed.error;
    // A misnamed field is named first, even when a required field it stood for is also missing (zod lists that first).
    const unknown = issues.find((issue) => issue.code === "unrecognized_keys");
    const given = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const missing = Object.keys(op.input).filter(
      (key) => given[key] === undefined && issues.some((issue) => issue.path.length === 1 && issue.path[0] === key),
    );
    if (unknown) {
      const instead = missing.length ? ` ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required.` : "";
      const owners = [...new Set(unknown.keys.flatMap((key) => (op.elsewhere?.[key] ? [op.elsewhere[key]] : [])))];
      const elsewhere = owners
        .map((owner) => ` ${unknown.keys.filter((key) => op.elsewhere?.[key] === owner).join(", ")}: use ${owner}.`)
        .join("");
      return fail({
        status: 400,
        code: "invalid_input",
        message: `${name} takes no ${unknown.keys.join(", ")}.${elsewhere} It takes: ${Object.keys(op.input).join(", ")}.${instead}`,
      });
    }
    if (missing.length)
      return fail({
        status: 400,
        code: "invalid_input",
        message: `${name} needs ${missing.join(", ")}. It takes: ${Object.keys(op.input).join(", ")}.`,
      });
    const issue = issues[0];
    return fail({ status: 400, code: "invalid_input", message: `${issue.path.join(".") || "input"}: ${issue.message}` });
  }
  let projectId: string | undefined;
  let call: RecordedCall | null = null;
  const started = performance.now();
  // The app's own page sends sec-fetch-mode; the film agent's shell does not.
  const timed = (ok: boolean, code?: string) =>
    void recordOpTiming({
      op: op.name,
      ...(projectId ? { project: projectId } : {}),
      ms: Math.round(performance.now() - started),
      ok,
      ...(code ? { code } : {}),
      caller: request.headers.get("sec-fetch-mode") ? "app" : "agent",
    });
  try {
    const db = getDb();
    let result: unknown;
    if (op.scope === "studio") {
      result = await op.run(parsed.data as never, { db, signal: request.signal });
    } else {
      const { project, scan } = await resolveProject(projectKey!, db, { folderOptional: op.folderOptional });
      projectId = project.id;
      call = await agentCall(request, op, project, scan, parsed.data, db);
      result = await op.run(parsed.data as never, { db, signal: request.signal, project, ...(op.kind === "read" && scan ? { scan } : {}) });
    }
    if (call && projectId) logAgentCall(projectId, { op: op.name, ok: true, ...call });
    timed(true);
    return apiJson({ ok: true, result: result ?? null });
  } catch (error) {
    // A refusal carries its status (src/server/errors.ts); anything else is an unexpected failure.
    const raw = Number((error as { status?: number })?.status);
    const status = raw >= 400 && raw < 600 ? raw : 500;
    const code = CODES[status] ?? (status >= 500 ? "failed" : "refused");
    if (call && projectId) logAgentCall(projectId, { op: op.name, ok: false, code, ...call });
    timed(false, code);
    return fail({
      status,
      code,
      message: redactProviderMessage((error as Error)?.message) || "The op failed.",
      data: redactData((error as { data?: Record<string, unknown> })?.data),
    });
  }
}
