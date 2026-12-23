import type Database from "better-sqlite3";
import { getDb } from "../../db/connection";
import { refused } from "../../errors";
import { folderRelativePath, isStoredProjectMediaPath, storedFolderMediaPath } from "../../media/paths";
import { allMedia } from "../../project-fs/model";
import { type ScannedProject, scanProject } from "../../project-fs/scan";
import { registeredRoot } from "../lib/projects";

/* The project a generation call works on, and what is already on its way for it. */

export interface FolderContext {
  projectId: string;
  scan: ScannedProject;
  db: Database.Database;
}

/** A registered project's folder, freshly scanned, for read-only tools. */
export async function projectScan(project: string, db: Database.Database = getDb()) {
  return (await folderContext(project, db)).scan;
}

export async function folderContext(project: string, db: Database.Database): Promise<FolderContext> {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("valryn.json is missing or invalid. Run validate_project.");
  return { projectId: scan.project.id, scan, db };
}

/** Job targets still queued or running for this project, by shot, asset, and slot. */
export function pendingWork(ctx: FolderContext): Set<string> {
  const rows = ctx.db
    .prepare(
      `SELECT type, params_json FROM jobs
    WHERE project_id = ? AND status IN ('queued', 'running')`,
    )
    .all(ctx.projectId) as Array<{ type: string; params_json: string }>;
  const keys = new Set<string>();
  for (const row of rows) {
    try {
      const folder = JSON.parse(row.params_json)?.folder;
      if (folder?.target_id) keys.add(`${folder.target_id}:${folder.role}`);
    } catch {
      /* A malformed row is not pending folder work. */
    }
  }
  return keys;
}

/**
 * Images a caller sends beside the prompt, as stored paths: each is a
 * project-relative image path, or a stored path this project already owns
 * (the app's attachments). Anything else is refused.
 */
export function referencePaths(ctx: FolderContext, references: string[] | undefined): string[] {
  if (!references?.length) return [];
  const images = new Set(
    allMedia(ctx.scan)
      .filter((media) => media.kind === "image")
      .map((media) => media.path),
  );
  return references.map((reference) => {
    if (folderRelativePath(reference, ctx.projectId) !== null || isStoredProjectMediaPath(reference, ctx.projectId)) return reference;
    const relative = reference.replace(/^\/+/, "");
    if (!images.has(relative))
      throw Object.assign(new Error(`references must be images in this project folder; ${reference} is not one.`), { status: 400 });
    return storedFolderMediaPath(ctx.projectId, relative);
  });
}

/**
 * Stills or video clips a caller sends beside a video shot's conditioning, as
 * stored paths with their media kind. Anything else is refused.
 */
export function videoReferenceAttachments(
  ctx: FolderContext,
  references: string[] | undefined,
): Array<{ file_path: string; kind: "image" | "video" }> {
  if (!references?.length) return [];
  const kinds = new Map<string, "image" | "video">();
  for (const media of allMedia(ctx.scan)) {
    if (media.kind === "image" || media.kind === "video") kinds.set(media.path, media.kind);
  }
  return references.map((reference) => {
    const storedRel = folderRelativePath(reference, ctx.projectId);
    if (storedRel !== null) {
      const kind = kinds.get(storedRel);
      if (!kind)
        throw Object.assign(new Error(`references must be images or videos in this project folder; ${reference} is not one.`), {
          status: 400,
        });
      return { file_path: reference, kind };
    }
    const relative = reference.replace(/^\/+/, "");
    const kind = kinds.get(relative);
    if (!kind)
      throw Object.assign(new Error(`references must be images or videos in this project folder; ${reference} is not one.`), {
        status: 400,
      });
    return { file_path: storedFolderMediaPath(ctx.projectId, relative), kind };
  });
}
