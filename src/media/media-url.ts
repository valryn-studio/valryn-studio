/**
 * The `/api/media/...` URL for a stored `/data/assets/...` path.
 *
 * This transform was written out inline at ~30 call sites, because the module
 * that owned it (`src/server/media/paths.ts`) imports node's `path` and so
 * cannot be pulled into a client bundle. The copies drifted: most used
 * `.replace("/data/assets", "")`, an unanchored search-and-replace that hits
 * the first occurrence anywhere in the string rather than only the prefix.
 * Today every stored path begins with that prefix so the two agree, which is
 * exactly what makes it the kind of difference nobody notices until a path
 * shows up that does not.
 *
 * No node imports here, so the server and the browser share one definition.
 */
const STORED_MEDIA_PREFIX = /^\/data\/assets/;

export function mediaRequestUrl(storedPath: string): string {
  if (storedPath.startsWith('/project-media/')) return `/api${storedPath}`;
  return `/api/media${storedPath.replace(STORED_MEDIA_PREFIX, "")}`;
}

/**
 * The thumbnail sitting beside a stored media file, as a request URL.
 *
 * The character class excludes `\` as well as `/` so this agrees with the
 * server's `thumbnailPathFor`, which uses `path.extname`. On Windows that
 * ignores a dot appearing before a separator, so `D:\my.dir\file` has no
 * extension — a regex of `[^/.]+$` would have claimed `.dir\file` as one.
 * Callers here only ever pass forward-slash stored paths, but two spellings of
 * "the extension" that disagree on any input is how they start disagreeing on
 * the inputs that matter.
 */
export function mediaThumbRequestUrl(storedPath: string): string {
  if (storedPath.startsWith('/project-media/')) {
    const url = mediaRequestUrl(storedPath);
    return url.includes('?') ? `${url}&thumbnail=1` : `${url}?thumbnail=1`;
  }
  return mediaRequestUrl(storedPath.replace(/\.[^/.\\]+$/, "_thumb.jpg"));
}

/**
 * A still drawn small by a plain <img> or CSS background (reference chips,
 * media bin rows, cast and location icons): the server's preview for a project
 * file, the full file for anything else (the server makes previews only for
 * project folders). Not for cards: MediaCard draws through next/image, which
 * sizes its own copy to the screen from the original, and a preview there is
 * upscaled and compressed twice. Lightboxes, downloads and renders use
 * `mediaRequestUrl`, which is always the original.
 */
export function stillPreviewUrl(storedPath: string): string {
  if (!storedPath.startsWith('/project-media/') || !/\.(png|jpe?g|webp)$/i.test(storedPath)) return mediaRequestUrl(storedPath);
  return `${mediaRequestUrl(storedPath)}?thumbnail=1`;
}
