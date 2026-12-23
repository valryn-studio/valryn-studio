import fs from "fs";
import os from "os";
import path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
// Next ships this parser for its own bounded multipart handling.
// @ts-expect-error Next's bundled parser has no public type declaration.
import busboy from "next/dist/compiled/busboy";

export interface UploadedForm {
  get(name: string): File | string | null;
  dispose(): Promise<void>;
}
function uploadError(message: string, status = 413) {
  return Object.assign(new Error(message), { status });
}

/** Parse one media file to disk with bounded fields, parts, total bytes and time. */
export async function parseMultipart(request: Request, maxBytes: number): Promise<UploadedForm> {
  const maxTotal = maxBytes + 64 * 1024;
  if (Number(request.headers.get("content-length")) > maxTotal) throw uploadError("Upload exceeds the request size limit.");
  if (!request.body) throw uploadError("Upload body is missing.", 400);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "valryn-upload-"));
  const values = new Map<string, string | File>();
  const tasks: Promise<void>[] = [];
  const controller = new AbortController();
  const abort = () => controller.abort(request.signal.reason);
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) abort();
  const timer = setTimeout(() => controller.abort(uploadError("Upload timed out.", 408)), 10 * 60_000);
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    controller.abort(error);
  };
  const dispose = async () => {
    await fs.promises.rm(directory, { recursive: true, force: true });
  };
  try {
    const parser = busboy({
      headers: Object.fromEntries(request.headers),
      limits: { fileSize: maxBytes, files: 1, fields: 12, fieldSize: 4096, parts: 13, headerPairs: 32 },
    });
    for (const event of ["filesLimit", "fieldsLimit", "partsLimit"])
      parser.on(event, () => fail(uploadError("Too many upload fields or files.")));
    parser.on("field", (name: string, value: string, info: { valueTruncated: boolean; nameTruncated: boolean }) => {
      if (info.valueTruncated || info.nameTruncated || values.has(name)) fail(uploadError("Invalid or oversized upload field."));
      else values.set(name, value);
    });
    parser.on("file", (name: string, stream: Readable, info: { filename: string; mimeType: string }) => {
      stream.on("limit", () => fail(uploadError("Upload exceeds the file size limit.")));
      if (name !== "file" || values.has(name)) {
        stream.resume();
        fail(uploadError("Expected one media file.", 400));
        return;
      }
      const diskPath = path.join(directory, "media");
      const task = (async () => {
        await pipeline(stream, fs.createWriteStream(diskPath, { flags: "wx" }), { signal: controller.signal });
        const blob = await fs.openAsBlob(diskPath, { type: info.mimeType });
        values.set(name, new File([blob], info.filename, { type: info.mimeType }));
      })().catch((error) => {
        fail(error);
      });
      tasks.push(task);
    });
    let received = 0;
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        callback(received > maxTotal ? uploadError("Upload exceeds the request size limit.") : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(request.body as any), limit, parser, { signal: controller.signal });
    await Promise.all(tasks);
    if (failure) throw failure;
    return { get: (name) => values.get(name) ?? null, dispose };
  } catch (error) {
    controller.abort();
    await Promise.allSettled(tasks);
    await dispose();
    throw failure || Object.assign(error instanceof Error ? error : new Error("Invalid upload."), { status: 400 });
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
  }
}
