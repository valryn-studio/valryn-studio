import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import crypto from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { AUDIO_POLICY_DEFAULTS, projectSchema } from "./format";
import { scaffoldProjectFolder } from "./scaffold";
import { invalidateProjectModel, projectModel } from "./model";
import { pathWithin, resolveProjectPath } from "./paths";
import { closeProjectWatcher } from "./watch";
import { parseProjectJson } from "./json";
import { DEFAULT_PROJECT_BUDGET_USD, dropBudget, setBudget } from "../queue/budget";

export interface ProjectRoot {
  project_id: string;
  absolute_path: string;
  name: string;
  last_opened_at: string;
}

const contains = (parent: string, child: string) => pathWithin(parent, child, { allowRoot: true });

export function assertProjectLocation(
  root: string,
  options: {
    installRoot?: string;
    profileRoot?: string;
    systemRoots?: string[];
  } = {},
): void {
  if (!path.isAbsolute(root)) throw new Error("Project folder must be an absolute path.");
  const project = path.resolve(root);
  const install = path.resolve(options.installRoot ?? process.cwd());
  const profile = path.resolve(options.profileRoot ?? homedir());
  const data = path.join(install, "data");
  const drive = path.parse(project).root;
  const systemRoots =
    options.systemRoots ??
    (process.platform === "win32"
      ? [
          process.env.SystemRoot ?? "C:\\Windows",
          process.env.ProgramFiles ?? "C:\\Program Files",
          process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
        ]
      : ["/etc", "/usr", "/var"]);
  if (
    project === drive ||
    contains(project, install) ||
    contains(install, project) ||
    contains(project, data) ||
    contains(data, project) ||
    project === profile ||
    systemRoots.some((system) => contains(path.resolve(system), project) || contains(project, path.resolve(system)))
  ) {
    throw new Error("Project folder location is not allowed.");
  }
}

export async function registerProjectRoot(
  root: string,
  db: Database.Database = getDb(),
  options?: Parameters<typeof assertProjectLocation>[1],
): Promise<ProjectRoot> {
  const actual = await realpath(root);
  assertProjectLocation(actual, options);
  const source = await resolveProjectPath(actual, "valryn.json");
  const project = projectSchema.parse(parseProjectJson(await readFile(source, "utf8")));
  const opened = new Date().toISOString();
  const wasRegistered = !!db.prepare("SELECT 1 FROM project_roots WHERE project_id = ?").get(project.id);
  // The registration is where the folder is, and what jobs and events belong to; its content is only ever the folder.
  db.prepare(
    `INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        absolute_path = excluded.absolute_path,
        name = excluded.name,
        last_opened_at = excluded.last_opened_at`,
  ).run(project.id, actual, project.name, opened);
  try {
    await scaffoldProjectFolder(actual);
    // A folder that cannot be read is refused now rather than failing on every screen later.
    invalidateProjectModel(project.id);
    projectModel(project.id, db);
    // A new registration starts with the default budget, shown in Settings.
    if (!wasRegistered) setBudget(db, project.id, DEFAULT_PROJECT_BUDGET_USD);
  } catch (error) {
    if (!wasRegistered) db.prepare("DELETE FROM project_roots WHERE project_id = ?").run(project.id);
    throw error;
  }
  return { project_id: project.id, absolute_path: actual, name: project.name, last_opened_at: opened };
}

export function listProjectRoots(db: Database.Database = getDb()): ProjectRoot[] {
  return db.prepare("SELECT * FROM project_roots ORDER BY last_opened_at DESC").all() as ProjectRoot[];
}

/** The Projects page lists recently opened projects first. */
export function touchProjectRoot(projectId: string, db: Database.Database = getDb()): string {
  const opened = new Date().toISOString();
  db.prepare("UPDATE project_roots SET last_opened_at = ? WHERE project_id = ?").run(opened, projectId);
  return opened;
}

export function getProjectRoot(projectId: string, db: Database.Database = getDb()): ProjectRoot | null {
  const entry = db.prepare("SELECT * FROM project_roots WHERE project_id = ?").get(projectId) as ProjectRoot | undefined;
  if (!entry) return null;
  let actual: string;
  try {
    actual = realpathSync.native(entry.absolute_path);
  } catch {
    throw new Error("Project folder is unavailable. Reopen it before continuing.");
  }
  const same = process.platform === "win32" ? actual.toLowerCase() === entry.absolute_path.toLowerCase() : actual === entry.absolute_path;
  if (!same) throw new Error("Project folder moved or changed. Reopen it before continuing.");
  return entry;
}

/** Remove a folder project from Valryn without touching the folder or its files. */
export async function unregisterProjectRoot(projectId: string, db: Database.Database = getDb()): Promise<boolean> {
  // Its jobs, events and budget belong to this registration and go with it.
  const removed = db.transaction(() => {
    dropBudget(db, projectId);
    return db.prepare("DELETE FROM project_roots WHERE project_id = ?").run(projectId);
  })();
  closeProjectWatcher(projectId);
  invalidateProjectModel(projectId);
  return removed.changes > 0;
}

/** Create the project folder and scaffold agent rules, hooks, skill, and schemas. */
export async function createProjectFolder(
  input: {
    parent: string;
    name: string;
    aspect_ratio: string;
    video_quality: string;
    image_quality: string;
    style_preset: string;
    audio_dialogue?: "native" | "post";
    audio_music?: "native" | "post";
    audio_sfx?: "native" | "post";
  },
  db: Database.Database = getDb(),
): Promise<ProjectRoot> {
  const name = input.name.trim();
  if (!name || name === "." || name === ".." || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || name.endsWith(".")) {
    throw new Error("Choose a folder name without path separators or Windows reserved characters.");
  }
  const parent = await realpath(input.parent);
  const target = path.join(parent, name);
  assertProjectLocation(target);
  const project = projectSchema.parse({
    format: 1,
    id: crypto.randomUUID(),
    name,
    aspect_ratio: input.aspect_ratio,
    video_quality: input.video_quality,
    image_quality: input.image_quality,
    style_preset: input.style_preset,
    audio_dialogue: input.audio_dialogue ?? AUDIO_POLICY_DEFAULTS.audio_dialogue,
    audio_music: input.audio_music ?? AUDIO_POLICY_DEFAULTS.audio_music,
    audio_sfx: input.audio_sfx ?? AUDIO_POLICY_DEFAULTS.audio_sfx,
  });
  await mkdir(target);
  try {
    for (const relative of [
      "characters",
      "locations",
      "objects",
      "scenes",
      "exports",
      "notes",
      "voices",
      "unassigned/images",
      "unassigned/videos",
      "unassigned/audio",
    ]) {
      await mkdir(path.join(target, relative), { recursive: true });
    }
    await writeFile(path.join(target, "valryn.json"), `${JSON.stringify(project, null, 2)}\n`, { flag: "wx" });
    await writeFile(path.join(target, "script.md"), "", { flag: "wx" });
    return await registerProjectRoot(target, db);
  } catch (error) {
    // Creation is all-or-nothing; this directory was just created by mkdir above.
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}
