import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { createShot, updateShot } from "../project/shots";
import { editProject } from "./edit";
import { findFolderTarget, landFolderMedia } from "./land";
import { projectModel } from "./model";
import { resolveProjectPath } from "./paths";
import { scanProject } from "./scan";
import { ffmpegPath } from "../media/ffmpeg";

const run = promisify(execFile);

/*
  Continue shot: a new shot right after a take's shot in the same scene,
  opening on that take's last frame. The frame lands in the new shot's
  storyboards/ as its opening frame (sidecar `parent` the take), becomes its
  conditioning `start`, and the shot's cast is copied. Nothing renders: the
  user or the agent writes the prompt and generates. The click (or the call)
  is the explicit action that sets the new shot's conditioning.
*/

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** A video's very last frame as a PNG: the last half second decoded, each frame written over the one before. */
async function lastFrame(video: string, into: string): Promise<string> {
  const output = path.join(into, "last.png");
  const decoder = video.toLowerCase().endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : [];
  await run(ffmpegPath(), ["-v", "error", "-y", "-sseof", "-0.5", ...decoder, "-i", video, "-update", "1", "-an", output], {
    timeout: 60_000,
  });
  if (!(await stat(output).catch(() => null))?.size) throw new Error("Could not read the take's last frame.");
  return output;
}

export async function continueShot(root: string, projectId: string, take: string, db: Database.Database) {
  const model = projectModel(projectId, db);
  const media = model?.generations.find((item) => item.media_kind === "video" && (item.id === take || item.path === take));
  if (!media) throw fail(404, "Take not found in this project.");
  if (!media.shot_id) throw fail(400, "Only a take in a shot can be continued.");
  const scan = await scanProject(root);
  const scene = scan.scenes.find((entry) => entry.shots.some((shot) => shot.data.id === media.shot_id));
  const shotIndex = scene?.shots.findIndex((shot) => shot.data.id === media.shot_id) ?? -1;
  const shot = scene?.shots[shotIndex];
  if (!scene || !shot) throw fail(404, "The take's shot is not in a scene.");

  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-continue-"));
  try {
    const frame = await lastFrame(await resolveProjectPath(root, media.path), work);
    const description = shot.data.description ? `${shot.data.description} (continued)` : "Continued";
    const created = createShot(
      { project_id: projectId, scene_id: scene.data.id, description, duration_s: shot.data.duration_s, mode: "I2VA" },
      db,
    );
    // Right after the shot it continues; numbering the folders may rename them, so the new shot is found again by id.
    updateShot(created.id, { order_index: shotIndex + 1 }, db, projectId);
    const folder = findFolderTarget(root, "shot", created.id);
    if (!folder) throw new Error("The new shot folder went missing.");
    const landed = landFolderMedia(root, { target_id: created.id, target_kind: "shot", subfolder: "storyboards", role: "opening" }, frame, {
      kind: "image",
      image_role: "opening",
      parent: media.path,
      prompt: `The last frame of ${media.path}`,
      settings: { source: media.path, frame: "last" },
    });
    editProject(projectId, db).patch(`${folder}/shot.json`, {
      conditioning: { mode: "start", start: landed.path.slice(folder.length + 1) },
      generator: "frames",
      ...(shot.data.cast ? { cast: shot.data.cast } : {}),
    });
    return { shot_id: created.id, folder, opening: landed.path, continues: media.path };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
