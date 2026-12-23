import fs from "fs";
import path from "path";
import { downloadToFile } from "../media/download";

/*
  RunningHub's task API (runninghub.ai). A task is one ComfyUI graph run on one
  of their GPUs: `create` takes the whole API-format graph as `workflow`, which
  overrides the workflow named by `workflowId` (still required, and any
  workflow the key can open will do). Inputs are uploaded first and the graph
  names them by the file name the upload returns.

  Validation errors come back from `create` before anything runs, and a task
  that fails is not billed. A submit refused because every slot of the plan is
  busy (TASK_QUEUE_MAXED) is not queued there: the caller tries again later.

  The key is sent only to RUNNINGHUB_ORIGIN, as a bearer header and, because
  the task endpoints read it from the body, as `apiKey`. Output files live on a
  public CDN and are fetched with no credentials.
*/

export const RUNNINGHUB_ORIGIN = "https://www.runninghub.ai";

/** `default` is the 24 GB tier, `plus` 48 GB at twice the rate. */
export type RunningHubInstance = "default" | "plus";

export interface RunningHubFile {
  url: string;
  nodeId: string | null;
  fileType: string | null;
}

export type RunningHubTaskState =
  | { status: "queued" | "running" }
  | { status: "completed"; files: RunningHubFile[]; credits: number | null; coins?: number | null; seconds: number | null }
  | { status: "failed"; error: string };

export interface RunningHubAccount {
  credits: number | null;
  /** What is left of an older coin balance, which tasks settle from first. */
  coins: number | null;
  runningTasks: number | null;
}

/**
 * A request whose answer never came: RunningHub may or may not have acted on
 * it. For `create` that means a task may be running and billing, and there is
 * no way to look it up by our id, so it is never simply sent again.
 */
export function isUnanswered(error: unknown): boolean {
  return Boolean((error as { unanswered?: boolean } | null)?.unanswered);
}
const unanswered = (message: string) => Object.assign(new Error(message), { unanswered: true });

/** Every slot of the plan is busy; RunningHub kept nothing. */
export class RunningHubQueueFull extends Error {
  constructor() {
    super("Every RunningHub slot is busy.");
    this.name = "RunningHubQueueFull";
  }
}

const CODE_OK = 0;
const CODE_RUNNING = 804;
const CODE_FAILED = 805;
const CODE_QUEUED = 813;
const CODE_QUEUE_MAXED = 421;
const CODE_CANCEL_NOT_ALLOWED = 817;

const numberOrNull = (value: unknown): number | null => {
  const n = Number(value);
  return value === null || value === undefined || value === "" || !Number.isFinite(n) ? null : n;
};

export class RunningHubClient {
  constructor(private readonly apiKey: string) {
    if (!apiKey.trim()) throw new Error("RunningHub API key is not configured.");
  }

  /** Provider text can echo the request; the key never leaves in an error. */
  private redact(text: string): string {
    return text.split(this.apiKey).join("[redacted]");
  }

  private async post(
    pathname: string,
    body: Record<string, unknown>,
    keyField = "apiKey",
  ): Promise<{ code: number; msg: string; data: any }> {
    let res: Response;
    try {
      res = await fetch(RUNNINGHUB_ORIGIN + pathname, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ [keyField]: this.apiKey, ...body }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error: any) {
      throw unanswered(this.redact(`RunningHub did not answer: ${error?.message ?? error}`));
    }
    let text: string;
    try {
      text = await res.text();
    } catch (error: any) {
      throw unanswered(this.redact(`RunningHub's answer was cut off: ${error?.message ?? error}`));
    }
    if (res.status >= 500) throw unanswered(this.redact(`RunningHub returned HTTP ${res.status}: ${text.slice(0, 300)}`));
    if (!res.ok)
      throw Object.assign(new Error(this.redact(`RunningHub returned HTTP ${res.status}: ${text.slice(0, 300)}`)), { status: res.status });
    try {
      const json = JSON.parse(text);
      return { code: Number(json.code), msg: String(json.msg ?? ""), data: json.data };
    } catch {
      throw unanswered(this.redact(`RunningHub returned invalid JSON: ${text.slice(0, 200)}`));
    }
  }

  /** Credits left and tasks running. Free: it runs nothing. */
  async account(): Promise<RunningHubAccount> {
    const r = await this.post("/uc/openapi/accountStatus", {}, "apikey");
    if (r.code !== CODE_OK) throw new Error(this.redact(`RunningHub refused the key: ${r.msg || r.code}`));
    return {
      credits: numberOrNull(r.data?.remainPoint),
      coins: numberOrNull(r.data?.remainCoins),
      runningTasks: numberOrNull(r.data?.currentTaskCounts),
    };
  }

