import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineOp, opError } from "./define";
import { resolveVideoDimensions } from "../../media/dims";
import { scanProject } from "../project-fs/scan";
import { resolveNewProjectPath, resolveProjectPath } from "../project-fs/paths";
import { editProject } from "../project-fs/edit";
import { destination as previewDestination } from "../project-fs/previews";
import { catalog, catalogFacets, catalogSheet, searchCatalog, wiringSnippet } from "../motion/catalog";
import {
  addMotionItem,
  compositionFolders,
  compositionHash,
  compositionPath,
  compositionRenders,
  compositionUsage,
  renderIsStale,
  scanComposition,
  type CompositionScan,
} from "../motion/composition";
import { listProjectRoots } from "../project-fs/registry";
import { enqueueMotionRender } from "../queue/intake";
import { motionFonts } from "../motion/runtime";

/*
  Motion graphics (HyperFrames): the film agent writes a composition's HTML
  or fills it from the vendored catalog, and Valryn checks and renders it.
  The agent never installs or runs HyperFrames itself.
*/

const composition = z
  .string()
  .min(1)
  .describe(
    "The composition folder: cut/motion/<name> for overlays and titles across the film, or scenes/<scene>/shots/<shot>/motion/<name> for a whole-shot graphic.",
  );
const variables = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe("Values for the variables the composition declares; the rest keep their defaults.");

export const searchMotionCatalog = defineOp({
  name: "search_motion_catalog",
  description:
    "Search the HyperFrames catalog the install vendors (blocks: whole compositions such as titles, lower thirds, maps, charts; components: pieces to paste into one). Items matching the most words of `query` (in English, against name, title, tags and description) come first; `matched` says which words each item matched. `job` (what it does for a viewer: orient, reveal, emphasize...), `family` and `profile` (its feel: calm, burst...) filter it; `facets` counts the values they take among all matches, and `matches` how many there are. Returns each item's size, length, variables, whether it has a poster, whether add_motion_item wires it (mountable) and whether it shows a photo (has_photo) or frames a video (has_video), and the snippet that wires it; look at posters with preview_motion_catalog. Items that would need the network are left out. Read-only and offline.",
  kind: "read",
  input: {
    query: z.string().optional(),
    tag: z.string().optional(),
    type: z.enum(["block", "component", "example"]).optional(),
    job: z.string().optional(),
    family: z.string().optional(),
    profile: z.string().optional(),
    mountable: z
      .boolean()
      .optional()
      .describe("Only items add_motion_item wires into a new composition (true), or only pieces to paste (false)."),
    limit: z.number().int().min(1).max(60).optional(),
  },
  run: async ({ limit, ...filter }) => {
    const found = searchCatalog(filter);
    return {
      items: found.slice(0, limit ?? 30).map((item) => ({
        name: item.name,
        type: item.type,
        title: item.title,
        description: item.description,
        tags: item.tags,
        jobs: item.jobs,
        family: item.family,
        profile: item.profile,
        ...(filter.query ? { matched: item.matched } : {}),
        width: item.width,
        height: item.height,
        duration_s: item.duration_s,
        variables: item.variables,
        has_poster: Boolean(item.strip || item.poster),
        poster: item.poster ? `/api/motion/catalog/${item.poster}` : null,
        preview: item.preview ? `/api/motion/catalog/${item.preview}` : null,
        source: item.source,
        mountable: item.mountable,
        has_photo: item.photo_slot !== null,
        has_video: item.video_slot !== null,
        snippet: wiringSnippet(item, item.files.find((file) => file.type !== "hyperframes:asset")?.target ?? ""),
      })),
      matches: found.length,
      facets: catalogFacets(found),
      total: catalog().filter((item) => item.offline).length,
    };
  },
});

