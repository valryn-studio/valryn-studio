import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { probeAudioAsync } from "../../media/probe";
import { aukPython, enhanceWithAuk } from "../../media/auk";
import { writeEffectsLocally } from "../../media/deep-filter";
import { ComfyClient } from "../../comfy/client";
import { ffmpegPath } from "../../media/ffmpeg";
import { storedFolderMediaPath } from "../../media/paths";
import { getBackend } from "../../db/accessors/backends";
import { AUK_ENHANCE_INSTRUCTION, AUK_PIECE_MAX_S, AUK_SAMPLE_RATE, buildAukEnhanceGraph } from "../../comfy/graphs/auk";
import { landFolderMedia } from "../../project-fs/land";
import { resolveNewProjectPath, resolveProjectPath } from "../../project-fs/paths";
import { besideSource, landEffects, runTool, staging, type MediaJobHandler, type MediaJobHooks } from "../media-job-kit";

/*
  A clean voice (enhance_voice): AuK base on Local, landed as
  clean-NN.wav beside its source at 48 kHz and exactly the source's length,
  and the rest of the sound as effects-NN.wav beside it, so separate_audio
  can lay a take's dialogue and effects on their own tracks.

  AuK takes at most AUK_PIECE_MAX_S at a time, so a longer source is cut into
  pieces at its pauses (planPieces), each enhanced on its own and put back at
  its own place, sample for sample. AuK regenerates the voice rather than
  filtering it, so the effects track is the source less DeepFilterNet's
  voice, which lines up with it (`media/deep-filter.ts`).

  AuK runs as a process of its own on this computer (`media/auk.ts`), which
  takes all its memory with it when it exits; a Local connection whose Python
  is not found here runs it in its ComfyUI instead, which then keeps it.

  The pieces are written to the project's `.valryn/enhance/<job>/`, where
  ComfyUI's inputs are uploaded from, and removed when the job ends.
*/

/** Where a voice is quiet enough to cut: below this level for at least this long. */
const PAUSE_NOISE_DB = -35;
const PAUSE_MIN_S = 0.2;
/** The decoded source's rate, and the clean voice's. */
const VOICE_RATE = 48000;

export interface Pause {
  start: number;
  end: number;
}

/**
 * Pieces covering [0, duration) exactly once, in order, none longer than
 * `max`: each ends in the middle of the last pause within reach, or, where a
 * stretch that long has no pause, at `max` itself.
 */
export function planPieces(duration: number, pauses: Pause[], max = AUK_PIECE_MAX_S): Array<{ from: number; to: number }> {
  const cuts = pauses
    .map((pause) => (pause.start + pause.end) / 2)
    .filter((cut) => cut > 0 && cut < duration)
    .sort((a, b) => a - b);
  const pieces: Array<{ from: number; to: number }> = [];
  let from = 0;
  while (duration - from > max) {
    const at = cuts.filter((cut) => cut > from + 0.5 && cut <= from + max).pop() ?? from + max;
    pieces.push({ from, to: at });
    from = at;
  }
  if (duration > from) pieces.push({ from, to: duration });
  return pieces;
}

/** The pauses in a file's sound, from FFmpeg's silencedetect. */
export function parsePauses(log: string, duration: number): Pause[] {
  const pauses: Pause[] = [];
  let start: number | null = null;
  for (const line of log.split(/\r?\n/)) {
    const began = /silence_start: (-?[\d.]+)/.exec(line);
    if (began) start = Math.max(0, Number(began[1]));
    const ended = /silence_end: ([\d.]+)/.exec(line);
    if (ended && start !== null) {
      pauses.push({ start, end: Number(ended[1]) });
      start = null;
    }
  }
  if (start !== null) pauses.push({ start, end: duration });
  return pauses;
}

function findPauses(hooks: MediaJobHooks, file: string, duration: number): Promise<Pause[]> {
  return new Promise((resolve, reject) =>
    execFile(
      ffmpegPath(),
      ["-hide_banner", "-nostats", "-i", file, "-af", `silencedetect=noise=${PAUSE_NOISE_DB}dB:d=${PAUSE_MIN_S}`, "-f", "null", "-"],
      { timeout: 600_000, signal: hooks.signal, maxBuffer: 16 * 1024 * 1024 },
      (error, _stdout, stderr) => (error ? reject(error) : resolve(parsePauses(String(stderr), duration))),
    ),
  );
}