  /** Upload one input file; returns the name a graph's loader uses for it. */
  async upload(filePath: string): Promise<string> {
    const form = new FormData();
    form.append("apiKey", this.apiKey);
    form.append("fileType", "input");
    // Streamed from disk: a reference video can be hundreds of megabytes.
    form.append("file", await fs.openAsBlob(filePath), path.basename(filePath));
    let res: Response;
    try {
      res = await fetch(RUNNINGHUB_ORIGIN + "/task/openapi/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(10 * 60_000),
      });
    } catch (error: any) {
      throw new Error(this.redact(`RunningHub upload did not answer: ${error?.message ?? error}`));
    }
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(this.redact(`RunningHub upload returned HTTP ${res.status}: ${text.slice(0, 200)}`));
    }
    if (!res.ok || Number(json.code) !== CODE_OK || typeof json.data?.fileName !== "string") {
      throw new Error(this.redact(`RunningHub refused the upload of ${path.basename(filePath)}: ${json.msg || res.status}`));
    }
    return json.data.fileName;
  }

  /** Start a task. Throws RunningHubQueueFull when every slot is busy. */
  async create(graph: Record<string, any>, opts: { workflowId: string; instanceType: RunningHubInstance }): Promise<string> {
    const r = await this.post("/task/openapi/create", {
      workflowId: opts.workflowId,
      workflow: JSON.stringify(graph),
      instanceType: opts.instanceType,
      addMetadata: false,
    });
    if (r.code === CODE_QUEUE_MAXED) throw new RunningHubQueueFull();
    if (r.code !== CODE_OK || !r.data?.taskId) {
      const detail = r.data ? JSON.stringify(r.data).slice(0, 800) : "";
      throw new Error(this.redact(`RunningHub rejected the graph: ${r.msg || r.code}${detail ? ` ${detail}` : ""}`));
    }
    return String(r.data.taskId);
  }

  /** Where a task stands, with its files and measured cost once it is done. */
  async state(taskId: string): Promise<RunningHubTaskState> {
    const r = await this.post("/task/openapi/outputs", { taskId });
    if (r.code === CODE_QUEUED) return { status: "queued" };
    if (r.code === CODE_RUNNING) return { status: "running" };
    if (r.code === CODE_FAILED)
      return { status: "failed", error: this.redact(failureText(r.data?.failedReason) || r.msg || "RunningHub task failed.") };
    if (r.code === CODE_OK && Array.isArray(r.data)) {
      const files: RunningHubFile[] = r.data
        .filter((f: any) => typeof f?.fileUrl === "string")
        .map((f: any) => ({ url: f.fileUrl, nodeId: f.nodeId != null ? String(f.nodeId) : null, fileType: f.fileType ?? null }));
      // Every file carries the task's totals; the first one is read. Tasks
      // settle in credits (`chargedPoint`), or in coins (`consumeCoins`) while an older
      // balance lasts; `taskCostTime` now reads 0, which says nothing.
      const seconds = numberOrNull(r.data[0]?.taskCostTime);
      return {
        status: "completed",
        files,
        credits: numberOrNull(r.data[0]?.chargedPoint),
        coins: numberOrNull(r.data[0]?.consumeCoins),
        seconds: seconds ? seconds : null,
      };
    }
    throw new Error(this.redact(`RunningHub could not report task ${taskId}: ${r.msg || r.code}`));
  }

  /** Stop a queued or running task. A task already finished is left as it is. */
  async cancel(taskId: string): Promise<void> {
    const r = await this.post("/task/openapi/cancel", { taskId });
    if (r.code !== CODE_OK && r.code !== CODE_CANCEL_NOT_ALLOWED) {
      throw new Error(this.redact(`RunningHub did not cancel task ${taskId}: ${r.msg || r.code}`));
    }
  }

  /** Fetch an output file. The CDN link is public, so no credentials are sent. */
  async download(url: string, destination: string, signal?: AbortSignal): Promise<void> {
    if (!/^https:\/\//i.test(url)) throw new Error("RunningHub returned an output link that is not HTTPS.");
    await downloadToFile(url, destination, { signal });
  }
}

/** ComfyUI's exception, as RunningHub relays it, in one line. */
function failureText(reason: unknown): string {
  if (!reason) return "";
  if (typeof reason === "string") return reason.slice(0, 800);
  const r = reason as Record<string, unknown>;
  const where = [r.node_name ?? r.node_type, r.node_id ? `#${r.node_id}` : ""].filter(Boolean).join(" ");
  const message = r.exception_message ?? r.message ?? JSON.stringify(reason);
  return `${where ? `${where}: ` : ""}${String(message)}`.slice(0, 800);
}
