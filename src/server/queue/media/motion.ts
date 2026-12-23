import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { probeVideoAsync } from "../../media/probe";
import { landFolderMedia } from "../../project-fs/land";
import { resolveNewProjectPath, resolveProjectPath } from "../../project-fs/paths";
import { compositionHash, compositionShot, scanComposition, stagedText } from "../../motion/composition";
import { besideSource, inStaging, runTool, type MediaJobHandler, type MediaJobHooks, type MediaJobResult } from "../media-job-kit";
import { ffmpegPath, ffprobePath } from "../../media/ffmpeg";
import { motionBrowserPath } from "../../motion/browser";
import { stageRuntime } from "../../motion/runtime";
import { getMotionWorkers, withRenderWorkers } from "../../motion/workers";
import { laneSlots } from "../concurrency";

/*
  A motion graphic's render (render_motion, snapshot_motion): HyperFrames in
  headless Chrome on this machine, free on every provider. The composition is
  checked again (no remote reference, nothing outside the project), then
  staged into a scratch folder that mirrors the project's paths with only the
  files it reads, plus the install's runtime at /_valryn/ (GSAP and its
  plugins, the vendored fonts: motion/runtime.ts); the
  render runs in its own Node process with the network fenced off
  (scripts/motion-render.mjs). A take lands in the composition's shot as
  role take (model hyperframes), an overlay as cut/overlays/motion-NN.webm
  with alpha, and a snapshot as a contact sheet under .valryn/previews/.
  The sidecar's `references` hold the SHA-256 of every file it read.
*/

const RENDER_SCRIPT = path.resolve(process.cwd(), "scripts", "motion-render.mjs");
/** The longest a render may take: a minute, plus a minute per second of output. */
const timeLimitMs = (seconds: number) => 60_000 + 60_000 * Math.max(1, seconds);

/** The composition's own length, from its root's data-duration, else 10 s. */
function declaredDuration(html: string): number {
  const match = /id=["']root["'][^>]*data-duration=["']([\d.]+)["']|data-duration=["']([\d.]+)["'][^>]*id=["']root["']/.exec(html);
  const value = Number(match?.[1] ?? match?.[2]);
  return Number.isFinite(value) && value > 0 ? value : 10;
}

/*
  The tools HyperFrames spawns, pointed at the install's own copies when it
  has them (the portable release carries Chrome in bundled/chrome/ and FFmpeg in
  bundled/ffmpeg/). A tool resolved to its bare name is left out, so a source
  checkout keeps HyperFrames' own lookup (home cache, PATH).
*/
export function renderToolEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const browser = motionBrowserPath();
  if (browser) env.HYPERFRAMES_BROWSER_PATH = browser;
  if (ffmpegPath() !== "ffmpeg") env.HYPERFRAMES_FFMPEG_PATH = ffmpegPath();
  if (ffprobePath() !== "ffprobe") env.HYPERFRAMES_FFPROBE_PATH = ffprobePath();
  return env;
}

function renderInChild(hooks: MediaJobHooks, config: Record<string, unknown>, limitMs: number): Promise<{ refused: string[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RENDER_SCRIPT, JSON.stringify(config)], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      signal: hooks.signal,
      env: { ...process.env, ...renderToolEnv(), HYPERFRAMES_DEBUG: "", PRODUCER_DISABLE_HEALTH_WORKER: "1" },
    });
    const timer = setTimeout(() => child.kill(), limitMs);
    let buffer = "";
    let result: { done?: boolean; error?: string; refused?: string[] } = {};
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let line: number;
      while ((line = buffer.indexOf("\n")) >= 0) {
        const text = buffer.slice(0, line);
        buffer = buffer.slice(line + 1);
        try {
          const message = JSON.parse(text);
          if (typeof message.progress === "number") hooks.progress(0.1 + 0.8 * message.progress);
          else result = message;
        } catch {
          /* Not one of ours. */
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && result.done) resolve({ refused: result.refused ?? [] });
      else {
        const refused = result.refused?.length ? ` Requests it tried and was refused: ${result.refused.slice(0, 5).join(", ")}.` : "";
        reject(
          new Error(
            `The motion render failed: ${result.error || (code === null ? "it ran past its time limit" : stderr.trim().split("\n").pop() || `exit ${code}`)}.${refused}`,
          ),
        );
      }
    });
  });
}

