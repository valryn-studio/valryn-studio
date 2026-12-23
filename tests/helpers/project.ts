import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getDb } from "../../src/server/db/connection";
import { getProject, type Project } from "../../src/server/db/accessors/projects";
import { MEDIA_ROOT } from "../../src/server/media/paths";
import { projectModel } from "../../src/server/project-fs/model";
import { editProject } from "../../src/server/project-fs/edit";
import { coerceAspectRatio, coerceImageQuality, coerceVideoQuality } from "../../src/media/dims";

/** Where test project folders are made; cleared before and after a run (tests/global-setup.ts). */
export const TEST_PROJECTS_DIR =
  process.env.VALRYN_TEST_PROJECTS_DIR ?? path.join(os.tmpdir(), "valryn-test-projects", String(process.pid));

/**
 * A registered project folder, as opening one leaves it: valryn.json, an
 * optional script.md, the empty collection folders, and its registration.
 */
export function createProject(
  input: {
    name: string;
    aspect_ratio?: string;
    video_quality?: string;
    image_quality?: string;
    style_preset?: string;
    audio_dialogue?: "native" | "post";
    audio_music?: "native" | "post";
    audio_sfx?: "native" | "post";
    script_text?: string | null;
  },
  db: Database.Database = getDb(),
): Project {
  fs.mkdirSync(TEST_PROJECTS_DIR, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(TEST_PROJECTS_DIR, "project-")));
  const id = randomUUID();
  fs.writeFileSync(
    path.join(root, "valryn.json"),
    `${JSON.stringify(
      {
        format: 1,
        id,
        name: input.name,
        aspect_ratio: coerceAspectRatio(input.aspect_ratio),
        video_quality: coerceVideoQuality(input.video_quality),
        image_quality: coerceImageQuality(input.image_quality),
        style_preset: input.style_preset || "cinematic",
        ...(input.audio_dialogue ? { audio_dialogue: input.audio_dialogue } : {}),
        ...(input.audio_music ? { audio_music: input.audio_music } : {}),
        ...(input.audio_sfx ? { audio_sfx: input.audio_sfx } : {}),
      },
      null,
      2,
    )}\n`,
  );
  if (input.script_text) fs.writeFileSync(path.join(root, "script.md"), input.script_text);
  for (const folder of [
    "characters",
    "locations",
    "objects",
    "scenes",
    "exports",
    "notes",
    "unassigned/images",
    "unassigned/videos",
    "unassigned/audio",
  ]) {
    fs.mkdirSync(path.join(root, ...folder.split("/")), { recursive: true });
  }
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, ?, ?)").run(
    id,
    root,
    input.name,
    new Date().toISOString(),
  );
  return getProject(id, db)!;
}

/** The folder a test project lives in. */
export function projectRoot(projectId: string, db: Database.Database = getDb()): string {
  const row = db.prepare("SELECT absolute_path FROM project_roots WHERE project_id = ?").get(projectId) as
    { absolute_path: string } | undefined;
  if (!row) throw new Error(`Project ${projectId} is not registered.`);
  return row.absolute_path;
}

