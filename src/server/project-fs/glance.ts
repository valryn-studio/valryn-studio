import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { MEDIA_EXTENSIONS } from "./format";
import { resolveProjectPath } from "./paths";

/**
 * What tells one project from another in a list of them, read from a few
 * folder listings and never from a scan: the newest film in exports/ (else
 * the first character's favorite still, else its first still) as the cover,
 * how many scene and character folders it has, and when it last exported.
 * About a tenth of a millisecond a project, where describe_project reads
 * every scene and shot.
 */
export interface ProjectGlance {
  /** Project-relative path of the cover: a video's poster or a still. */
  cover: string | null;
  scene_count: number;
  character_count: number;
  last_export_at: string | null;
}

async function entries(root: string, relative: string) {
  try {
    return await readdir(await resolveProjectPath(root, relative), { withFileTypes: true });
  } catch {
    return [];
  }
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });

export async function projectGlance(root: string): Promise<ProjectGlance> {
  const [exported, scenes, characters] = await Promise.all([
    entries(root, "exports"),
    entries(root, "scenes"),
    entries(root, "characters"),
  ]);
  const films = await Promise.all(
    exported
      .filter((entry) => entry.isFile() && MEDIA_EXTENSIONS[path.extname(entry.name).toLowerCase()] === "video")
      .map(async (entry) => ({
        path: `exports/${entry.name}`,
        at: await stat(await resolveProjectPath(root, `exports/${entry.name}`)).then(
          (info) => info.mtimeMs,
          () => 0,
        ),
      })),
  );
  const newest = films.sort((a, b) => b.at - a.at)[0] ?? null;
  const folders = characters.filter((entry) => entry.isDirectory()).sort(byName);
  return {
    cover: newest?.path ?? (folders[0] ? await characterStill(root, `characters/${folders[0].name}`) : null),
    scene_count: scenes.filter((entry) => entry.isDirectory()).length,
    character_count: folders.length,
    last_export_at: newest ? new Date(newest.at).toISOString() : null,
  };
}

/** A character's favorite still, else its first one. */
async function characterStill(root: string, folder: string): Promise<string | null> {
  try {
    const favorite = (
      JSON.parse(await readFile(await resolveProjectPath(root, `${folder}/character.json`), "utf8")) as { favorite?: unknown }
    ).favorite;
    if (typeof favorite === "string" && MEDIA_EXTENSIONS[path.extname(favorite).toLowerCase()] === "image") {
      // The favorite is named from the character's folder; resolving it keeps it inside the project.
      const relative = path.posix.join(folder, favorite);
      if (
        await resolveProjectPath(root, relative).then(
          () => true,
          () => false,
        )
      )
        return relative;
    }
  } catch {
    /* an unreadable character.json only costs the favorite */
  }
  const still = (await entries(root, `${folder}/images`))
    .filter((entry) => entry.isFile() && MEDIA_EXTENSIONS[path.extname(entry.name).toLowerCase()] === "image")
    .sort(byName)[0];
  return still ? `${folder}/images/${still.name}` : null;
}