export const previewMotionCatalog = defineOp({
  name: "preview_motion_catalog",
  description:
    "Look at catalog items before choosing one: one contact sheet, a disposable JPEG under .valryn/previews/, with a row of three moments of each item's motion (early, middle, late; `frames: 3`), or its poster alone (`frames: 1`), in the order given; `cells` names the item in each cell, left to right, top to bottom. Items with neither take no cell and are listed in `without_poster` (judge those by their description, or add one and snapshot_motion it). Open the file at absolute_path to look. Free and offline.",
  kind: "write",
  input: { items: z.array(z.string().min(1)).min(1).max(24).describe("Catalog item names, from search_motion_catalog.") },
  run: async ({ items }, { project }) => {
    const sheet = await catalogSheet([...new Set(items)]);
    if (!sheet.data) return { path: null, absolute_path: null, cells: [], without_poster: sheet.without_poster };
    const { relative, dir } = await previewDestination(project.root);
    await writeFile(path.join(dir, "catalog-sheet.jpg"), sheet.data);
    return {
      path: `${relative}/catalog-sheet.jpg`,
      absolute_path: path.join(dir, "catalog-sheet.jpg"),
      disposable: true,
      width: sheet.width,
      height: sheet.height,
      columns: sheet.columns,
      cells: sheet.cells,
      without_poster: sheet.without_poster,
    };
  },
});

export const addMotionItemOp = defineOp({
  name: "add_motion_item",
  description:
    "Copy a catalog item's files into a composition folder, offline from the install's snapshot, as `hyperframes add` would. Never overwrites a file. A new composition gets an index.html at the project's frame size with the item wired in when it is mountable (search_motion_catalog says), scaled whole into the frame; otherwise, or into an existing composition, wire the returned snippet yourself. `photo` points an item that shows a photo (photo-move) at a project image, `video` a talking-head template at a project video (a take). An example brings its own index.html and needs a new composition of its own. Then edit the HTML as you like, check_motion, and render_motion.",
  kind: "write",
  input: {
    composition,
    item: z.string().min(1),
    variables,
    photo: z
      .string()
      .min(1)
      .optional()
      .describe("For an item with has_photo (photo-move): the project-relative image it shows, such as unassigned/images/archive-01.jpg."),
    video: z
      .string()
      .min(1)
      .optional()
      .describe("For an item with has_video (a talking-head template): the project-relative video it frames, such as a shot's take."),
  },
  run: async ({ composition: folder, item, variables: values, photo, video }, { project }) => {
    const scan = await scanProject(project.root);
    const frame = resolveVideoDimensions(scan.project!.aspect_ratio, scan.project!.video_quality);
    return addMotionItem(project.root, { composition: folder, item, frame, variables: values, photo, video });
  },
});

export const checkMotion = defineOp({
  name: "check_motion",
  description:
    "Check a composition before rendering: Valryn's own rules (no remote reference, since rendering has no network; nothing read from outside the project) and HyperFrames' lint, with file and line for each problem. Read-only; renders nothing.",
  kind: "read",
  input: { composition },
  run: async ({ composition: folder }, { project }) => {
    const scan = await scanComposition(project.root, folder);
    const { lintProject } = await import("@hyperframes/lint");
    const absolute = await resolveNewProjectPath(project.root, compositionPath(folder));
    const lint = await lintProject(absolute, undefined, { host: "cli" }).catch((error: Error) => ({
      results: [],
      totalErrors: 1,
      totalWarnings: 0,
      failure: error.message,
    }));
    // The lint names a file inside the composition, or by its absolute path: either way, answered project-relative.
    const named = (file: string) =>
      `${compositionPath(folder)}/${(path.isAbsolute(file) ? path.relative(absolute, file) : file).split(path.sep).join("/")}`;
    const findings = lint.results
      .flatMap((entry) =>
        entry.result.findings.map((finding) => ({
          file: named(finding.file ?? entry.file),
          line: finding.line ?? null,
          severity: finding.severity,
          code: finding.code,
          message: finding.message,
          fix: finding.fixHint ?? null,
        })),
      )
      .filter((finding) => finding.severity !== "info" && !readsProjectMedia(finding, scan) && !usesValrynFonts(finding));
    await explainRootNotFirst(findings, project.root);
    return {
      ok: !scan.problems.length && !findings.some((finding) => finding.severity === "error") && !("failure" in lint),
      problems: scan.problems,
      lint: findings,
      ...("failure" in lint ? { lint_failure: lint.failure } : {}),
      files: scan.files.length,
      reads_from_project: scan.external.map((file) => file.path),
    };
  },
});

