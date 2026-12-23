import fs from "fs";
import http from "http";
import https from "https";
import { downloadToFile } from "../media/download";
import { assertBackendUrl, modalAuthHeaders, modalControlPlaneOrigin, type ComfyClientOptions } from "../comfy/client";

export type ModalJobState = {
  status: "pending" | "running" | "completed" | "failed" | "canceled";
  progress?: number;
  message?: string;
  error?: string;
  updated_at?: string;
  attempt?: number;
  /** `gpu` is the device the attempt ran on; absent on attempts recorded before GPUs were reported. */
  gpu_attempts?: Array<{ attempt: number; gpu_seconds: number; complete: boolean; gpu?: string }>;
  /** Container warm-ups this job caused, one per cold attempt. */
  boots?: Array<{ attempt: number; boot_seconds: number; gpu?: string | null }>;
  call_id?: string;
  result?: { outputs: Record<string, any> };
};

function controlPlaneUrl(backendUrl: string): string {
  const origin = modalControlPlaneOrigin(backendUrl);
  if (origin) return origin;
  if (!new URL(backendUrl).hostname.endsWith(".modal.run")) throw new Error("Durable Modal jobs require a modal.run backend.");
  throw new Error("Modal backend URL must identify the deployed valryn-studio app.");
}

/** A job's state is a few KB; this only bounds a reply that is not one. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024;

export class ModalJobClient {
  private readonly proxyUrl: string;
  private readonly options: ComfyClientOptions;

  constructor(proxyUrl: string, options: ComfyClientOptions) {
    assertBackendUrl(proxyUrl, true);
    this.proxyUrl = proxyUrl;
    this.options = options;
  }

  /** One control-plane call. `body` is JSON text, or chunks written in order after their total length is known. */
  private async request(pathname: string, method: "GET" | "POST" | "DELETE", body?: unknown | StreamedBody): Promise<any> {
    const url = new URL(controlPlaneUrl(this.proxyUrl));
    url.pathname = pathname;
    const streamed = body instanceof StreamedBody ? body : null;
    const payload = body === undefined || streamed ? null : JSON.stringify(body);
    const length = streamed ? streamed.length : payload ? Buffer.byteLength(payload) : 0;
    return new Promise((resolve, reject) => {
      const transport = url.protocol === "https:" ? https : http;
      const req = transport.request(url, {
        method,
        headers: {
          ...modalAuthHeaders(this.options),
          ...(streamed || payload ? { "Content-Type": "application/json", "Content-Length": String(length) } : {}),
        },
        timeout: pathname === "/jobs" ? 15 * 60_000 : 30_000,
      }, (res) => {
        // Decoded once, whole: a character split across two chunks would not survive being decoded in halves.
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk) => {
          chunks.push(Buffer.from(chunk));
          size += chunk.length;
          if (size > MAX_REPLY_BYTES) req.destroy(new Error("Modal control plane answered with more than 16 MB."));
        });
        res.on("end", () => {
          const data = Buffer.concat(chunks).toString("utf8");
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(Object.assign(new Error(`Modal control plane returned HTTP ${res.statusCode}: ${data.slice(0, 500)}`), { status: res.statusCode }));
            return;
          }
          try { resolve(JSON.parse(data)); }
          catch { reject(new Error("Modal control plane returned invalid JSON.")); }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error("Modal control plane timed out.")));
      if (streamed) streamed.writeTo(req).catch((error) => req.destroy(error));
      else if (payload) req.end(payload); else req.end();
    });
  }

  /**
   * Start a job. Each input is base64-encoded from disk as it is sent, so a
   * 256 MiB upload is never held in memory whole.
   */
  async submit(jobId: string, graph: Record<string, any>, inputs: Map<string, string>): Promise<string> {
    const files: Array<{ name: string; path: string; size: number }> = [];
    let total = 0;
    for (const [logicalName, filePath] of inputs) {
      const stat = await fs.promises.stat(filePath);
      total += stat.size;
      if (total > 256 * 1024 * 1024) throw new Error("Modal job inputs exceed the 256 MiB limit.");
      files.push({ name: logicalName, path: filePath, size: stat.size });
    }
    const parts: Array<string | { path: string; size: number }> = [`{"job_id":${JSON.stringify(jobId)},"graph":${JSON.stringify(graph)},"inputs":{`];
    files.forEach((file, index) => {
      parts.push(`${index ? "," : ""}${JSON.stringify(file.name)}:"`, { path: file.path, size: file.size }, '"');
    });
    parts.push("}}");
    const result = await this.request("/jobs", "POST", new StreamedBody(parts));
    if (!result || typeof result.call_id !== "string") throw new Error("Modal did not return a Function call id.");
    return result.call_id;
  }

  status(jobId: string): Promise<ModalJobState> {
    return this.request(`/jobs/${encodeURIComponent(jobId)}`, "GET");
  }

  async cancel(jobId: string, callId: string): Promise<void> {
    await this.request(`/jobs/${encodeURIComponent(jobId)}/cancel`, "POST", { call_id: callId });
  }

  /** Remove Modal's copy of a finished job's outputs. Call only after local ingest. */
  async release(jobId: string): Promise<void> {
    await this.request(`/jobs/${encodeURIComponent(jobId)}`, "DELETE");
  }

  async download(jobId: string, filename: string, destination: string, signal?: AbortSignal): Promise<void> {
    const url = new URL(controlPlaneUrl(this.proxyUrl));
    url.pathname = `/jobs/${encodeURIComponent(jobId)}/outputs/${encodeURIComponent(filename)}`;
    await downloadToFile(url.toString(), destination, {
      headers: modalAuthHeaders(this.options),
      signal,
    });
  }
}

/** A JSON body of text and files, each file sent as base64 read from disk. */
class StreamedBody {
  readonly length: number;
  constructor(private readonly parts: Array<string | { path: string; size: number }>) {
    this.length = parts.reduce((sum, part) => sum + (typeof part === "string" ? Buffer.byteLength(part) : 4 * Math.ceil(part.size / 3)), 0);
  }

  async writeTo(sink: http.ClientRequest): Promise<void> {
    const write = (chunk: string | Buffer) => new Promise<void>((resolve, reject) => {
      sink.write(chunk, (error) => (error ? reject(error) : resolve()));
    });
    for (const part of this.parts) {
      if (typeof part === "string") { await write(part); continue; }
      // Base64 of whole 3-byte groups only, so the pieces join into one encoding.
      let carry: Buffer = Buffer.alloc(0);
      for await (const chunk of fs.createReadStream(part.path, { highWaterMark: 3 * 64 * 1024 })) {
        const bytes = carry.length ? Buffer.concat([carry, chunk as Buffer]) : chunk as Buffer;
        const whole = bytes.length - (bytes.length % 3);
        if (whole) await write(bytes.subarray(0, whole).toString("base64"));
        carry = bytes.subarray(whole);
      }
      if (carry.length) await write(carry.toString("base64"));
    }
    sink.end();
  }
}

export const modalControlPlaneUrlForTest = controlPlaneUrl;
