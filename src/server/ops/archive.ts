import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { defineOp, opError } from "./define";
import { MEDIA_EXTENSIONS, mediaSourceSchema, type SidecarFile } from "../project-fs/format";
import { landFolderMedia, type FolderJobTarget } from "../project-fs/land";
import { resolveProjectPath } from "../project-fs/paths";
import { scanProject } from "../project-fs/scan";
import { readCut, resolveCut } from "../project-fs/cut";
import { probeAudioAsync, probeVideoAsync } from "../media/probe";
import { fetchStretch, MAX_CLIP_S, publicPage, readPage } from "../media/video-page";

/*
  Real photos, film and sound from outside the project: the film agent finds
  and downloads them itself, into .valryn/downloads/, and import_media files
  each one as `archive-NN` with a sidecar recording where it came from
  (`source`); import_media makes no network call. A stretch of a video on a
  page is fetched by import_clip, with yt-dlp (media/video-page.ts), and filed
  the same way. list_credits reads those records back for what the film shows
  on screen.
*/

/** Where the agent downloads a file before import_media files it; disposable, like previews. */
export const DOWNLOADS = ".valryn/downloads/";
/** Still formats archives serve that a project does not list (MEDIA_EXTENSIONS): imported as JPEG. */
const CONVERTED_STILLS = new Set([".tif", ".tiff", ".gif", ".bmp", ".avif", ".heic"]);

/** What an asset id is: a character, location or object of the project, or a refusal. */
/** An asset named by its id, its folder name or its name (any case), with its kind; a name two assets share is refused. */
async function ownerOf(root: string, owner: string) {
  const scan = await scanProject(root);
  const assets = (
    [
      ["character", scan.characters],
      ["location", scan.locations],
      ["object", scan.objects],
    ] as const
  ).flatMap(([assetKind, list]) =>
    list.map((asset) => ({ id: asset.data.id, name: asset.data.name, folder: path.posix.basename(asset.path), kind: assetKind })),
  );
  const byId = assets.find((asset) => asset.id === owner);
  if (byId) return byId;
  const wanted = owner.trim().toLowerCase();
  const named = assets.filter((asset) => asset.folder.toLowerCase() === wanted || asset.name.trim().toLowerCase() === wanted);
  if (named.length > 1)
    throw opError(
      409,
      `${owner} names ${named.length} assets: ${named.map((asset) => `${asset.kind} ${asset.id} (${asset.folder})`).join(", ")}. Pass the id.`,
    );
  if (!named.length) throw opError(404, `${owner} is not a character, location or object in this project.`);
  return named[0];
}

