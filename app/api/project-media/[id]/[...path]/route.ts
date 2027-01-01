import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Readable } from "node:stream";
import { getProjectRoot } from "@/src/server/project-fs/registry";
import { resolveProjectPath } from "@/src/server/project-fs/paths";
import { projectCover, projectFilmstrip, projectPeaks, projectStillPreview, projectThumbnail } from "@/src/server/project-fs/thumbs";
import { probeVideoAsync } from "@/src/server/media/probe";
import { cachedProbe } from "@/src/server/media/probe-cache";

export const dynamic = "force-dynamic";

/** A video's length, probed once per file version: a page of covers asks for each on every visit. */
const lengthOf = async (file: string) => (await cachedProbe("video", file, probeVideoAsync, (answer) => !!answer.duration_s)).duration_s;

const mime: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  // The Assembly's zip export (picture, stems, subtitles), downloaded from exports/.
  ".zip": "application/zip",
  // Subtitle files beside exported films, downloadable from Review.
  ".srt": "application/x-subrip; charset=utf-8",
};

/** Below this a still is served as its own preview: shrinking it would save little and cost an ffmpeg run. */
const STILL_PREVIEW_MIN_BYTES = 192 * 1024;

/*
  Every response carries a validator, so the browser keeps its copy and asks
  "still this one?" instead of downloading the file again.

  `no-cache` stays: a take can be replaced in place, and the browser must check
  before reusing it. Without an ETag or Last-Modified there is nothing to check
  against, so every check was a full download — every card, every scroll, every
  view. Size and mtime identify the version; a rewritten file changes both or
  at least the mtime, and so its tag.
*/
function validators(info: Stats): Record<string, string> {
  return {
    ETag: `"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`,
    "Last-Modified": new Date(info.mtimeMs).toUTCString(),
    "Cache-Control": "no-cache",
  };
}

/** The browser's copy is current: If-None-Match wins over If-Modified-Since, as HTTP orders them. */
function unchanged(request: Request, info: Stats, tag: string): boolean {
  const match = request.headers.get("if-none-match");
  if (match) return match.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === tag || candidate.trim() === "*");
  const since = Date.parse(request.headers.get("if-modified-since") ?? "");
  return Number.isFinite(since) && Math.floor(info.mtimeMs / 1000) * 1000 <= since;
}

/** A derivative or the file itself, answered with 304 when the browser already has this version. */
function notModified(request: Request, info: Stats): Response | null {
  const headers = validators(info);
  return unchanged(request, info, headers["ETag"]) ? new Response(null, { status: 304, headers }) : null;
}

export async function GET(request: Request, context: { params: Promise<{ id: string; path: string[] }> }): Promise<Response> {
  const { id, path } = await context.params;
  const project = getProjectRoot(id);
  if (!project) return new Response("Project folder not found.", { status: 404 });
  let file: string;
  try {
    file = await resolveProjectPath(project.absolute_path, path.join("/"));
  } catch {
    return new Response("File not found.", { status: 404 });
  }
  const contentType = mime[extname(file).toLowerCase()];
  if (!contentType) return new Response("Unsupported media type.", { status: 415 });
  // The file can be trashed between resolving its path and reading it.
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return new Response("File not found.", { status: 404 });
  const query = new URL(request.url).searchParams;
  // The editor's track drawings (a video's filmstrip, a sound's waveform) and a film's cover on the Projects page. Made once per file version and cached.
  if (query.get("strip") === "1" || query.get("peaks") === "1" || query.get("cover") === "1") {
    const kind = query.get("strip") === "1" ? "strip" : query.get("cover") === "1" ? "cover" : "peaks";
    if (kind === "peaks" ? !/^(audio|video)\//.test(contentType) : !contentType.startsWith("video/"))
      return new Response("Not available for this file.", { status: 415 });
    const made =
      kind === "strip"
        ? await projectFilmstrip(id, file, (await lengthOf(file)) ?? 1)
        : kind === "cover"
          ? await projectCover(id, file, (await lengthOf(file)) ?? 0)
          : await projectPeaks(id, file);
    if (!made) return new Response("Unavailable.", { status: 404 });
    const out = await stat(made);
    const cachedCopy = notModified(request, out);
    if (cachedCopy) return cachedCopy;
    return new Response(Readable.toWeb(createReadStream(made)) as ReadableStream, {
      headers: {
        "Content-Type": kind === "strip" ? "image/jpeg" : kind === "cover" ? "image/webp" : "application/json",
        "Content-Length": String(out.size),
        "X-Content-Type-Options": "nosniff",
        ...validators(out),
      },
    });
  }
  // A still's grid preview. Small originals are already their own preview, and one ffmpeg cannot shrink is served as it is.
  const preview =
    query.get("thumbnail") === "1" && contentType.startsWith("image/") && info.size > STILL_PREVIEW_MIN_BYTES
      ? await projectStillPreview(id, file)
      : null;
  if (preview) {
    const small = await stat(preview);
    const cachedCopy = notModified(request, small);
    if (cachedCopy) return cachedCopy;
    return new Response(Readable.toWeb(createReadStream(preview)) as ReadableStream, {
      headers: {
        "Content-Type": "image/webp",
        "Content-Length": String(small.size),
        "X-Content-Type-Options": "nosniff",
        ...validators(small),
      },
    });
  }
  if (query.get("thumbnail") === "1" && !contentType.startsWith("image/")) {
    if (!contentType.startsWith("video/")) return new Response("No video thumbnail.", { status: 415 });
    const thumbnail = await projectThumbnail(id, file);
    if (!thumbnail) return new Response("Thumbnail unavailable.", { status: 404 });
    const poster = await stat(thumbnail);
    const cachedCopy = notModified(request, poster);
    if (cachedCopy) return cachedCopy;
    return new Response(Readable.toWeb(createReadStream(thumbnail)) as ReadableStream, {
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(poster.size),
        "X-Content-Type-Options": "nosniff",
        ...validators(poster),
      },
    });
  }
  const size = info.size;
  // A conditional request is answered before Range is considered (RFC 9110 §13.2.2).
  const cachedCopy = notModified(request, info);
  if (cachedCopy) return cachedCopy;
  const tags = validators(info);
  // If-Range names the version the browser's partial copy came from; for any other version, send the whole file.
  const ifRange = request.headers.get("if-range");
  const range = ifRange && ifRange !== tags["ETag"] && ifRange !== tags["Last-Modified"] ? null : request.headers.get("range");
  const headers = new Headers({
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    ...tags,
  });
  if (query.get("download") === "1") {
    const filename = basename(file);
    const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  }
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    const suffix = !match[1];
    const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1]);
    const end = suffix ? size - 1 : match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (start >= size || end < start || size === 0)
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream, { status: 206, headers });
  }
  headers.set("Content-Length", String(size));
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, { headers });
}
