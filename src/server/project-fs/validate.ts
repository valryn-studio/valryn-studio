import { randomUUID } from "node:crypto";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { scanProject, type ProjectIssue, type ScannedProject } from "./scan";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { parseProjectJson } from "./json";
import { CUT_FILE, cutLanguages, readCut, resolveCut } from "./cut";
import { listReviewNotes } from "./drafts";
import { REVIEW_NOTES_FILE } from "./review-notes";
import { layerTracks, type CutFile } from "./format";

async function childFolders(root: string, relative: string): Promise<string[]> {
  try {
    const entries = await readdir(await resolveProjectPath(root, relative), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function knownJsonFiles(root: string): Promise<string[]> {
  const files = ["valryn.json"];
  for (const [collection, filename] of [
    ["characters", "character.json"],
    ["locations", "location.json"],
    ["objects", "object.json"],
  ]) {
    for (const folder of await childFolders(root, collection)) {
      files.push(`${collection}/${folder}/${filename}`);
    }
  }
  for (const folder of await childFolders(root, "scenes")) {
    const scene = `scenes/${folder}`;
    files.push(`${scene}/scene.json`);
    for (const shot of await childFolders(root, `${scene}/shots`)) {
      files.push(`${scene}/shots/${shot}/shot.json`);
    }
  }
  const mediaFolders = ["exports", "voices", "cut/audio", "unassigned/images", "unassigned/videos", "unassigned/audio"];
  for (const collection of ["characters", "locations", "objects"]) {
    for (const folder of await childFolders(root, collection)) {
      for (const kind of ["images", "videos", "audio"]) mediaFolders.push(`${collection}/${folder}/${kind}`);
    }
  }
  for (const scene of await childFolders(root, "scenes")) {
    // A scene's own music and sound cues.
    mediaFolders.push(`scenes/${scene}/audio`);
    for (const shot of await childFolders(root, `scenes/${scene}/shots`)) {
      for (const kind of ["storyboards", "audio", "takes"]) {
        mediaFolders.push(`scenes/${scene}/shots/${shot}/${kind}`);
      }
    }
  }
  for (const folder of mediaFolders) {
    try {
      const entries = await readdir(await resolveProjectPath(root, folder), { withFileTypes: true });
      const names = new Set(entries.map((entry) => entry.name));
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.endsWith(".json")) continue;
        const sidecar = `${path.parse(entry.name).name}.json`;
        if (names.has(sidecar)) files.push(`${folder}/${sidecar}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return files;
}

async function fixIds(root: string): Promise<void> {
  const seen = new Set<string>();
  for (const relative of await knownJsonFiles(root)) {
    let source: string;
    try {
      source = await resolveProjectPath(root, relative);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let value: unknown;
    try {
      value = parseProjectJson(await readFile(source, "utf8"));
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (z.uuid().safeParse(record.id).success && !seen.has(record.id as string)) {
      seen.add(record.id as string);
      continue;
    }
    const replacement = randomUUID();
    record.id = replacement;
    seen.add(replacement);
    const temporary = await resolveNewProjectPath(root, `${relative}.tmp-${randomUUID()}`);
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, source);
  }
}

function addDuplicateIssues(scan: ScannedProject, issues: ProjectIssue[]): void {
  const seen = new Map<string, string>();
  const add = (id: string, file: string) => {
    const first = seen.get(id);
    if (first) issues.push({ path: file, pointer: "/id", message: `Duplicate id; first used in ${first}.` });
    else seen.set(id, file);
  };
  if (scan.project) add(scan.project.id, "valryn.json");
  for (const entity of [...scan.characters, ...scan.locations, ...scan.objects]) {
    add(entity.data.id, `${entity.path}/${entity.path.split("/")[0].slice(0, -1)}.json`);
    for (const media of entity.media) if (media.sidecar) add(media.sharedId ?? media.sidecar.id, media.path.replace(/\.[^.]+$/, ".json"));
  }
  for (const scene of scan.scenes) {
    add(scene.data.id, `${scene.path}/scene.json`);
    for (const media of scene.media) if (media.sidecar) add(media.sharedId ?? media.sidecar.id, media.path.replace(/\.[^.]+$/, ".json"));
    for (const shot of scene.shots) {
      add(shot.data.id, `${shot.path}/shot.json`);
      for (const media of shot.media) if (media.sidecar) add(media.sharedId ?? media.sidecar.id, media.path.replace(/\.[^.]+$/, ".json"));
    }
  }
  for (const media of [...scan.unassigned, ...scan.cut, ...scan.overlays, ...scan.voices, ...scan.exports]) {
    if (media.sidecar) add(media.sharedId ?? media.sidecar.id, media.path.replace(/\.[^.]+$/, ".json"));
  }
}

async function addReferenceIssues(scan: ScannedProject, issues: ProjectIssue[]): Promise<void> {
  const assets = new Set([...scan.characters, ...scan.locations, ...scan.objects].map((asset) => asset.data.name));
  const exists = async (owner: string, selected: string, file: string, pointer: string) => {
    try {
      await resolveProjectPath(scan.root, `${owner}/${selected}`);
    } catch {
      issues.push({ path: file, pointer, message: `Missing or unsafe media: ${selected}` });
    }
  };
  /** A conditioning file is named from the shot's folder or, as intake reads it too, from the project's. */
  const conditioned = async (shot: string, selected: string, file: string, pointer: string) => {
    const fromProject = await resolveProjectPath(scan.root, selected).catch(() => null);
    if (!fromProject) await exists(shot, selected, file, pointer);
  };
  for (const entity of [...scan.characters, ...scan.locations, ...scan.objects]) {
    if (entity.data.favorite)
      await exists(entity.path, entity.data.favorite, `${entity.path}/${entity.path.split("/")[0].slice(0, -1)}.json`, "/favorite");
  }
  for (const scene of scan.scenes)
    for (const shot of scene.shots) {
      const file = `${shot.path}/shot.json`;
      if (shot.data.pinned_take) await exists(shot.path, shot.data.pinned_take, file, "/pinned_take");
      const conditioning = shot.data.conditioning;
      if (conditioning?.mode === "start" || conditioning?.mode === "start_end") {
        await conditioned(shot.path, conditioning.start, file, "/conditioning/start");
        if (conditioning.mode === "start_end") await conditioned(shot.path, conditioning.end, file, "/conditioning/end");
      }
      for (const [kind, names] of Object.entries(shot.data.cast ?? {})) {
        for (const name of names) {
          if (!assets.has(name)) issues.push({ path: file, pointer: `/cast/${kind}`, message: `Unknown asset: ${name}` });
        }
      }
    }
}

/** `fix` only assigns missing or duplicate UUIDs. It never rewrites other fields. */
export async function validateProject(root: string, options: { fix?: boolean } = {}): Promise<ProjectIssue[]> {
  if (options.fix) await fixIds(root);
  const scan = await scanProject(root);
  const issues = [...scan.issues];
  addDuplicateIssues(scan, issues);
  await addRetiredKeyIssues(root, issues);
  await addReferenceIssues(scan, issues);
  await addCutIssues(root, issues);
  await listReviewNotes(root, {}).catch((error: Error) =>
    issues.push({ path: REVIEW_NOTES_FILE, pointer: "", message: error.message.replace(`${REVIEW_NOTES_FILE}: `, "") }),
  );
  return issues;
}

/*
  valryn.json keys that were renamed. The format keeps keys it does not know,
  so an old name would otherwise be dropped without a word.
*/
const RETIRED_PROJECT_KEYS: Record<string, string> = { default_voice: "narrator" };

async function addRetiredKeyIssues(root: string, issues: ProjectIssue[]) {
  const text = await readFile(path.join(root, "valryn.json"), "utf8").catch(() => null);
  if (text === null) return;
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return;
  }
  if (!data || typeof data !== "object") return;
  for (const [old, now] of Object.entries(RETIRED_PROJECT_KEYS)) {
    if (Object.hasOwn(data, old))
      issues.push({ path: "valryn.json", pointer: `/${old}`, message: `${old} is now ${now}; rename the key, or it is ignored.` });
  }
}

/** cut.json, when there is one: its schema, its shots and takes, every cue that cannot be placed, and subtitles that do not read. */
async function addCutIssues(root: string, issues: ProjectIssue[]) {
  try {
    const cut = await readCut(root);
    if (!cut.exists) return;
    const languages = cutLanguages(cut.cut);
    const reported = new Set<string>();
    for (const language of languages.length ? languages : [null]) {
      const timeline = await resolveCut(root, cut, { language });
      for (const issue of timeline.issues) {
        // A cue every version plays, or a picture item, is reported once.
        const key = JSON.stringify(issue);
        if (reported.has(key)) continue;
        reported.add(key);
        const pointer = issue.cue_id
          ? `/cues/${cut.cut.cues.findIndex((cue) => cue.id === issue.cue_id)}`
          : issue.item_id
            ? `/edit/${(cut.cut.edit ?? []).findIndex((item) => item.id === issue.item_id)}`
            : issue.clip_id
              ? clipPointer(cut.cut, issue.clip_id)
              : "";
        issues.push({ path: CUT_FILE, pointer, message: issue.message, severity: "warning" });
      }
      const at = languages.indexOf(language ?? "");
      if (timeline.subtitle_issue)
        issues.push({
          path: CUT_FILE,
          pointer: at > 0 ? `/versions/${at - 1}/subtitles` : "/subtitles",
          message: timeline.subtitle_issue,
          severity: "warning",
        });
      // The subtitle file's own problems are reported against it, never fixed.
      for (const issue of timeline.subtitles?.issues ?? [])
        issues.push({ path: timeline.subtitles!.path, pointer: `/${issue.index}`, message: issue.message, severity: "warning" });
    }
  } catch (error) {
    issues.push({ path: CUT_FILE, pointer: "", message: (error as Error).message.replace(`${CUT_FILE}: `, "") });
  }
}

/** Where a layer clip sits in cut.json, as a JSON pointer. */
function clipPointer(cut: CutFile, clipId: string): string {
  for (const [track, clips] of layerTracks(cut)) {
    const index = clips.findIndex((clip) => clip.id === clipId);
    if (index >= 0) return `/layers/${track}/${index}`;
  }
  return "/layers";
}