export const importMedia = defineOp({
  name: "import_media",
  description: `File a photo, film clip or recording downloaded from outside the project, with where it came from. Download it into ${DOWNLOADS} first; import_media copies it as archive-NN into an asset's images/ or videos/ (owner) or unassigned/, writes a sidecar whose source records the page URL, title, author, licence and credit line as you read them there, and removes the download (one it cannot remove, say a file another program holds open, is named in warnings and the import stands). A TIFF, GIF, BMP, AVIF or HEIC still becomes a JPEG. Only url is required: a licence or credit left out is unknown, and list_credits says so. Free and offline.`,
  kind: "write",
  input: {
    path: z.string().min(1).describe(`The downloaded file, project-relative, inside ${DOWNLOADS}`),
    owner: z
      .string()
      .optional()
      .describe(
        "A character, location or object to file it with, for a reference still, by id, folder name or name; omitted, it goes to unassigned/.",
      ),
    source: mediaSourceSchema
      .omit({ retrieved_at: true, in_s: true, out_s: true })
      .describe(
        "Where it came from: url (the page it was taken from, not a search result), and as that page states them, title, author, license and credit.",
      ),
  },
  run: async ({ path: relative, owner, source }, { project }) => {
    if (!relative.startsWith(DOWNLOADS)) throw opError(400, `Download the file into ${DOWNLOADS} and import it from there.`);
    let absolute: string;
    try {
      absolute = await resolveProjectPath(project.root, relative);
      await stat(absolute);
    } catch {
      throw opError(400, `${relative} is not a file in this project.`);
    }
    const extension = path.extname(relative).toLowerCase();
    const work = await mkdtemp(path.join(os.tmpdir(), "valryn-import-"));
    try {
      let file = absolute;
      let kind = MEDIA_EXTENSIONS[extension];
      if (!kind && CONVERTED_STILLS.has(extension)) {
        file = path.join(work, "converted.jpg");
        // The first page or frame of a multi-page TIFF or animated GIF, turned upright.
        await sharp(absolute, { pages: 1 })
          .rotate()
          .jpeg({ quality: 92 })
          .toFile(file)
          .catch(() => {
            throw opError(400, `${relative} is not a readable image.`);
          });
        kind = "image";
      }
      if (!kind)
        throw opError(
          400,
          `Valryn does not take ${extension || "extensionless"} files. Use one of: ${[...Object.keys(MEDIA_EXTENSIONS), ...CONVERTED_STILLS].map((known) => known.slice(1)).join(", ")}.`,
        );
      const readable =
        kind === "image"
          ? await sharp(file)
              .metadata()
              .then((meta) => Boolean(meta.width))
              .catch(() => false)
          : kind === "video"
            ? Boolean((await probeVideoAsync(file)).width)
            : Boolean((await probeAudioAsync(file).catch(() => null))?.duration_s);
      if (!readable) throw opError(400, `${relative} is not a readable ${kind} file.`);

      let target: FolderJobTarget = {
        target_id: null,
        target_kind: null,
        subfolder: kind === "audio" ? "audio" : kind === "video" ? "videos" : "images",
        role: "archive",
      };
      if (owner) {
        const found = await ownerOf(project.root, owner);
        if (kind === "audio") throw opError(400, "A recording is filed in unassigned/; leave owner out.");
        target = { ...target, target_id: found.id, target_kind: found.kind };
      }
      const landed = landFolderMedia(
        project.root,
        target,
        file,
        {
          kind,
          source: { ...source, retrieved_at: new Date().toISOString() },
          prompt: `Imported from ${source.url}`,
        },
        "imported",
      );
      // Remove the download itself (a link, not whatever it points at). The file is filed by now, so a
      // download another program still holds (Windows locks an open file) is a warning, not a failure.
      const warnings: string[] = [];
      await rm(path.resolve(project.root, relative), { force: true }).catch((error: NodeJS.ErrnoException) => {
        warnings.push(`Imported, but ${relative} could not be removed (${error.code ?? "error"}); delete it once nothing holds it open.`);
      });
      return {
        path: landed.path,
        sidecar_path: landed.sidecar_path,
        kind,
        converted: file !== absolute,
        ...(warnings.length ? { warnings } : {}),
      };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  },
});

const pageUrl = z
  .url({ protocol: /^https?$/ })
  .max(2000)
  .describe("The page of one video.");

export const probeUrl = defineOp({
  name: "probe_url",
  description:
    "What a web page says about its video, before any download: title, channel, duration_s, uploaded (yyyy-mm-dd), license as the page states it (null when it states none, which is not permission: most uploads are all rights reserved), and the largest frame. Reads the page with yt-dlp on this computer; free.",
  kind: "read",
  input: { url: pageUrl },
  run: async ({ url }) => readPage(await publicPage(url)),
});

export const importClip = defineOp({
  name: "import_clip",
  description: `Fetch one stretch of a video on a web page (start_s to end_s of it, at most ${MAX_CLIP_S} s) and only that stretch, up to 1080p with its sound, and file it as archive-NN in unassigned/videos/ or the owner's videos/. Its sidecar source records the page, title, channel, upload date, licence as the page states it, and the in and out, which list_credits reads. probe_url first. The licence is recorded, not judged: whether the film may show the clip is its owner's decision, so tell the user what the page states. Takes up to a few minutes; free.`,
  kind: "write",
  input: {
    url: pageUrl,
    start_s: z.number().min(0),
    end_s: z.number().positive(),
    owner: z
      .string()
      .optional()
      .describe("A character, location or object to file it with, by id, folder name or name; omitted, it goes to unassigned/."),
  },
  run: async ({ url, start_s, end_s, owner }, { project }) => {
    if (end_s - start_s < 0.1) throw opError(400, "end_s must be after start_s.");
    if (end_s - start_s > MAX_CLIP_S + 1e-6)
      throw opError(400, `One clip is at most ${MAX_CLIP_S} s; this is ${Math.round((end_s - start_s) * 10) / 10} s.`);
    const found = owner ? await ownerOf(project.root, owner) : null;
    const target: FolderJobTarget = found
      ? { target_id: found.id, target_kind: found.kind, subfolder: "videos", role: "archive" }
      : { target_id: null, target_kind: null, subfolder: "videos", role: "archive" };
    const page = await readPage(await publicPage(url));
    if (page.live) throw opError(400, "That video is live; import a clip once it has ended.");
    if (page.duration_s !== null && end_s > page.duration_s + 0.5)
      throw opError(400, `That video is ${page.duration_s} s long; end_s is ${end_s}.`);
    const work = await mkdtemp(path.join(os.tmpdir(), "valryn-clip-"));
    try {
      const file = await fetchStretch(await publicPage(page.url), start_s, end_s, work);
      const probe = await probeVideoAsync(file);
      if (!probe.width) throw opError(400, "The page gave no readable video for that stretch.");
      const source: z.infer<typeof mediaSourceSchema> = {
        url: page.url,
        ...(page.title ? { title: page.title } : {}),
        ...(page.channel ? { author: page.channel } : {}),
        ...(page.license ? { license: page.license } : {}),
        ...(page.uploaded ? { published: page.uploaded } : {}),
        in_s: start_s,
        out_s: end_s,
        retrieved_at: new Date().toISOString(),
      };
      const landed = landFolderMedia(
        project.root,
        target,
        file,
        { kind: "video", source, prompt: `Imported from ${page.url}` },
        "imported",
      );
      return {
        path: landed.path,
        sidecar_path: landed.sidecar_path,
        kind: "video",
        duration_s: probe.duration_s ?? null,
        width: probe.width,
        height: probe.height,
        source,
        credit_required: creditRequired(source.license),
      };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  },
});

/** A file's sidecar, or null: the JSON beside it with the same name. */
async function sidecarOf(root: string, relative: string): Promise<SidecarFile | null> {
  try {
    return JSON.parse(await readFile(await resolveProjectPath(root, relative.replace(/\.[^./]+$/, ".json")), "utf8"));
  } catch {
    return null;
  }
}

/** Licences that ask for no credit, by the names archives and stock sites give them. */
const NO_CREDIT = /public domain|\bpdm\b|\bcc0\b|no known (copyright )?restrictions|pexels|pixabay|unsplash/i;
/** Licences that require one: every Creative Commons licence but CC0. */
const CREDIT = /\bcc[ -]?by\b|creative commons attribution|attribution/i;

/** Whether this licence requires a credit: null when it is not recorded or not one of the known kinds. */
export function creditRequired(license: string | undefined): boolean | null {
  if (!license) return null;
  if (NO_CREDIT.test(license)) return false;
  return CREDIT.test(license) ? true : null;
}

/** The credit line: the one the source asks for, else its title and author, with its licence. */
function creditLine(source: z.infer<typeof mediaSourceSchema>): string {
  const named = source.credit ?? ([source.title && `"${source.title}"`, source.author].filter(Boolean).join(", ") || source.url);
  return source.license ? `${named} (${source.license})` : named;
}

export const listCredits = defineOp({
  name: "list_credits",
  description:
    "Credits for the imported files (import_media, import_clip) the film shows or plays, in the order they first appear: a still or clip in the cut's picture or on a layer, a recording on a cue, and a file a rendered motion graphic in the cut reads (a photo-move overlay). Each has its source record, first_s, credit_required (true for a CC BY licence, false for public domain, CC0, Pexels, Pixabay or Unsplash, null when the licence is not recorded or not one of these: read it) and a credit line. references_only lists imported files a take was generated from but the film does not show: they need no credit. Read-only.",
  kind: "read",
  input: {},
  run: async (_input, { project }) => {
    const root = project.root;
    const timeline = await resolveCut(root);
    const { cut } = await readCut(root);
    // What the film shows or plays, each at the second it first does.
    const shown: Array<{ path: string; start_s: number }> = [
      ...timeline.items.filter((item) => item.path).map((item) => ({ path: item.path!, start_s: item.start_s })),
      ...timeline.layers.flatMap((layer) => layer.clips).map((clip) => ({ path: clip.path, start_s: clip.start_s })),
      ...cut.cues.map((cue) => ({ path: cue.path, start_s: timeline.cues.find((shown) => shown.id === cue.id)?.start_s ?? cue.start_s })),
    ].sort((a, b) => a.start_s - b.start_s);
    const credits = new Map<string, { path: string; first_s: number; via: string | null; source: z.infer<typeof mediaSourceSchema> }>();
    const referenced = new Map<string, { path: string; used_by: string[]; source: z.infer<typeof mediaSourceSchema> }>();
    for (const entry of shown) {
      const sidecar = await sidecarOf(root, entry.path);
      if (!sidecar) continue;
      if (sidecar.source && !credits.has(entry.path))
        credits.set(entry.path, { path: entry.path, first_s: entry.start_s, via: null, source: sidecar.source });
      for (const reference of sidecar.references ?? []) {
        const read = await sidecarOf(root, reference.path);
        if (!read?.source) continue;
        // A motion graphic shows the files it reads; a generated take was only made from them.
        if (sidecar.model === "hyperframes") {
          if (!credits.has(reference.path))
            credits.set(reference.path, { path: reference.path, first_s: entry.start_s, via: entry.path, source: read.source });
        } else {
          const known = referenced.get(reference.path) ?? { path: reference.path, used_by: [], source: read.source };
          if (!known.used_by.includes(entry.path)) known.used_by.push(entry.path);
          referenced.set(reference.path, known);
        }
      }
    }
    const listed = [...credits.values()].map((entry) => ({
      ...entry,
      credit_required: creditRequired(entry.source.license),
      line: creditLine(entry.source),
    }));
    return {
      credits: listed,
      lines: listed.map((entry) => entry.line),
      license_unknown: listed.filter((entry) => entry.credit_required === null).map((entry) => entry.path),
      references_only: [...referenced.values()].filter((entry) => !credits.has(entry.path)),
    };
  },
});

export const ARCHIVE_OPS = [importMedia, probeUrl, importClip, listCredits] as const;
