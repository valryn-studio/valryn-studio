import { downloadToFile } from "../media/download";
import WebSocket from "ws";
import http from "http";
import https from "https";
import fs from "fs";
import { Readable } from "stream";
import { logWarn } from "../logs";

export interface ComfySystemStats {
  system: {
    os: string;
    ram_total: number;
    ram_free: number;
    comfyui_version: string;
    python_version: string;
    pytorch_version: string;
  };
  devices: Array<{
    name: string;
    type: string;
    index: number;
    vram_total: number;
    vram_free: number;
  }>;
}

export interface ComfyClientOptions {
  headers?: Record<string, string>;
  modalTokenId?: string | null;
  modalTokenSecret?: string | null;
  /** Override the per-request timeout. See DEFAULT_TIMEOUT_MS. */
  requestTimeoutMs?: number;
}

/**
 * A local ComfyUI answers immediately or not at all, so a short timeout is a
 * useful failure signal.
 *
 * A scaled-to-zero Modal container does not: the first request blocks for the
 * entire cold start — container schedule, image pull, CUDA init, ComfyUI boot —
 * which measured 39s here and is allowed up to the class's 20-minute
 * startup_timeout. Applying the local timeout to it turned every cold start
 * into "request to /object_info timed out" while the container was still
 * booting normally, and the retry then woke it again.
 */
const DEFAULT_TIMEOUT_MS = 8_000;
const COLD_START_TIMEOUT_MS = 15 * 60_000;

/** True when credentials are present but of the CLI kind, which cannot work here. */
export function isModalApiToken(tokenId?: string | null): boolean {
  return typeof tokenId === "string" && tokenId.startsWith("ak-");
}

export const MODAL_TOKEN_KIND_HINT =
  "These are Modal API tokens (ak-/as-), which authenticate the CLI, not HTTP endpoints. " +
  "Mint a proxy token (wk-/ws-) with `modal workspace proxy-tokens create` and paste that pair instead.";

/**
 * Modal proxy auth: two headers, no bearer.
 *
 * Exported so the client and the preflight status probe cannot drift into
 * sending different things — they previously sent two *different* invented
 * `Authorization: Bearer` values, one wrapping the raw secret and one wrapping
 * base64(id:secret). Both were ignored by Modal and worked only because the
 * Modal-Key / Modal-Secret pair alongside them is what actually authenticates.
 */
export function modalAuthHeaders(options?: ComfyClientOptions): Record<string, string> {
  if (!options?.modalTokenId || !options?.modalTokenSecret) return {};
  return {
    "Modal-Key": options.modalTokenId,
    "Modal-Secret": options.modalTokenSecret,
  };
}

export function assertBackendUrl(url: string, carriesModalCredentials = false): void {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Backend URL must be HTTP(S) without embedded credentials.');
  }
  if (carriesModalCredentials && (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.modal.run'))) {
    throw new Error('Modal credentials may only be sent to an HTTPS modal.run endpoint.');
  }
}

/**
 * The origin of the CPU job-control service beside a Modal deployment, or null
 * for an address that is not this app on Modal. Modal names a web endpoint
 * `<workspace>--<app>-<function>.modal.run`, so the function is rewritten and
 * the workspace left alone. Every caller reaches the control plane through here.
 */
export function modalControlPlaneOrigin(backendUrl: string): string | null {
  let url: URL;
  try { url = new URL(backendUrl); } catch { return null; }
  // Modal credentials go only to HTTPS *.modal.run.
  if (url.protocol !== "https:" || !url.hostname.endsWith(".modal.run") || !/--valryn-studio-/i.test(url.hostname)) return null;
  url.hostname = url.hostname.replace(/--valryn-studio-[^.]+/i, "--valryn-studio-job-control");
  return url.origin;
}

export class ComfyClient {
  private url: string;
  private options: ComfyClientOptions;

  constructor(url: string, options: ComfyClientOptions = {}) {
    assertBackendUrl(url, !!(options.modalTokenId || options.modalTokenSecret));
    this.url = url.replace(/\/+$/, "");
    this.options = options;
  }

  /** True when this backend can be asleep and therefore slow to first byte. */
  private canColdStart(): boolean {
    return this.url.includes("modal.run") || Boolean(this.options.modalTokenId);
  }