/**
 * A lint finding about a composition reading project media, which Valryn
 * allows and stages for the render itself: HyperFrames' lint takes the
 * composition folder for the whole project, so it calls a `../` path above it
 * an error, and a file there missing. Valryn's own scan already reports any
 * such path that leaves the project or names no file, so these say nothing
 * more. A missing file is dropped only when every path it names is one the
 * scan found in the project.
 */
function readsProjectMedia(finding: { file: string; code: string; message: string }, scan: CompositionScan): boolean {
  if (finding.code === "invalid_parent_traversal_in_asset_path") return true;
  if (finding.code !== "missing_local_asset") return false;
  const listed = /not found in the project: (.+?)\.(?:\s|$)/.exec(finding.message)?.[1].split(/,\s*/) ?? [];
  const from = path.posix.dirname(finding.file);
  return (
    listed.length > 0 &&
    listed.every(
      (entry) =>
        scan.references.some((reference) => reference.file === finding.file && reference.raw.trim() === entry.trim()) ||
        scan.external.some((file) => file.path === path.posix.normalize(path.posix.join(from, entry.trim()))),
    )
  );
}

type LintFinding = { file: string; line: number | null; severity: string; code: string; message: string; fix: string | null };

/**
 * HyperFrames' lint takes the first element in <body> (past scripts, styles
 * and a plain <svg>) as the composition's root. Markup placed before #root,
 * such as a wrapper for an SVG filter, then reads as a root with no
 * data-composition-id or size, which says nothing of the real cause. When the
 * file does have a root further down, the two findings become one that names
 * the element in the way.
 */
async function explainRootNotFirst(findings: LintFinding[], root: string): Promise<void> {
  const files = new Set(findings.filter((finding) => finding.code.startsWith("root_missing_")).map((finding) => finding.file));
  for (const file of files) {
    const html = await readFile(await resolveProjectPath(root, file), "utf8").catch(() => null);
    const first = html ? firstBodyElement(html) : null;
    const real = html ? /<[a-zA-Z][\w-]*\b[^>]*\sdata-composition-id\s*=/.exec(html) : null;
    if (!html || !first || !real || real.index <= first.index) continue;
    const lineOf = (index: number) => html.slice(0, index).split("\n").length;
    const at = findings.findIndex((finding) => finding.file === file && finding.code.startsWith("root_missing_"));
    const kept = findings.filter((finding) => !(finding.file === file && finding.code.startsWith("root_missing_")));
    kept.splice(at, 0, {
      file,
      line: lineOf(first.index),
      severity: "error",
      code: "markup_before_root",
      message: `${first.tag} at line ${lineOf(first.index)} comes before the composition root (the element with data-composition-id, line ${lineOf(real.index)}). The lint and the renderer take the first element in <body> as the root, so this one reads as a root with no data-composition-id or size.`,
      fix: "Move it inside the root (for example as its last child), or put the root first in <body>. A plain <svg> holding filters may stay before it.",
    });
    findings.splice(0, findings.length, ...kept);
  }
}

/** The first element in <body> the lint would take as the root: past script, style, meta, link and title, and any <svg> that is not itself a root. */
function firstBodyElement(html: string): { index: number; tag: string } | null {
  const body = /<body\b[^>]*>/i.exec(html);
  const tag = /<([a-zA-Z][\w-]*)\b[^>]*>/g;
  tag.lastIndex = body ? body.index + body[0].length : 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    const name = match[1].toLowerCase();
    if (name === "body") continue;
    if (
      ["script", "style", "meta", "link", "title"].includes(name) ||
      (name === "svg" && !/\sdata-(composition-id|width|height)\s*=/.test(match[0]))
    ) {
      if (name === "meta" || name === "link" || match[0].endsWith("/>")) continue;
      const close = html.toLowerCase().indexOf(`</${name}`, tag.lastIndex);
      if (close < 0) return null;
      tag.lastIndex = close;
      continue;
    }
    return { index: match.index, tag: match[0].length > 80 ? `${match[0].slice(0, 77)}...` : match[0] };
  }
  return null;
}