export const motionRender: MediaJobHandler = {
  async run(hooks) {
    const { params, root } = hooks;
    const composition = params.source as string;
    const scan = await scanComposition(root, composition);
    if (scan.problems.length)
      throw new Error(
        `The composition cannot render: ${scan.problems
          .slice(0, 5)
          .map((problem) => `${problem.file}:${problem.line} ${problem.message}`)
          .join(" ")}`,
      );
    const settings = params.settings as {
      format: "mp4" | "webm";
      fps: number;
      quality: string;
      variables: Record<string, unknown>;
      target: string;
    };
    // A snapshot's times are part of what it was queued as (snapshot_motion), so they are part of its hash.
    const hash = compositionHash(scan, params.times_s ? { ...settings, times_s: params.times_s } : settings);
    if (params.hash && params.hash !== hash) throw new Error("The composition changed after it was queued; queue the render again.");
    return inStaging(async (work) => {
      /*
        The render root is the composition folder itself (HyperFrames resolves
        data-composition-src from its root); project files it reads from
        outside the folder are staged under _project/ at their project paths,
        and each reference to one is rewritten to point there.
      */
      const mirror = path.join(work, "composition");
      const staged = (projectPath: string) =>
        projectPath.startsWith(`${composition}/`) ? projectPath.slice(composition.length + 1) : `_project/${projectPath}`;
      for (const file of [...scan.files, ...scan.external]) {
        const destination = path.join(mirror, ...staged(file.path).split("/"));
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        if (scan.external.length && /\.(html?|css|js|mjs|svg)$/i.test(file.path) && file.path.startsWith(`${composition}/`)) {
          await fs.promises.writeFile(
            destination,
            stagedText(await fs.promises.readFile(await resolveProjectPath(root, file.path), "utf8"), file.path, scan, staged),
          );
        } else {
          await fs.promises.copyFile(await resolveProjectPath(root, file.path), destination);
        }
      }
      // The install's own GSAP (the version the catalog items name) with its plugins, and the vendored fonts.
      await stageRuntime(mirror);
      const duration = declaredDuration(await fs.promises.readFile(path.join(mirror, "index.html"), "utf8"));
      const output = path.join(work, `render.${settings.format}`);
      // A snapshot renders only as many frames a second as land exactly on its times (snapshotFps), checked against the declared length first.
      const times = settings.target === "preview" ? snapshotTimes(params.times_s as number[], duration, settings.fps) : null;
      const fps = times ? snapshotFps(times, settings.fps) : settings.fps;
      hooks.progress(0.05);
      // Workers split the frames between Chrome instances (the motion workers setting, shared by the renders running at once); the output is the same however many.
      await withRenderWorkers(
        getMotionWorkers(hooks.db).workers,
        Math.ceil(duration * fps),
        (workers) =>
          renderInChild(
            hooks,
            {
              root: mirror,
              entry: "index.html",
              output,
              fps,
              quality: settings.quality,
              format: settings.format,
              variables: settings.variables,
              workers,
            },
            timeLimitMs(duration),
          ),
        motionSharers(hooks),
      );
      hooks.assertLive();
      const probe = await probeVideoAsync(output);
      if (!probe.duration_s) throw new Error("The motion render wrote no video.");
      const references = [...scan.files, ...scan.external];
      const sidecar = {
        kind: "video" as const,
        job_id: hooks.job.id,
        provider: "local",
        model: "hyperframes",
        prompt_mode: "motion",
        has_alpha: probe.has_alpha,
        has_audio: probe.has_audio,
        prompt: `Motion graphic rendered from ${composition}`,
        references,
        cost: { usd: 0, basis: "measured" as const },
        settings: { source: composition, hash, ...settings, width: probe.width, height: probe.height, duration_s: probe.duration_s },
      };
      if (settings.target === "preview") return snapshot(hooks, output, times!, fps, probe.duration_s, hash);
      if (settings.target === "take") {
        const shot = compositionShot(composition);
        if (!shot) throw new Error("Only a composition in a shot's motion/ folder renders as its take.");
        const landed = landFolderMedia(root, besideSource(root, `${shot}/`, "takes", "take"), output, { ...sidecar, parent: composition });
        return { output_path: landed.path, result: { path: landed.path, target: "take" } };
      }
      const landed = landFolderMedia(root, { target_id: null, target_kind: null, subfolder: "overlays", role: "motion" }, output, {
        ...sidecar,
        parent: composition,
      });
      return { output_path: landed.path, result: { path: landed.path, target: "overlay" } };
    });
  },
  async recover() {
    throw new Error("A motion render runs on this machine and is not recovered after a restart; queue it again.");
  },
};

