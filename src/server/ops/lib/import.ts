import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { resolveNewProjectPath, resolveProjectPath } from "../../project-fs/paths";
import { scanProject, type ScannedEntity, type ScannedProject } from "../../project-fs/scan";
import { editProject } from "../../project-fs/edit";
import { parseProjectJson } from "../../project-fs/json";
import { writeJsonAtomicSync } from "../../project-fs/atomic-write";
import type { CharacterFile, LocationFile, ObjectFile } from "../../project-fs/format";
import { conflict, notFound, refused } from "../../errors";
import { registeredRoot } from "./projects";

/*
  Bringing an asset from one registered project into another, for a series:
  the files are copied with their sidecars, so each still and voice keeps the
  record of how it was made. The source is only read. Nothing in the
  destination is replaced: an asset or folder already there refuses the copy.
*/

const KINDS = [
  ["characters", "character"],
  ["locations", "location"],
  ["objects", "object"],
] as const;
type Asset = ScannedEntity<CharacterFile | LocationFile | ObjectFile>;
type Json = Record<string, unknown>;

const assetsOf = (scan: ScannedProject) =>
  KINDS.flatMap(([collection, kind]) => scan[collection].map((asset: Asset) => ({ collection, kind, asset })));
const sidecarOf = (relative: string) => relative.replace(/\.[^./]+$/, ".json");

/** Every file under a project folder, as project-relative paths. Links are not followed. */
async function filesUnder(root: string, folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(await resolveProjectPath(root, folder), { withFileTypes: true })) {
    const relative = `${folder}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await filesUnder(root, relative)));
    else if (entry.isFile()) found.push(relative);
  }
  return found;
}

/** Copy one file between projects, never over a file. */
async function copyInto(fromRoot: string, from: string, toRoot: string, to: string) {
  const target = await resolveNewProjectPath(toRoot, to);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(await resolveProjectPath(fromRoot, from), target, constants.COPYFILE_EXCL);
}

/**
 * A designed voice in the destination's voices/: the copy already there (the
 * same sidecar id), else a new copy under a free name, its sidecar after it.
 */
async function importVoice(
  fromRoot: string,
  source: ScannedProject,
  toRoot: string,
  destination: ScannedProject,
  relative: string,
  from: Json,
) {
  const voice = source.voices.find((media) => media.path === relative);
  if (!voice?.sidecar) throw notFound(`${relative} is not a designed voice in that project (list_voices names them).`);
  const already = destination.voices.find((media) => media.sidecar?.id === voice.sidecar!.id);
  if (already) return { path: already.path, copied: 0 };
  const { name, ext } = path.posix.parse(relative);
  let target = `voices/${name}${ext}`;
  for (
    let n = 2;
    (await stat(await resolveNewProjectPath(toRoot, target)).then(
      () => true,
      () => false,
    )) ||
    (await stat(await resolveNewProjectPath(toRoot, sidecarOf(target))).then(
      () => true,
      () => false,
    ));
    n++
  )
    target = `voices/${name}-${n}${ext}`;
  await copyInto(fromRoot, relative, toRoot, target);
  const sidecar = parseProjectJson(await readFile(await resolveProjectPath(fromRoot, sidecarOf(relative)), "utf8")) as Json;
  writeJsonAtomicSync(await resolveNewProjectPath(toRoot, sidecarOf(target)), { ...sidecar, imported_from: { ...from, path: relative } });
  return { path: target, copied: 2 };
}

export async function importAsset(
  project: { root: string; id: string },
  input: { from_project: string; asset: string },
  db: Database.Database,
) {
  const fromRoot = await registeredRoot(input.from_project, db);
  if (path.resolve(fromRoot).toLowerCase() === path.resolve(project.root).toLowerCase()) throw refused("from_project is this project.");
  const source = await scanProject(fromRoot);
  if (!source.project) throw refused("The other project folder is invalid. Run validate_project on it.");
  const destination = await scanProject(project.root);
  const from = { project_id: source.project.id, project: source.project.name };
  const editor = editProject(project.id, db);

  if (source.voices.some((media) => media.path === input.asset)) {
    const voice = await importVoice(fromRoot, source, project.root, destination, input.asset, from);
    editor.changed();
    const sidecar = (await scanProject(project.root)).voices.find((media) => media.path === voice.path)?.sidecar;
    return {
      voice: { reference_audio: voice.path, reference_text: sidecar?.prompt?.trim() ?? null },
      files: voice.copied,
      already_here: voice.copied === 0,
    };
  }

  const matches = assetsOf(source).filter(({ asset }) => asset.data.id === input.asset || asset.data.name === input.asset);
  if (!matches.length)
    throw notFound("No character, location, object or designed voice with that id, name or voices/ path in that project.");
  if (matches.length > 1) throw refused(`${matches.length} assets there are named ${input.asset}. Name one by its id.`);
  const [{ collection, kind, asset }] = matches;
  const here = assetsOf(destination);
  const same = here.find((entry) => entry.asset.data.id === asset.data.id);
  if (same) throw conflict(`${asset.data.name} is already in this project (${same.asset.path}).`);
  if (here.some((entry) => entry.kind === kind && entry.asset.data.name === asset.data.name))
    throw conflict(`This project already has a ${kind} named ${asset.data.name}.`);
  const folder = `${collection}/${path.posix.basename(asset.path)}`;
  if (
    await stat(await resolveNewProjectPath(project.root, folder)).then(
      () => true,
      () => false,
    )
  )
    throw conflict(`${folder} already exists in this project.`);

  const entityFile = `${asset.path}/${kind}.json`;
  // Media before the sidecars that describe them; the asset's own file last, so a copy cut short is not an asset yet.
  const files = (await filesUnder(fromRoot, asset.path))
    .filter((file) => file !== entityFile)
    .sort((x, y) => Number(x.endsWith(".json")) - Number(y.endsWith(".json")));
  for (const file of files) await copyInto(fromRoot, file, project.root, `${folder}${file.slice(asset.path.length)}`);
  const data: Json = {
    ...(parseProjectJson(await readFile(await resolveProjectPath(fromRoot, entityFile), "utf8")) as Json),
    imported_from: { ...from, path: asset.path },
  };
  let voice: { path: string; copied: number } | null = null;
  const speaks = data.qwen_voice as { reference_audio?: string } | null | undefined;
  if (speaks?.reference_audio) {
    voice = await importVoice(fromRoot, source, project.root, destination, speaks.reference_audio, from);
    data.qwen_voice = { ...speaks, reference_audio: voice.path };
  }
  editor.createEntity(`${folder}/${kind}.json`, data);
  return {
    asset: { id: asset.data.id, name: asset.data.name, kind, folder },
    voice: voice?.path ?? null,
    files: files.length + 1 + (voice?.copied ?? 0),
  };
}
