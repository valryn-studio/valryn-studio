import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import type Database from "better-sqlite3";
import { registeredRoot } from "../ops/lib/projects";
import { scanProject, currentTake, currentSpeech } from "./scan";
import { mediaViews } from "./adapter";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { probeVideoAsync } from "../media/probe";
import { assembleVideo } from "../media/assemble-video";
import { notFound, refused } from "../errors";
import { ffmpegPath } from "../media/ffmpeg";

const run = promisify(execFile);
const timeout = 120_000;

/** A fresh disposable folder under .valryn/previews. */
export async function destination(root: string) {
  const relative = `.valryn/previews/${randomUUID()}`;
  const dir = await resolveNewProjectPath(root, relative);
  await mkdir(dir, { recursive: true });
  return { relative, dir };
}

async function segment(
  video: string | null,
  audio: string | null,
  output: string,
  duration: number,
  frame: { width: number; height: number },
  offset = 0,
  slateNumber = 0,
) {
  const inputs = video ? ["-i", video] : ["-f", "lavfi", "-i", `color=c=0x202020:s=${frame.width}x${frame.height}:r=24`];
  inputs.push(...(audio ? ["-i", audio] : ["-f", "lavfi", "-i", "anullsrc=r=32000:cl=stereo"]));
  const audioFilter = audio
    ? offset >= 0
      ? `adelay=${Math.round(offset * 1000)}:all=1,apad`
      : `atrim=start=${-offset},asetpts=PTS-STARTPTS,apad`
    : "apad";
  // Windows FFmpeg bundles often have no fontconfig installation.
  const font = process.platform === "win32" ? "fontfile='C\\:/Windows/Fonts/arial.ttf':" : "";
  const visual = video
    ? `scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease,pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,tpad=stop_mode=clone:stop_duration=${duration}`
    : `drawtext=${font}text='Missing take - shot ${slateNumber}':fontcolor=white:fontsize=24:x=(w-tw)/2:y=(h-th)/2`;
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-n",
      ...inputs,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-vf",
      visual,
      "-af",
      audioFilter,
      "-t",
      String(duration),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "30",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-ar",
      "32000",
      "-ac",
      "2",
      output,
    ],
    { timeout },
  );
}

export async function previewSpeechOnTake(project: string, takeId: string, speechId: string, offset: number, db: Database.Database) {
  if (!Number.isFinite(offset)) throw refused("offset_s must be finite.");
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  const media = mediaViews(scan);
  const take = media.find((entry) => entry.id === takeId && entry.kind === "video" && entry.path.includes("/takes/"));
  const speech = media.find((entry) => entry.id === speechId && entry.kind === "audio");
  if (!take || !speech) throw notFound("Take or speech not found in this project.");
  const video = await resolveProjectPath(root, take.path);
  const audio = await resolveProjectPath(root, speech.path);
  const probe = await probeVideoAsync(video);
  if (!probe.duration_s) throw new Error("Take duration unavailable.");
  const out = await destination(root);
  const frame = scan.project?.aspect_ratio === "9:16" ? { width: 360, height: 640 } : { width: 640, height: 360 };
  const relative = `${out.relative}/speech.mp4`;
  await segment(video, audio, await resolveNewProjectPath(root, relative), probe.duration_s, frame, offset);
  return { path: relative, disposable: true, take_id: takeId, speech_id: speechId };
}

export async function previewScene(project: string, sceneId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  const scene = scan.scenes.find((entry) => entry.data.id === sceneId);
  if (!scene) throw notFound("Scene not found in this project.");
  if (!scene.shots.length) throw refused("Scene has no shots.");
  const out = await destination(root);
  const frame = scan.project?.aspect_ratio === "9:16" ? { width: 360, height: 640 } : { width: 640, height: 360 };
  const clips: string[] = [];
  const missing: Array<{ shot_id: string; take: boolean; speech: boolean }> = [];
  try {
    for (const [index, shot] of scene.shots.entries()) {
      const take = currentTake(shot);
      const speech = currentSpeech(shot);
      if (!take || (!speech && shot.data.dialogue?.length)) {
        missing.push({ shot_id: shot.data.id, take: !take, speech: !speech });
      }
      const video = take ? await resolveProjectPath(root, take.path) : null;
      const duration = video ? (await probeVideoAsync(video)).duration_s : shot.data.duration_s;
      const clip = await resolveNewProjectPath(root, `${out.relative}/${index}.mp4`);
      clips.push(clip);
      await segment(
        video,
        speech ? await resolveProjectPath(root, speech.path) : null,
        clip,
        duration || shot.data.duration_s,
        frame,
        0,
        index + 1,
      );
    }
    const relative = `${out.relative}/scene.mp4`;
    await assembleVideo(clips, await resolveNewProjectPath(root, relative), frame);
    return { path: relative, disposable: true, scene_id: sceneId, missing };
  } finally {
    for (const clip of clips) await unlink(clip).catch(() => {});
  }
}
