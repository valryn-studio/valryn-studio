import fs from "fs";
import crypto from "crypto";
import { Readable, Transform, Writable } from "stream";
import { pipeline } from "stream/promises";

export interface DownloadOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  allowHttp?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
}

function closeWritable(sink: Writable): Promise<void> {
  if (sink.closed) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout;
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(done, 1000);
    sink.once("close", done);
    sink.destroy();
    // A custom Writable may not emit close; the bounded fallback prevents
    // cleanup from hanging forever while normal file streams close promptly.
    if (sink.closed) done();
  });
}

/** The HTTP status a file's own server answered a failed download with, also when that failure was wrapped; undefined for any other error. */
export function downloadStatusOf(error: unknown): number | undefined {
  const { downloadStatus, cause } = (error ?? {}) as { downloadStatus?: number; cause?: { downloadStatus?: number } };
  return downloadStatus ?? cause?.downloadStatus;
}

/** Enforce bounds across headers, redirects and body; never leak auth across origins. */
async function transfer(url: string, sink: Writable, options: DownloadOptions = {}): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new Error("Media download timed out.")), options.timeoutMs ?? 120_000);
  const maxBytes = options.maxBytes ?? 1024 * 1024 * 1024;
  const origin = new URL(url).origin;
  let response: Response | undefined;
  try {
    for (let redirects = 0; ; redirects++) {
      const target = new URL(url);
      if (target.username || target.password || (target.protocol !== "https:" && !(options.allowHttp && target.protocol === "http:"))) {
        throw new Error("Media download requires an approved HTTP(S) URL.");
      }
      if (options.headers && target.origin !== origin) throw new Error("Authenticated media redirects cannot change origin.");
      response = await fetch(target, { headers: options.headers, redirect: "manual", signal: controller.signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        if (redirects >= 4 || !response.headers.get("location")) throw new Error("Too many or invalid media redirects.");
        const next = new URL(response.headers.get("location")!, target);
        if (target.protocol === "https:" && next.protocol !== "https:") throw new Error("Media redirect cannot downgrade HTTPS.");
        url = next.href;
        continue;
      }
      break;
    }
    // `downloadStatus`, not `status`: a CDN's answer about a file is not the provider's about the request or its key.
    if (!response.ok)
      throw Object.assign(new Error(`Media download failed (HTTP ${response.status}).`), { downloadStatus: response.status });
    if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("Media exceeds the download size limit.");
    if (!response.body) throw new Error("Media response is empty.");
    let received = 0;
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        callback(received > maxBytes ? new Error("Media exceeds the download size limit.") : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as any), limit, sink, { signal: controller.signal });
    if (!received) throw new Error("Media response is empty.");
  } finally {
    controller.abort();
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    await closeWritable(sink);
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function downloadToFile(url: string, destination: string, options?: DownloadOptions): Promise<void> {
  const temporary = `${destination}.${crypto.randomUUID()}.part`;
  try {
    await transfer(url, fs.createWriteStream(temporary, { flags: "wx" }), options);
    await fs.promises.rename(temporary, destination);
  } catch (error) {
    await fs.promises.unlink(temporary).catch(() => {});
    throw error;
  }
}
