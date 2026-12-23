import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { extractVideoThumbnail } from "@/src/server/media/video-thumb";
import { probeVideoAsync } from "@/src/server/media/probe";
import { setBounded } from "@/src/server/bounded-map";
import { MEDIA_ROOT, resolveMediaRequestPath } from "@/src/server/media/paths";

/*
  Thumbnails that could not be extracted, and when we last tried.

  A miss re-ran ffmpeg on every request, so one video with no extractable frame
  — a zero-byte upload, a codec ffmpeg cannot open — spawned a process per card
  per render, forever. The browser does not cache a 404, so nothing upstream
  was going to stop it.
*/
const THUMBNAIL_FAILURES_MAX = 2_000;
const THUMBNAIL_FAILURES = new Map<string, number>();
const THUMBNAIL_RETRY_MS = 5 * 60_000;

/*
  One Content-Type per extension the ingest allowlist accepts.

  These two lists are a pair. `KNOWN_MEDIA_EXTENSIONS` decides what may be
  stored; anything stored but missing here is served as
  `application/octet-stream`, which the browser offers to download rather than
  render — so the upload appears to work and the card stays blank.

  There is no `.svg` entry because ingest does not accept one: an inline SVG is
  script, served from this app's own origin.
*/
const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
  ".flv": "video/x-flv",
  ".wmv": "video/x-ms-wmv",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".wma": "audio/x-ms-wma",
  ".opus": "audio/opus",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
};

/*
  Never let the browser re-decide what a stored file is.

  Everything unknown leaves as `application/octet-stream`, and without this
  header a sniffing browser is free to read the bytes and render it as
  something executable instead.
*/
const NO_SNIFF = { "X-Content-Type-Options": "nosniff" } as const;

export async function GET(request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  try {
    const { path: pathSegments } = await params;
    const fullPath = resolveMediaRequestPath(pathSegments);
    if (!fullPath) return new NextResponse("Invalid media path", { status: 400 });
    const safePath = path.relative(MEDIA_ROOT, fullPath);

    const hasValidTarget = fs.existsSync(fullPath) && fs.statSync(fullPath).size > 0;

    // A zero-byte file is served as missing but kept: a read never deletes.
    if (!hasValidTarget) {
      // If a video thumbnail was requested and does not exist on disk, auto-generate it on demand
      const lastFailure = THUMBNAIL_FAILURES.get(fullPath) ?? 0;
      if (safePath.endsWith("_thumb.jpg") && Date.now() - lastFailure > THUMBNAIL_RETRY_MS) {
        const baseWithoutSuffix = safePath.replace(/_thumb\.jpg$/, "");
        const videoExtensions = [".mp4", ".mov", ".webm", ".mkv"];
        let sourceVideoPath: string | null = null;
        for (const ext of videoExtensions) {
          const candidate = resolveMediaRequestPath([baseWithoutSuffix + ext]);
          if (candidate && fs.existsSync(candidate)) {
            sourceVideoPath = candidate;
            break;
          }
        }

        if (sourceVideoPath) {
          try {
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            const probe = await probeVideoAsync(sourceVideoPath);
            await extractVideoThumbnail(sourceVideoPath, probe.duration_s ?? undefined);
          } catch (err) {
            console.error("On-demand thumbnail extraction failed:", err);
          }
        }

        if (fs.existsSync(fullPath)) THUMBNAIL_FAILURES.delete(fullPath);
        else setBounded(THUMBNAIL_FAILURES, fullPath, Date.now(), THUMBNAIL_FAILURES_MAX);
      }

      if (!fs.existsSync(fullPath) || fs.statSync(fullPath).size === 0) {
        return new NextResponse("File not found", { status: 404 });
      }
    }

    const stats = fs.statSync(fullPath);
    if (!stats.isFile()) {
      return new NextResponse("Not a file", { status: 400 });
    }

    const totalSize = stats.size;
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const rangeHeader = request.headers.get("range");

    if (rangeHeader && rangeHeader.startsWith("bytes=")) {
      const parts = rangeHeader.replace(/bytes=/, "").split("-");
      let start = parseInt(parts[0], 10);
      let end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

      if (isNaN(start) && isNaN(end)) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${totalSize}` } });
      }
      if (isNaN(start)) {
        start = totalSize - end;
        end = totalSize - 1;
      }
      if (isNaN(end)) {
        end = totalSize - 1;
      }

      start = Math.max(0, start);
      end = Math.min(totalSize - 1, end);

      if (start > end || start >= totalSize) {
        return new NextResponse("Requested Range Not Satisfiable", {
          status: 416,
          headers: {
            "Content-Range": `bytes */${totalSize}`,
            "Accept-Ranges": "bytes",
          },
        });
      }

      const chunkSize = end - start + 1;
      const fileStream = fs.createReadStream(fullPath, { start, end });
      const webStream = Readable.toWeb(fileStream);

      return new NextResponse(webStream as any, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(chunkSize),
          "Content-Type": contentType,
          ...NO_SNIFF,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    const fileStream = fs.createReadStream(fullPath);
    const webStream = Readable.toWeb(fileStream);

    return new NextResponse(webStream as any, {
      status: 200,
      headers: {
        "Content-Length": String(totalSize),
        "Content-Type": contentType,
        ...NO_SNIFF,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch (error: any) {
    // The message is an ffmpeg invocation or an absolute path more often than
    // it is anything the caller can act on, so it goes to the server log.
    console.error("Media request failed:", error);
    return new NextResponse("Media request failed", { status: 500 });
  }
}

export async function HEAD(_request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  try {
    const { path: pathSegments } = await params;
    const fullPath = resolveMediaRequestPath(pathSegments);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return new NextResponse(null, { status: 404 });
    }
    const stats = fs.statSync(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    return new NextResponse(null, {
      status: 200,
      headers: {
        "Content-Length": String(stats.size),
        "Content-Type": contentType,
        ...NO_SNIFF,
        "Accept-Ranges": "bytes",
      },
    });
  } catch {
    return new NextResponse(null, { status: 500 });
  }
}