/**
 * A lint finding about font families the composition names without its own
 * @font-face, when Valryn's /_valryn/fonts/fonts.css declares every one of
 * them: the lint cannot read that stylesheet, which the render serves.
 */
function usesValrynFonts(finding: { code: string; message: string }): boolean {
  if (finding.code !== "font_family_without_font_face") return false;
  const named =
    /declaration: (.+?)\.(?:\s|$)/
      .exec(finding.message)?.[1]
      .split(/,\s*/)
      .map((family) => family.trim().toLowerCase()) ?? [];
  const served = new Set(motionFonts().map((font) => font.family.toLowerCase()));
  return named.length > 0 && named.every((family) => served.has(family));
}

/** Renders already landed from this composition at these settings, by source hash. */
async function existingRenders(root: string, hash: string): Promise<string[]> {
  const found: string[] = [];
  const scanFolder = async (folder: string) => {
    for (const name of await readdir(await resolveNewProjectPath(root, folder)).catch(() => [] as string[])) {
      if (!name.endsWith(".json")) continue;
      try {
        const sidecar = JSON.parse(await readFile(path.join(await resolveNewProjectPath(root, folder), name), "utf8"));
        if (sidecar.model === "hyperframes" && sidecar.settings?.hash === hash) found.push(`${folder}/${name.replace(/\.json$/, "")}`);
      } catch {
        /* Not a sidecar. */
      }
    }
  };
  await scanFolder("cut/overlays");
  const scan = await scanProject(root);
  for (const shot of scan.scenes.flatMap((scene) => scene.shots)) await scanFolder(`${shot.path}/takes`);
  return found;
}

