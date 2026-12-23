import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { installRoot } from "../install-root";
import { BUNDLED_DIR, BUNDLED_TOOLS, PACKS_DIR, PACK_DIRS, bundledToolPath, packDirPath } from "../install-layout.mjs";

export { BUNDLED_DIR, BUNDLED_TOOLS, PACKS_DIR, PACK_DIRS, bundledToolPath, packDirPath };

export type BundledTool = (typeof BUNDLED_TOOLS)[number];
export type PackDir = (typeof PACK_DIRS)[number];
export type InstallGroup = typeof BUNDLED_DIR | typeof PACKS_DIR;

export interface MigrationFailure {
  name: BundledTool | PackDir;
  group: InstallGroup;
  from: string;
  to: string;
  error: string;
}

export interface MigrationSummary {
  moved: Array<{ name: BundledTool | PackDir; group: InstallGroup; from: string; to: string }>;
  bothExist: Array<{ name: BundledTool | PackDir; group: InstallGroup; legacy: string; current: string }>;
  failed: MigrationFailure[];
}

export interface MigrationDeps {
  exists?: (target: string) => boolean;
  mkdir?: (target: string) => void;
  rename?: (from: string, to: string) => void;
}

const ALL_ENTRIES: ReadonlyArray<{ name: BundledTool | PackDir; group: InstallGroup }> = [
  ...BUNDLED_TOOLS.map((name) => ({ name, group: BUNDLED_DIR as InstallGroup })),
  ...PACK_DIRS.map((name) => ({ name, group: PACKS_DIR as InstallGroup })),
];

const ENTRY_GROUP = new Map<string, InstallGroup>(ALL_ENTRIES.map((entry) => [entry.name, entry.group]));

/** Recorded failures from the startup migration, reported in status until a clean restart. */
let recordedFailures: MigrationFailure[] = [];

/** Failures from the last startup folder migration, if any. */
export function installMigrationFailures(): MigrationFailure[] {
  return recordedFailures.map((entry) => ({ ...entry }));
}

/** For tests: clear recorded migration failures. */
export function resetInstallMigrations(): void {
  recordedFailures = [];
}

/**
 * Active directory for a bundled tool or on-demand pack:
 *   1. `<root>/<group>/<name>` when it exists (including when both old and new exist).
 *   2. `<root>/<name>` when the new folder does not exist yet (e.g. a startup rename failed
 *      because a file was locked or ComfyUI was running).
 *   3. `<root>/<group>/<name>` when neither exists yet (the target for fresh installs).
 */
function activeEntryDir(group: InstallGroup, name: BundledTool | PackDir, root = installRoot()): string {
  const current = path.join(root, group, name);
  if (existsSync(current)) return current;
  const legacy = path.join(root, name);
  if (existsSync(legacy)) return legacy;
  return current;
}

/** Active folder for a bundled tool (`bundled/<tool>`, or legacy `<tool>` if migration failed). */
export function bundledDir(tool: BundledTool, root = installRoot()): string {
  return activeEntryDir(BUNDLED_DIR, tool, root);
}

/** Active path to a file inside a bundled tool folder. */
export function bundledFile(tool: BundledTool, ...parts: string[]): string {
  return path.join(bundledDir(tool), ...parts);
}

/** Active folder for a downloaded pack (`packs/<pack>`, or legacy `<pack>` if migration failed). */
export function packDir(pack: PackDir, root = installRoot()): string {
  return activeEntryDir(PACKS_DIR, pack, root);
}

/** Active path to a file inside a downloaded pack folder. */
export function packFile(pack: PackDir, ...parts: string[]): string {
  return path.join(packDir(pack), ...parts);
}

/**
 * Resolve a manifest `host_models` relative `directory` (such as
 * `packs/whisper/models`, `bundled/deep-filter`, or `packs/comfyui/...`)
 * against `root`, honoring any legacy fallback when the folder has not yet
 * been moved into `bundled/` or `packs/`.
 */
export function resolveInstallDir(relativeDir: string, root = installRoot()): string {
  const parts = relativeDir.split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 2 && (parts[0] === BUNDLED_DIR || parts[0] === PACKS_DIR)) {
    const group = parts[0] as InstallGroup;
    const name = parts[1] as BundledTool | PackDir;
    if (ENTRY_GROUP.get(name) === group) {
      return path.join(activeEntryDir(group, name, root), ...parts.slice(2));
    }
  }
  if (parts.length >= 1) {
    const group = ENTRY_GROUP.get(parts[0]);
    if (group) {
      return path.join(activeEntryDir(group, parts[0] as BundledTool | PackDir, root), ...parts.slice(1));
    }
  }
  return path.resolve(root, ...parts);
}

/**
 * Upgrade migration for existing installs.
 *
 * For each legacy root folder (`node/`, `ffmpeg/`, `chrome/`, `deep-filter/`,
 * `yt-dlp/`, `whisper/`, `faces/`, `comfyui/`):
 *   - If only the old folder exists, move it with a same-volume `renameSync`
 *     only — never copy and delete (comfyui/ can hold many GB of user models).
 *   - If the rename fails (locked file, running ComfyUI, cross-device), keep
 *     using the old path, record the failure for status, and delete nothing.
 *   - If both old and new exist, leave both untouched and use the new one.
 */
export function migrateInstallFolders(root = installRoot(), deps: MigrationDeps = {}): MigrationSummary {
  const exists = deps.exists ?? existsSync;
  const mkdir = deps.mkdir ?? ((target: string) => mkdirSync(target, { recursive: true }));
  const rename = deps.rename ?? renameSync;

  const summary: MigrationSummary = { moved: [], bothExist: [], failed: [] };

  for (const { name, group } of ALL_ENTRIES) {
    const legacy = path.join(root, name);
    if (!exists(legacy)) continue;

    const current = path.join(root, group, name);
    if (exists(current)) {
      summary.bothExist.push({ name, group, legacy, current });
      continue;
    }

    try {
      mkdir(path.join(root, group));
      rename(legacy, current);
      summary.moved.push({ name, group, from: legacy, to: current });
    } catch (error) {
      summary.failed.push({
        name,
        group,
        from: legacy,
        to: current,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  recordedFailures = summary.failed;
  return summary;
}

/**
 * Update a Local backend's stored `models_dir` when it still points at the
 * legacy `<root>/comfyui/...` path after `comfyui/` moved into `packs/comfyui/`.
 */
export function reconcileComfyuiBackendPath(db: Database.Database, root = installRoot()): number {
  const legacyPrefix = path.resolve(root, "comfyui");
  const currentPrefix = path.resolve(root, PACKS_DIR, "comfyui");
  if (!existsSync(currentPrefix)) return 0;

  const rows = db.prepare("SELECT id, models_dir FROM backends WHERE kind = 'local' AND models_dir IS NOT NULL").all() as Array<{
    id: string;
    models_dir: string;
  }>;

  let updated = 0;
  for (const row of rows) {
    const resolved = path.resolve(row.models_dir);
    const rel = path.relative(legacyPrefix, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const next = path.join(currentPrefix, rel);
    if (!existsSync(resolved) && existsSync(next)) {
      db.prepare("UPDATE backends SET models_dir = ? WHERE id = ?").run(next, row.id);
      updated++;
    }
  }
  return updated;
}