function writeJson(projectId: string, relative: string, value: Record<string, unknown>, db?: Database.Database): void {
  const absolute = path.join(projectRoot(projectId, db), ...relative.split("/"));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`);
}

function nextNumber(projectId: string, parent: string, db?: Database.Database): string {
  const absolute = path.join(projectRoot(projectId, db), ...parent.split("/"));
  fs.mkdirSync(absolute, { recursive: true });
  return String(fs.readdirSync(absolute).length + 1).padStart(2, "0");
}

/** A scene folder with its scene.json, numbered after the last. */
export function writeScene(
  projectId: string,
  name: string,
  fields: Record<string, unknown> = {},
  db?: Database.Database,
): { id: string; folder: string } {
  const id = typeof fields.id === "string" ? fields.id : randomUUID();
  const folder = `scenes/${nextNumber(projectId, "scenes", db)}-${id.slice(0, 8)}`;
  writeJson(projectId, `${folder}/scene.json`, { id, name, ...fields }, db);
  fs.mkdirSync(path.join(projectRoot(projectId, db), ...folder.split("/"), "shots"), { recursive: true });
  return { id, folder };
}

/** A character, location, or object folder with its entity file. */
export function writeAsset(
  projectId: string,
  kind: "character" | "location" | "object",
  name: string,
  fields: Record<string, unknown> = {},
  db?: Database.Database,
): { id: string; folder: string } {
  const id = typeof fields.id === "string" ? fields.id : randomUUID();
  const folder = `${kind}s/${id.slice(0, 8)}`;
  writeJson(projectId, `${folder}/${kind}.json`, { id, name, ...fields }, db);
  return { id, folder };
}

/** A shot folder in a scene, with its shot.json. */
export function writeShot(
  projectId: string,
  sceneFolder: string,
  fields: Record<string, unknown> = {},
  db?: Database.Database,
): { id: string; folder: string } {
  const id = typeof fields.id === "string" ? fields.id : randomUUID();
  const folder = `${sceneFolder}/shots/${nextNumber(projectId, `${sceneFolder}/shots`, db)}-${id.slice(0, 8)}`;
  writeJson(projectId, `${folder}/shot.json`, { id, duration_s: 5, action: "", ...fields }, db);
  return { id, folder };
}

/**
 * A file staged in the app media directory, as an upload or a provider
 * output is before it is filed into the project folder. Returns its stored path.
 */
export function stageFile(projectId: string, name: string, bytes: string | Buffer = `staged-${name}`): string {
  const directory = path.join(MEDIA_ROOT, projectId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, name), bytes);
  return `/data/assets/${projectId}/${name}`;
}

/** A video or audio file of the project, as the libraries list it, or undefined. */
export function generationOf(projectId: string, id: string, db: Database.Database = getDb()) {
  return projectModel(projectId, db)?.generations.find((item) => item.id === id);
}

/** A still of the project, as the libraries list it, or undefined. */
export function imageOf(projectId: string, id: string, db: Database.Database = getDb()) {
  return projectModel(projectId, db)?.images.find((item) => item.id === id);
}

/** An unassigned video in the project folder, ready to be added to a shot. */
export function addUnassignedVideo(projectId: string, db?: Database.Database, sidecar: Record<string, unknown> = {}): string {
  const name = `take-${randomUUID().slice(0, 8)}.mp4`;
  return writeProjectMedia(projectId, `unassigned/videos/${name}`, sidecar, { db }).id;
}

/** Read a project file as JSON. */
export function readProjectJson(projectId: string, relative: string, db?: Database.Database): any {
  return JSON.parse(fs.readFileSync(path.join(projectRoot(projectId, db), ...relative.split("/")), "utf8"));
}

/**
 * Write a media file and its sidecar into a project folder, as a render or an
 * upload would leave them. Returns the file's project-relative path and id.
 */
export function writeProjectMedia(
  projectId: string,
  relative: string,
  sidecar: Record<string, unknown> = {},
  options: { bytes?: string | Buffer; db?: Database.Database; noSidecar?: boolean } = {},
): { path: string; id: string; stored: string } {
  const root = projectRoot(projectId, options.db);
  const absolute = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, options.bytes ?? `bytes-of-${relative}`);
  const extension = path.extname(relative).toLowerCase();
  const kind = [".mp4", ".mov", ".webm"].includes(extension)
    ? "video"
    : [".mp3", ".wav", ".m4a", ".flac"].includes(extension)
      ? "audio"
      : "image";
  const id = typeof sidecar.id === "string" ? sidecar.id : randomUUID();
  if (!options.noSidecar) {
    const folder = path.posix.basename(path.posix.dirname(relative));
    const role =
      folder === "takes"
        ? "take"
        : folder === "storyboards"
          ? "opening"
          : folder === "audio"
            ? "speech"
            : folder === "videos"
              ? relative.startsWith("unassigned/")
                ? "take"
                : "turnaround"
              : relative.startsWith("characters/")
                ? "sheet"
                : "view";
    fs.writeFileSync(
      absolute.slice(0, -extension.length) + ".json",
      `${JSON.stringify(
        {
          id,
          kind,
          role,
          created_at: new Date().toISOString(),
          origin: "valryn",
          ...sidecar,
        },
        null,
        2,
      )}\n`,
    );
  }
  return { path: relative, id, stored: `/project-media/${projectId}/${relative}` };
}

/** Trash one media file and its sidecar as every delete path does; true when it was this project's and went. */
export function trashFile(id: string, projectId: string, db: Database.Database = getDb()): boolean {
  if (!projectModel(projectId, db)?.media.has(id)) return false;
  return editProject(projectId, db).trashMedia([id]) > 0;
}