/** The motion renders that share the Chrome budget now: those running or queued, this one included, up to the lane's slots. */
function motionSharers(hooks: MediaJobHooks): number {
  const { n } = hooks.db
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE type = 'motion_render' AND status IN ('queued', 'running')`)
    .get() as { n: number };
  return Math.min(laneSlots("motion"), Math.max(1, n));
}

/**
 * The times a snapshot decodes: a time at the composition's end (or within its
 * last frame) is that last frame, which a decoder can still seek to; a time
 * past the end is refused with the composition's length.
 */
export function snapshotTimes(times: number[], duration: number, fps: number): number[] {
  const last = Math.max(0, Math.floor((duration - 1 / fps) * 1000) / 1000);
  return times.map((at) => {
    if (at > duration + 0.5 / fps)
      throw new Error(`${at} s is past the composition's end: it is ${duration} s long, and its last frame is at ${last} s.`);
    return Math.min(at, last);
  });
}

/**
 * The fewest frames a second, up to the composition's own, whose frames fall
 * exactly on every time: HyperFrames seeks the timeline to each frame's time,
 * so a snapshot at 0.5, 2.5 and 4.5 s renders 2 frames a second, not 24 (a
 * 10 s composition is 20 frames, not 240). Times that fit no lower rate
 * render at the composition's own.
 */
export function snapshotFps(times: number[], fps: number): number {
  for (let rate = 1; rate < fps; rate++) {
    if (times.every((at) => Math.abs(at * rate - Math.round(at * rate)) < 1e-6)) return rate;
  }
  return fps;
}

/**
 * Frames of a draft render at the asked times, as one contact sheet in
 * .valryn/previews/. Each frame is read by its index at the render's `fps`,
 * side by side; a time past the render's last frame is that frame, and
 * `times_s` in the result says which times were shown.
 */
async function snapshot(
  hooks: MediaJobHooks,
  video: string,
  asked: number[],
  fps: number,
  duration: number,
  hash: string,
): Promise<MediaJobResult> {
  const last = Math.max(0, Math.ceil(duration * fps - 1e-6) - 1);
  const indices = asked.map((at) => Math.min(Math.round(at * fps), last));
  const times = indices.map((index) => Math.round((index / fps) * 1000) / 1000);
  const relative = `.valryn/previews/motion-${hash.slice(0, 12)}-${Date.now()}.jpg`;
  const target = await resolveNewProjectPath(hooks.root, relative);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const decoder = video.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : [];
  // The comma inside select's eq() is escaped for FFmpeg's filter parser, which would otherwise split the filter there.
  const frames = await Promise.all(
    indices.map(async (frameIndex, index) => {
      const frame = path.join(path.dirname(video), `snap-${index}.png`);
      await runTool(
        hooks,
        ffmpegPath(),
        ["-v", "error", "-y", ...decoder, "-i", video, "-vf", `select=eq(n\\,${frameIndex}),scale=480:-2`, "-frames:v", "1", frame],
        60_000,
      );
      return frame;
    }),
  );
  if (frames.length === 1) {
    await runTool(hooks, ffmpegPath(), ["-v", "error", "-y", "-i", frames[0], "-q:v", "3", target], 60_000);
    return { output_path: relative, result: { path: relative, times_s: times, render_fps: fps } };
  }
  const columns = Math.min(frames.length, 4);
  await runTool(
    hooks,
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      ...frames.flatMap((frame) => ["-i", frame]),
      "-filter_complex",
      `${frames.map((_, index) => `[${index}:v]`).join("")}xstack=inputs=${frames.length}:layout=${frames.map((_, index) => `${index % columns === 0 ? "0" : Array.from({ length: index % columns }, () => "w0").join("+")}_${Math.floor(index / columns) === 0 ? "0" : Array.from({ length: Math.floor(index / columns) }, () => "h0").join("+")}`).join("|")}:fill=black`,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      target,
    ],
    60_000,
  );
  return { output_path: relative, result: { path: relative, times_s: times, render_fps: fps } };
}
