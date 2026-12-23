import fs from "fs";
import path from "path";
import crypto from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { MEDIA_ROOT } from "./paths";
import { thumbnailPathFor } from "./video-thumb";
import { probeAudioAsync } from "./probe";
import { MEDIA_EXTENSIONS } from "../project-fs/format";

export interface IngestedUpload {
  filename: string;
  localPath: string;
  relativePath: string;
}

interface IngestOptions {
  projectId: string;
  prefix?: string;
  fallbackExtension: string;
  maxBytes: number;
  allowedMimePrefixes: string[];
}

/*
  The extensions a project folder lists (`MEDIA_EXTENSIONS`), and nothing else.

  The list is the scan's own, so an upload is always a file the libraries then
  show and the project-media route serves. A wider list here once filed a
  `.gif` or `.ogg` into the folder, where nothing listed it: the upload failed
  after the file had landed, and every retry left another.

  `.svg` is absent from it. It is the one image format that carries script, and
  project media is served from the app's own origin.
*/
export const KNOWN_MEDIA_EXTENSIONS = new Set(Object.keys(MEDIA_EXTENSIONS));

/** The file's own extension; the fallback only for a name without one (a pasted image). Any other type is refused. */
function safeExtension(name: string, fallback: string): string {
  const extension = path.extname(name).toLowerCase();
  // A name's last dot is not always a type: `Screenshot 2026.10.11` has none.
  if (!/^\.[a-z][a-z0-9]{1,4}$/.test(extension)) return fallback;
  if (!KNOWN_MEDIA_EXTENSIONS.has(extension)) {
    throw Object.assign(
      new Error(
        `Valryn does not take ${extension} files. Convert it to one of: ${[...KNOWN_MEDIA_EXTENSIONS].map((known) => known.slice(1)).join(", ")}.`,
      ),
      { status: 400 },
    );
  }
  return extension;
}

async function removeIfPresent(filePath: string | null): Promise<void> {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/**
 * Copy a browser File to a temporary sibling, atomically rename it into place,
 * and remove it again if the caller's own work with it fails.
 */
export async function withIngestedUpload<T>(
  file: File,
  options: IngestOptions,
  persist: (upload: IngestedUpload) => Promise<T> | T,
): Promise<T> {
  if (file.size <= 0 || file.size > options.maxBytes) {
    throw new Error(`Upload must be between 1 byte and ${options.maxBytes} bytes.`);
  }
  const audioFallback =
    options.allowedMimePrefixes.includes("audio/") &&
    (!file.type || file.type === "application/octet-stream") &&
    /\.(mp3|wav|m4a|aac|ogg|flac|wma|opus|aiff?)$/i.test(file.name);
  if (!audioFallback && !options.allowedMimePrefixes.some((prefix) => file.type.startsWith(prefix))) {
    throw Object.assign(new Error("Unsupported upload media type."), { status: 400 });
  }

  const projectDir = path.resolve(MEDIA_ROOT, options.projectId);
  const relativeDir = path.relative(MEDIA_ROOT, projectDir);
  if (!relativeDir || relativeDir.startsWith("..") || path.isAbsolute(relativeDir)) {
    throw new Error("Invalid project media directory.");
  }

  const filename = `${options.prefix || ""}${crypto.randomUUID()}${safeExtension(file.name, options.fallbackExtension)}`;
  await fs.promises.mkdir(projectDir, { recursive: true });
  const localPath = path.join(projectDir, filename);
  const tempPath = path.join(projectDir, `.upload-${crypto.randomUUID()}.tmp`);
  const relativePath = `/data/assets/${options.projectId}/${filename}`;

  try {
    await pipeline(Readable.fromWeb(file.stream() as any), fs.createWriteStream(tempPath, { flags: "wx" }));
    const stats = await fs.promises.stat(tempPath);
    if (stats.size !== file.size) throw new Error("Upload ended before all bytes were written.");
    await fs.promises.rename(tempPath, localPath);

    try {
      if (audioFallback) {
        const probe = await probeAudioAsync(localPath);
        if (probe.channels === null || probe.sample_rate === null)
          throw Object.assign(new Error("File does not contain readable audio."), { status: 400 });
      }
      return await persist({ filename, localPath, relativePath });
    } catch (error) {
      await removeIfPresent(localPath);
      const thumb = thumbnailPathFor(localPath);
      await removeIfPresent(thumb);
      throw error;
    }
  } catch (error) {
    await removeIfPresent(tempPath);
    throw error;
  }
}