export const audioEnhance: MediaJobHandler = {
  async run(hooks) {
    const source = await resolveProjectPath(hooks.root, hooks.params.source);
    const backend = hooks.params.routing.connection_id ? getBackend(hooks.params.routing.connection_id, hooks.db) : null;
    const piecesRelative = `.valryn/enhance/${hooks.job.id}`;
    const piecesDir = await resolveNewProjectPath(hooks.root, piecesRelative);
    const work = await staging();
    try {
      await fs.promises.mkdir(piecesDir, { recursive: true });
      const decoded = path.join(piecesDir, "source.wav");
      await runTool(hooks, ffmpegPath(), [
        "-v",
        "error",
        "-y",
        "-i",
        source,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(VOICE_RATE),
        "-c:a",
        "pcm_s16le",
        decoded,
      ]);
      const samples = Math.round(((await probeAudioAsync(decoded)).duration_s ?? 0) * VOICE_RATE);
      if (samples <= 0) throw new Error(`${hooks.params.source} has no sound to clean.`);
      const pieces = planPieces(samples / VOICE_RATE, await findPauses(hooks, decoded, samples / VOICE_RATE));
      hooks.progress(0.05);

      // Each piece in its own place: cut on sample boundaries, enhanced, and brought back to exactly its length at 48 kHz.
      const cuts: Array<{ name: string; samples: number; seconds: number }> = [];
      for (const [index, piece] of pieces.entries()) {
        const first = Math.round(piece.from * VOICE_RATE),
          last = index === pieces.length - 1 ? samples : Math.round(piece.to * VOICE_RATE);
        const name = `piece-${String(index + 1).padStart(2, "0")}.wav`;
        await runTool(hooks, ffmpegPath(), [
          "-v",
          "error",
          "-y",
          "-i",
          decoded,
          "-af",
          `atrim=start_sample=${first}:end_sample=${last},asetpts=N/SR/TB`,
          "-c:a",
          "pcm_s16le",
          path.join(piecesDir, name),
        ]);
        cuts.push({ name, samples: last - first, seconds: Number(((last - first) / VOICE_RATE).toFixed(3)) });
      }
      const enhanced = (count: number) => hooks.progress(0.05 + (0.8 * count) / cuts.length);
      const made: string[] = [];
      const python = await aukPython(backend);
      if (python && backend?.models_dir) {
        // AuK needs about 9.5 GB of VRAM: what ComfyUI still holds goes first. One that is not running holds nothing.
        await new ComfyClient(backend.url).freeMemory().catch(() => {});
        const jobs = cuts.map((cut, index) => ({
          input: path.join(piecesDir, cut.name),
          output: path.join(work, `auk-${index}.wav`),
          seconds: cut.seconds,
        }));
        await enhanceWithAuk({ python, modelsDir: backend.models_dir, pieces: jobs, work, signal: hooks.signal, onPiece: enhanced });
        made.push(...jobs.map((job) => job.output));
      } else {
        for (const [index, cut] of cuts.entries()) {
          const graph = buildAukEnhanceGraph({
            audio: storedFolderMediaPath(hooks.job.project_id, `${piecesRelative}/${cut.name}`),
            seconds: cut.seconds,
            modelsDir: backend?.models_dir ?? null,
            prefix: `valryn/enhance_${hooks.job.id.slice(0, 8)}`,
          });
          // Each piece in its own folder: every ComfyUI result is saved as 000000.<ext>, so a shared one keeps only the last.
          const into = path.join(work, `piece-${index}`);
          await fs.promises.mkdir(into, { recursive: true });
          const [output] = await hooks.comfy(graph, into);
          if (!output) throw new Error("AuK saved no audio.");
          hooks.assertLive();
          made.push(output);
          enhanced(index + 1);
        }
      }
      hooks.assertLive();
      const cleaned: string[] = [];
      for (const [index, cut] of cuts.entries()) {
        const fitted = path.join(work, `fitted-${index}.wav`);
        await runTool(hooks, ffmpegPath(), [
          "-v",
          "error",
          "-y",
          "-i",
          made[index],
          "-af",
          `aresample=${VOICE_RATE},apad=whole_len=${cut.samples},atrim=end_sample=${cut.samples}`,
          "-ac",
          "1",
          "-c:a",
          "pcm_s16le",
          fitted,
        ]);
        cleaned.push(fitted);
      }
      const file = path.join(work, `${crypto.randomUUID()}.wav`);
      const list = path.join(work, "pieces.txt");
      await fs.promises.writeFile(list, cleaned.map((piece) => `file '${piece.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
      await runTool(hooks, ffmpegPath(), [
        "-v",
        "error",
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        "-c:a",
        "pcm_s16le",
        "-ar",
        String(VOICE_RATE),
        file,
      ]);
      hooks.assertLive();

      const effects = path.join(work, `${crypto.randomUUID()}-effects.wav`);
      await writeEffectsLocally(source, effects, hooks.signal);
      hooks.assertLive();
      const probe = await probeAudioAsync(file);
      const effectsLanded = landEffects(hooks.root, hooks.params.source, effects, hooks.job.id);
      const landed = landFolderMedia(hooks.root, besideSource(hooks.root, hooks.params.source, "audio", "clean"), file, {
        kind: "audio",
        job_id: hooks.job.id,
        provider: "local",
        model: hooks.params.routing.model_id,
        parent: hooks.params.source,
        prompt_mode: "enhance_voice",
        settings: {
          engine: "auk",
          instruction: AUK_ENHANCE_INSTRUCTION,
          pieces: pieces.length,
          source: hooks.params.source,
          duration_s: probe.duration_s ?? null,
          sample_rate: VOICE_RATE,
          model_sample_rate: AUK_SAMPLE_RATE,
        },
        cost: { usd: 0, basis: "measured" as const },
      });
      return { output_path: landed.path, result: { path: landed.path, effects_path: effectsLanded.path, parent: hooks.params.source } };
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true });
      await fs.promises.rm(piecesDir, { recursive: true, force: true });
    }
  },
  async recover() {
    throw new Error("A clean voice is not recovered after a restart; queue it again.");
  },
};
