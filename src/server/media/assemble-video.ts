import fs from "fs/promises";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { FFMPEG_TIMEOUT_MS } from "../assemble";
import { ffmpegPath, ffprobePath } from "./ffmpeg";

const run = promisify(execFile);

async function inspect(file: string) {
  const { stdout } = await run(
    ffprobePath(),
    ["-v", "error", "-count_frames", "-show_streams", "-show_format", "-show_data_hash", "sha256", "-of", "json", file],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  const payload = JSON.parse(stdout);
  const video = payload.streams?.find((s: any) => s.codec_type === "video");
  const audio = payload.streams?.find((s: any) => s.codec_type === "audio");
  const frames = Number(video?.nb_read_frames);
  const [n, d = "1"] = String(video?.avg_frame_rate || "").split("/");
  const fps = Number(n) / Number(d);
  const duration = Number(video?.duration) || frames / fps || Number(payload.format?.duration);
  if (!video || !Number.isFinite(frames) || frames <= 0 || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Cannot measure all frames in assembly input: ${path.basename(file)}`);
  }
  // Extradata is part of the codec configuration: equal codec names alone do
  // not imply compatible packets. Extra/subtitle streams are never mapped.
  const signature = JSON.stringify(
    [video, audio].map(
      (s) =>
        s && [
          s.codec_name,
          s.profile,
          s.width,
          s.height,
          s.pix_fmt,
          s.sample_aspect_ratio,
          s.time_base,
          s.avg_frame_rate,
          s.sample_rate,
          s.channels,
          s.channel_layout,
          s.extradata_hash,
        ],
    ),
  );
  return { video, audio, frames, fps, duration, signature };
}

/** Normalize independent clips before concatenating; verify every video frame survives. */
export async function assembleVideo(clips: string[], output: string, frame: { width: number; height: number }) {
  if (!clips.length) throw new Error("No clips to assemble.");
  const metadata: Awaited<ReturnType<typeof inspect>>[] = [];
  for (const clip of clips) metadata.push(await inspect(clip));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "valryn-assembly-"));
  const owned: string[] = [];
  try {
    const manifest = path.join(dir, "clips.txt");
    owned.push(manifest);
    const concat = async (inputs: string[]) => {
      await fs.writeFile(manifest, inputs.map((file) => `file '${file.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
      await run(
        ffmpegPath(),
        [
          "-v",
          "error",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          manifest,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          output,
        ],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
    };
    const compatible = metadata.every(
      (m) =>
        m.signature === metadata[0].signature &&
        m.video.codec_name === "h264" &&
        (!m.audio || m.audio.codec_name === "aac") &&
        m.video.width === frame.width &&
        m.video.height === frame.height &&
        Math.abs(m.fps - 24) < 0.001,
    );
    if (compatible) {
      try {
        await concat(clips);
        const result = await inspect(output);
        if (result.frames === metadata.reduce((sum, m) => sum + m.frames, 0)) return;
      } catch {
        /* Normalize rather than returning a partial or incompatible film. */
      }
    }
    const normalized: string[] = [];
    let totalFrames = 0;
    for (let i = 0; i < clips.length; i++) {
      const m = metadata[i];
      const frames = Math.max(1, Math.round(m.duration * 24));
      const duration = frames / 24;
      const target = path.join(dir, `${i}.mp4`);
      owned.push(target);
      await run(
        ffmpegPath(),
        [
          "-v",
          "error",
          "-y",
          "-i",
          clips[i],
          ...(!m.audio ? ["-f", "lavfi", "-i", "anullsrc=r=32000:cl=stereo"] : []),
          "-map",
          "0:v:0",
          "-map",
          m.audio ? "0:a:0" : "1:a:0",
          "-vf",
          `setpts=PTS-STARTPTS,fps=24,scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease,pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=${duration},trim=end_frame=${frames}`,
          "-af",
          "asetpts=PTS-STARTPTS,aresample=32000,apad",
          "-t",
          String(duration),
          "-c:v",
          "libx264",
          "-preset",
          "fast",
          "-crf",
          "18",
          "-pix_fmt",
          "yuv420p",
          "-video_track_timescale",
          "24000",
          "-c:a",
          "aac",
          "-ar",
          "32000",
          "-ac",
          "2",
          target,
        ],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
      const measured = await inspect(target);
      if (measured.frames !== frames) throw new Error(`Assembly normalization lost frames in clip ${i + 1}.`);
      totalFrames += frames;
      normalized.push(target);
    }
    await concat(normalized);
    const result = await inspect(output);
    if (result.frames !== totalFrames || !result.audio) throw new Error("Assembly verification failed; refusing incomplete output.");
  } finally {
    for (const file of owned) await fs.unlink(file).catch(() => {});
    await fs.rmdir(dir).catch(() => {});
  }
}