  private defaultTimeoutMs(): number {
    return (
      this.options.requestTimeoutMs ??
      (this.canColdStart() ? COLD_START_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
    );
  }

  private getBaseHeaders(): Record<string, string> {
    return {
      ...(this.options.headers || {}),
      ...modalAuthHeaders(this.options),
    };
  }

  private request(path: string, options: { method?: string; body?: any; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      try {
        const fullUrl = new URL(this.url + path);
        const isHttps = fullUrl.protocol === "https:";
        const client = isHttps ? https : http;

        const payload = options.body ? (typeof options.body === "string" ? options.body : JSON.stringify(options.body)) : null;

        const headers: Record<string, string> = {
          ...this.getBaseHeaders(),
          ...options.headers,
        };

        if (payload && !headers["Content-Type"]) {
          headers["Content-Type"] = "application/json";
        }

        /*
          Set Content-Length explicitly. Without it Node falls back to
          `Transfer-Encoding: chunked`, which Modal's proxy rejects outright:

            ValueError('chunked can not be set if "Transfer-Encoding: chunked"
            header is set')

          Local ComfyUI accepts chunked happily, so every POST worked locally
          and every POST to Modal failed — the app had never once submitted a
          graph to the cloud backend.
        */
        if (payload) {
          headers["Content-Length"] = String(Buffer.byteLength(payload));
        }

        const req = client.request(
          fullUrl,
          {
            method: options.method || "GET",
            headers,
            timeout: options.timeoutMs || this.defaultTimeoutMs(),
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => {
              if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                try {
                  resolve(JSON.parse(data));
                } catch {
                  resolve(data);
                }
              } else {
                /*
                  The body is the interesting part and it comes from whatever
                  answered, not from us. Modal's edge says "modal-http: invalid
                  function call" when no such function is deployed; ComfyUI
                  returns node errors as JSON. Both are worth keeping verbatim.
                */
                logWarn(
                  this.url.includes("modal.run") ? "modal" : "comfy",
                  `HTTP ${res.statusCode} on ${path}`,
                  data.slice(0, 500) || undefined
                );
                reject(new Error(`ComfyUI HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
              }
            });
          }
        );

        req.on("error", (err) => reject(err));
        req.on("timeout", () => {
          req.destroy();
          reject(new Error(`ComfyUI request to ${path} timed out`));
        });

        if (payload) {
          req.write(payload);
        }
        req.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  /** ws:// or wss:// endpoint for progress events, matching the HTTP scheme. */
  websocketUrl(clientId: string): string {
    const base = new URL(this.url);
    base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/ws`;
    base.searchParams.set("clientId", clientId);
    // Credentials deliberately stay out of the query string: a URL is logged by
    // every proxy and access log it passes through, and Modal does not read
    // proxy-auth tokens from query parameters anyway — the previous
    // token_id/token_secret parameters leaked the secret without authenticating.
    // They travel as request headers instead; see openProgressSocket().
    return base.toString();
  }

  /**
   * Open the progress socket, authenticated.
   *
   * This used to be gated behind a `websocketAuthSupported()` check that
   * returned false for any Modal backend, so every Modal job ran with no
   * progress socket at all and the bar sat wherever the first notify put it
   * until the job completed. The premise was wrong: Modal's proxy auth passes
   * fine on a WebSocket upgrade — a handshake carrying Modal-Key/Modal-Secret
   * as headers answers 101. What could not carry headers was Node's *global*
   * `WebSocket` (undici), which is a client limitation, not a backend one.
   *
   * `ws` takes headers, so the socket authenticates and per-step progress
   * arrives. /history polling stays as the authoritative completion signal —
   * a dead socket must never be a dead job.
   */
  openProgressSocket(
    clientId: string,
    /** Seam for tests: the handshake is the behaviour worth asserting. */
    connect: (url: string, options: { headers: Record<string, string> }) => WebSocket = (url, options) =>
      new WebSocket(url, options)
  ): WebSocket {
    return connect(this.websocketUrl(clientId), { headers: modalAuthHeaders(this.options) });
  }

  async getSystemStats(): Promise<ComfySystemStats> {
    return this.request("/system_stats");
  }

  async getObjectInfo(): Promise<Record<string, any>> {
    return this.request("/object_info");
  }

  /** Whether this ComfyUI has a node class: its one-node object_info, empty when the class is not installed. */
  async hasNode(classType: string, timeoutMs = 5_000): Promise<boolean> {
    const info = await this.request(`/object_info/${encodeURIComponent(classType)}`, { timeoutMs });
    return Boolean(info && typeof info === "object" && classType in info);
  }

  /** The model folder names ComfyUI registers, `extra_model_paths.yaml` and custom nodes' included. */
  async listModelFolders(): Promise<string[]> {
    return this.request("/models");
  }

  /** Every file ComfyUI can load from one model folder, subfolders included, in the host's path separator. */
  async listModels(folder: string): Promise<string[]> {
    return this.request(`/models/${encodeURIComponent(folder)}`);
  }

  async queuePrompt(promptGraph: Record<string, any>, clientId: string): Promise<{ prompt_id: string; number: number; node_errors?: any }> {
    return this.request("/prompt", {
      method: "POST",
      body: {
        prompt: promptGraph,
        client_id: clientId,
      },
    });
  }

  async getHistory(promptId?: string): Promise<Record<string, any>> {
    const path = promptId ? `/history/${encodeURIComponent(promptId)}` : "/history";
    return this.request(path);
  }

  async interrupt(): Promise<void> {
    await this.request("/interrupt", { method: "POST" });
  }

  /** Unload the models and drop the cached node outputs, once the queue is idle. */
  async freeMemory(): Promise<void> {
    await this.request("/free", { method: "POST", body: { unload_models: true, free_memory: true } });
  }

  async getQueue(): Promise<{ queue_running: any[][]; queue_pending: any[][] }> {
    const queue = await this.request("/queue");
    if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) {
      throw new Error("Backend returned an invalid queue; cannot safely reconcile work.");
    }
    return queue;
  }

  async hasQueuedPrompt(promptId: string): Promise<boolean> {
    const queue = await this.getQueue();
    return [...queue.queue_running, ...queue.queue_pending].some((entry) => entry[1] === promptId);
  }

  async cancelPrompt(promptId: string): Promise<void> {
    await this.request("/queue", { method: "POST", body: { delete: [promptId] } });
    const queue = await this.getQueue();
    if (queue.queue_running.some((entry) => entry[1] === promptId)) await this.interrupt();
  }

  private uploadImageStream(
    source: Readable,
    fileSize: number,
    filename: string,
    subfolder = "valryn",
    overwrite = true,
    signal?: AbortSignal
  ): Promise<{ name: string; subfolder: string; type: string }> {
    return new Promise((resolve, reject) => {
      let req: http.ClientRequest | null = null;
      let settled = false;
      const safeFilename = filename.replace(/[\r\n"]/g, "_");
      const safeSubfolder = subfolder.replace(/[\r\n]/g, "_");
      const boundary = "----ValrynStudioBoundary" + Math.random().toString(36).substring(2);
      const header = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="image"; filename="${safeFilename}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`
      );
      const subfolderField = Buffer.from(
        `\r\n--${boundary}\r\n` +
          `Content-Disposition: form-data; name="subfolder"\r\n\r\n${safeSubfolder}`
      );
      const overwriteField = Buffer.from(
        `\r\n--${boundary}\r\n` +
          `Content-Disposition: form-data; name="overwrite"\r\n\r\n${overwrite ? "true" : "false"}`
      );
      const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
      const finish = (error?: Error, value?: { name: string; subfolder: string; type: string }) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        if (error) {
          source.destroy();
          if (req && !req.destroyed) req.destroy();
          reject(error);
        } else {
          resolve(value!);
        }
      };
      const abort = () => finish(new Error("ComfyUI reference upload was canceled."));

      try {
        const fullUrl = new URL(this.url + "/upload/image");
        const isHttps = fullUrl.protocol === "https:";
        const client = isHttps ? https : http;
        const contentLength = header.length + fileSize + subfolderField.length + overwriteField.length + footer.length;

        req = client.request(
          fullUrl,
          {
            method: "POST",
            headers: {
              ...this.getBaseHeaders(),
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Content-Length": String(contentLength),
            },
            // Reference uploads can also be the call that wakes the container.
            timeout: this.defaultTimeoutMs(),
          },
          (res) => {
            let data = "";
            let dataBytes = 0;
            res.on("data", (chunk) => {
              // Error bodies are diagnostic only; never let a broken backend
              // turn them into another unbounded allocation.
              if (dataBytes < 1024 * 1024) {
                const text = Buffer.from(chunk);
                data += text.subarray(0, Math.max(0, 1024 * 1024 - dataBytes)).toString();
              }
              dataBytes += chunk.length;
            });
            res.on("error", (error) => finish(error));
            res.on("end", () => {
              if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                try {
                  const value = JSON.parse(data);
                  if (!value || typeof value.name !== "string" || !value.name.trim() ||
                      typeof value.subfolder !== "string" || typeof value.type !== "string" || !value.type.trim()) {
                    throw new Error("Invalid upload response");
                  }
                  finish(undefined, value);
                } catch {
                  finish(new Error("ComfyUI reference upload returned an invalid response."));
                }
              } else {
                finish(new Error(`Upload failed HTTP ${res.statusCode}: ${data}`));
              }
            });
          }
        );

        req.on("error", (error) => finish(error));
        req.on("timeout", () => finish(new Error("ComfyUI reference upload timed out.")));
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }

        source.on("error", (error) => finish(error));
        source.on("end", () => {
          if (settled || !req) return;
          req.write(subfolderField);
          req.write(overwriteField);
          req.end(footer);
        });
        req.write(header);
        source.pipe(req, { end: false });
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** Stream a project-owned reference file without duplicating it in memory. */
  async uploadImageFile(filePath: string, filename: string, subfolder = "valryn", overwrite = true, signal?: AbortSignal): Promise<{ name: string; subfolder: string; type: string }> {
    const stat = await fs.promises.stat(filePath);
    return this.uploadImageStream(fs.createReadStream(filePath), stat.size, filename, subfolder, overwrite, signal);
  }

  private viewUrl(filename: string, subfolder = "", type = "output"): string {
    const url = new URL(this.url + "/view");
    url.searchParams.set("filename", filename);
    url.searchParams.set("subfolder", subfolder);
    url.searchParams.set("type", type);
    return url.href;
  }

  async downloadViewMedia(filename: string, destination: string, subfolder = "", type = "output", signal?: AbortSignal): Promise<void> {
    return downloadToFile(this.viewUrl(filename, subfolder, type), destination, { headers: this.getBaseHeaders(), allowHttp: true, signal });
  }
}
