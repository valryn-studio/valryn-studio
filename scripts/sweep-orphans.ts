/*
  Report media files nothing will use, and optionally remove them.

  The app's media directory (data/assets) only stages files on their way into
  a project folder: an upload, or a job's output before it lands. A staged file
  that no queued or running job still names is left over. In project folders,
  a media file with no sidecar is reported (it may simply have been imported
  by hand), as is a temporary file an interrupted write left behind.

  Run with --quarantine <dir> to move the staged leftovers somewhere
  reversible, or --apply to delete them. Without either, nothing is touched.
*/
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { MEDIA_ROOT, resolveStoredMediaPath } from "../src/server/media/paths";
import { thumbnailPathFor } from "../src/server/media/video-thumb";

const apply = process.argv.includes("--apply");
const quarantineAt = process.argv.includes("--quarantine") ? process.argv[process.argv.indexOf("--quarantine") + 1] : null;
const db = new Database("data/valryn.db", { readonly: true });

console.log("=== Staged media (data/assets) ===");
const referenced = new Set<string>();
const add = (stored: unknown) => {
  if (typeof stored !== "string" || !stored.startsWith("/data/assets/")) return;
  const absolute = resolveStoredMediaPath(stored);
  referenced.add(absolute);
  const thumb = thumbnailPathFor(absolute);
  if (thumb) referenced.add(thumb);
};
// Every stored path a live job's params carry: its inputs and anything staged for it.
const walkParams = (value: unknown): void => {
  if (typeof value === "string") add(value);
  else if (Array.isArray(value)) value.forEach(walkParams);
  else if (value && typeof value === "object") Object.values(value).forEach(walkParams);
};
for (const r of db.prepare("SELECT params_json FROM jobs WHERE status IN ('queued', 'running')").all() as any[]) {
  try {
    walkParams(JSON.parse(r.params_json));
  } catch {
    /* unreadable params name nothing */
  }
}

/** Bytes under a folder, or 0 when it is missing. */
function folderBytes(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? folderBytes(full) : fs.statSync(full).size;
  }
  return total;
}

const onDisk: string[] = [];
const walk = (dir: string) => {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    entry.isDirectory() ? walk(full) : onDisk.push(full);
  }
};
walk(MEDIA_ROOT);

const orphans = onDisk.filter((f) => !referenced.has(f));
const bytes = orphans.reduce((sum, f) => sum + fs.statSync(f).size, 0);

console.log(`files on disk:   ${onDisk.length}`);
console.log(`in use by a job: ${onDisk.length - orphans.length}`);
console.log(`unreferenced:    ${orphans.length}  (${(bytes / 1048576).toFixed(1)} MB)`);
for (const f of orphans) console.log(`  ${path.relative(MEDIA_ROOT, f)}  ${(fs.statSync(f).size / 1048576).toFixed(2)} MB`);

// Per-project folder orphans
console.log("\n=== Project Roots ===");
const projectRoots = db.prepare("SELECT project_id, name, absolute_path FROM project_roots").all() as Array<{
  project_id: string;
  name: string;
  absolute_path: string;
}>;

const MEDIA_EXTS = new Set([".mp4", ".mov", ".webm", ".png", ".jpg", ".jpeg", ".webp", ".mp3", ".wav", ".m4a", ".flac"]);

for (const proj of projectRoots) {
  if (!fs.existsSync(proj.absolute_path)) {
    console.log(`\nProject: ${proj.name} (${proj.project_id}) - FOLDER MISSING: ${proj.absolute_path}`);
    continue;
  }
  const projFiles: string[] = [];
  const walkProject = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".claude") continue;
      const full = path.join(dir, entry.name);
      // Contact sheets and image notes are documented files that carry no sidecar; neither do an upscale's
      // kept segments (.valryn/upscale), QA bundles (.valryn/qa), face reports (.valryn/faces) or a motion composition's own sources (cut/motion, a shot's motion/).
      const rel = path.relative(proj.absolute_path, full).split(path.sep).join("/");
      if (rel === ".valryn/previews" || rel === ".valryn/upscale" || rel === ".valryn/qa" || rel === ".valryn/faces" || rel === "notes")
        continue;
      if (entry.isDirectory() && (rel === "cut/motion" || /^scenes\/[^/]+\/shots\/[^/]+\/motion$/.test(rel))) continue;
      if (entry.isDirectory()) walkProject(full);
      else projFiles.push(full);
    }
  };
  walkProject(proj.absolute_path);

  const projOrphans: string[] = [];
  for (const f of projFiles) {
    const base = path.basename(f);
    // Temp files an interrupted write left: the landing's `.valryn-<id>.json` and the atomic writers' `<name>.valryn-<id>.tmp`.
    if (/^\.valryn-[0-9a-f-]{36}\.(json|tmp)$/.test(base) || /\.valryn-[0-9a-f-]{36}\.tmp$/.test(base)) {
      projOrphans.push(f);
      continue;
    }
    const ext = path.extname(f).toLowerCase();
    if (MEDIA_EXTS.has(ext)) {
      const sidecar = path.join(path.dirname(f), `${path.basename(f, ext)}.json`);
      if (!fs.existsSync(sidecar)) {
        projOrphans.push(f);
      }
    }
  }

  const projBytes = projOrphans.reduce((sum, f) => sum + fs.statSync(f).size, 0);
  console.log(`\nProject: ${proj.name} [${proj.absolute_path}]`);
  console.log(`  total files:    ${projFiles.length}`);
  console.log(`  no sidecar or temporary: ${projOrphans.length} (${(projBytes / 1048576).toFixed(2)} MB)`);
  for (const f of projOrphans) {
    console.log(`    ${path.relative(proj.absolute_path, f)} (${(fs.statSync(f).size / 1024).toFixed(1)} KB)`);
  }
  // Disposable folders the app keeps for itself: reported so their size is seen, never touched here.
  for (const rel of [".valryn/upscale", ".valryn/previews", ".valryn/qa", ".valryn/faces", ".valryn/history"]) {
    const size = folderBytes(path.join(proj.absolute_path, ...rel.split("/")));
    if (size) console.log(`  ${rel}: ${(size / 1048576).toFixed(1)} MB (disposable)`);
  }
}

console.log("\n=== Caches (rebuilt on demand; FAL voice embeddings cost a new clone) ===");
const cacheRoot = process.env.VALRYN_CACHE_DIR ? path.resolve(process.env.VALRYN_CACHE_DIR) : path.resolve("data", "cache");
for (const entry of fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot, { withFileTypes: true }) : []) {
  if (entry.isDirectory()) console.log(`  ${entry.name}: ${(folderBytes(path.join(cacheRoot, entry.name)) / 1048576).toFixed(1)} MB`);
}

if (quarantineAt) {
  let moved = 0;
  for (const f of orphans) {
    const target = path.join(quarantineAt, path.relative(MEDIA_ROOT, f));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.renameSync(f, target);
      moved++;
    } catch (err) {
      console.error(`could not move ${f}:`, err);
    }
  }
  console.log(`\nmoved ${moved} file(s) to ${quarantineAt}, freeing ${(bytes / 1048576).toFixed(1)} MB`);
} else if (apply) {
  let removed = 0;
  for (const f of orphans) {
    try {
      fs.unlinkSync(f);
      removed++;
    } catch (err) {
      console.error(`could not remove ${f}:`, err);
    }
  }
  console.log(`\nremoved ${removed} file(s), reclaiming ${(bytes / 1048576).toFixed(1)} MB`);
} else {
  console.log("\nDry run. Pass --quarantine <dir> to move them, or --apply to delete them.");
}
db.close();