export const renderMotion = defineOp({
  name: "render_motion",
  description:
    "Render a composition with HyperFrames, on this machine, free, in a sandbox with no network. target take: a composition in a shot's motion/ folder becomes a take of that shot (model hyperframes; the newest take is current as always). target overlay: a transparent WebM in cut/overlays/, for add_layer_clip. A render of an unchanged composition at the same settings is reported as existing and not made again; to make it anyway, call again with rerender: true. Queued as a motion_render job; wait_for_jobs gives the file.",
  kind: "job",
  input: {
    composition,
    variables,
    target: z.enum(["take", "overlay"]),
    format: z.enum(["mp4", "webm"]).optional().describe("Default: webm (with transparency) for an overlay, mp4 for a take."),
    quality: z.enum(["draft", "standard", "high"]).optional(),
    rerender: z.boolean().optional(),
  },
  run: async ({ composition: folder, variables: values, target, format, quality, rerender }, { project, db }) => {
    if (target === "take" && !/^scenes\/[^/]+\/shots\/[^/]+\/motion\//.test(folder))
      throw opError(400, "Only a composition in a shot's motion/ folder renders as a take.");
    const scan = await scanComposition(project.root, folder);
    if (scan.problems.length)
      throw opError(
        400,
        `The composition cannot render (${scan.problems.length} problem${scan.problems.length === 1 ? "" : "s"}; run check_motion for all): ${scan.problems[0].file}:${scan.problems[0].line} ${scan.problems[0].message}`,
      );
    const settings = {
      target,
      format: format ?? (target === "overlay" ? "webm" : "mp4"),
      fps: 24,
      quality: quality ?? "high",
      variables: values ?? {},
    };
    const hash = compositionHash(scan, settings);
    const existing = await existingRenders(project.root, hash);
    if (existing.length && !rerender)
      return {
        status: "exists",
        paths: existing,
        job_id: null,
        note: "Nothing changed since this render. Call again with rerender: true to make another.",
      };
    const queued = enqueueMotionRender({ projectId: project.id, composition: compositionPath(folder), hash, settings, db });
    return { status: queued.reused ? "already_queued" : "queued", job_id: queued.jobId, estimate_usd: 0 };
  },
});

export const snapshotMotion = defineOp({
  name: "snapshot_motion",
  description:
    "Review a composition without a full render: a draft render's frames at the given times as one contact sheet under .valryn/previews/ (disposable). A time at the end is its last frame (the result's times_s says which were used); a time past the end fails the job with the length. Free; queued as a motion_render job. Look at the image (the job's output_path) before render_motion.",
  kind: "job",
  input: { composition, variables, times_s: z.array(z.number().min(0)).min(1).max(8) },
  run: async ({ composition: folder, variables: values, times_s }, { project, db }) => {
    const scan = await scanComposition(project.root, folder);
    if (scan.problems.length)
      throw opError(
        400,
        `The composition cannot render (${scan.problems.length} problem${scan.problems.length === 1 ? "" : "s"}; run check_motion for all): ${scan.problems[0].file}:${scan.problems[0].line} ${scan.problems[0].message}`,
      );
    const settings = { target: "preview", format: "mp4", fps: 24, quality: "draft", variables: values ?? {} };
    const queued = enqueueMotionRender({
      projectId: project.id,
      composition: compositionPath(folder),
      hash: compositionHash(scan, { ...settings, times_s }),
      settings,
      timesS: times_s,
      db,
    });
    return { status: queued.reused ? "already_queued" : "queued", job_id: queued.jobId };
  },
});

export const listMotion = defineOp({
  name: "list_motion",
  description:
    "The project's motion compositions (cut/motion/ and shots' motion/ folders), each with the catalog items and Valryn fonts it uses and the renders made from it; a render's stale says whether the composition reads other files now than it was made from (edited, or a takes/current that plays a newer take), so it should be rendered again. other_films lists the catalog items and fonts the five most recently opened other projects used, so this film's graphics can differ from theirs.",
  kind: "read",
  input: {},
  run: async (_input, { project, db }) => {
    const folders = await compositionFolders(project.root);
    const renders = await compositionRenders(project.root);
    const compositions = await Promise.all(
      folders.map(async (folder) => {
        const scan = await scanComposition(project.root, folder).catch(() => null);
        return {
          path: folder,
          ...(await compositionUsage(project.root, folder)),
          renders: renders
            .filter((render) => render.composition === folder)
            .map(({ modifiedMs: _modified, references, ...render }) => ({ ...render, stale: scan && renderIsStale({ references }, scan) })),
        };
      }),
    );
    const other_films = [];
    for (const other of listProjectRoots(db)
      .filter((entry) => entry.project_id !== project.id)
      .slice(0, OTHER_FILMS)) {
      try {
        const usage = await Promise.all(
          (await compositionFolders(other.absolute_path)).map((folder) => compositionUsage(other.absolute_path, folder)),
        );
        other_films.push({
          name: other.name,
          last_opened_at: other.last_opened_at,
          catalog_items: [...new Set(usage.flatMap((entry) => entry.catalog_items))],
          fonts: [...new Set(usage.flatMap((entry) => entry.fonts))],
        });
      } catch {
        /* A folder that is gone or unreadable says nothing about its graphics. */
      }
    }
    return { compositions, other_films };
  },
});

export const deleteMotion = defineOp({
  name: "delete_motion",
  description:
    "Only when the user asks: move a composition folder (its HTML, styles and assets) to OS Trash. Renders made from it stay; delete those with delete_media. Refused while a render or snapshot of it is queued or running.",
  kind: "write",
  input: { composition },
  run: async ({ composition: folder }, { project, db }) => {
    const clean = compositionPath(folder);
    if (
      !(await resolveProjectPath(project.root, `${clean}/index.html`).then(
        () => true,
        () => false,
      ))
    )
      throw opError(404, `${clean} is not a composition in this project; list_motion lists them.`);
    const active = db
      .prepare(
        "SELECT 1 FROM jobs WHERE project_id = ? AND type = 'motion_render' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ?",
      )
      .get(project.id, clean);
    if (active) throw opError(409, "A render or snapshot of this composition is queued or running. Cancel or finish it first.");
    editProject(project.id, db).trash([clean]);
    return { deleted: true, composition: clean, destination: "system_trash" };
  },
});

/** How many other films list_motion reports, most recently opened first. */
const OTHER_FILMS = 5;
