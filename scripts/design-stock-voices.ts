/**
 * Designs Valryn's stock voices (config/voices.json) on a local ComfyUI with
 * Qwen3-TTS VoiceDesign, each reading its language's passage, into voices/.
 * A voice whose file exists is skipped unless it is named after --redo.
 *
 *   npm run design:voices [-- voice-id ...] [--redo voice-id ...]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import library from "../config/voices.json";
import { buildQwenTtsGraph } from "../src/server/comfy/graphs/qwen_tts";
import { ffmpegPath } from "../src/server/media/ffmpeg";

const COMFY = process.env.COMFY_URL || "http://127.0.0.1:8188";
const OUT = path.resolve("voices");

type Passages = Record<string, string>;

async function run(voice: (typeof library.voices)[number], redo: boolean) {
  const file = path.join(OUT, `${voice.id}.mp3`);
  if (fs.existsSync(file) && !redo) return console.log(`skip ${voice.id}`);
  const text = (library.passages as Passages)[voice.language];
  const graph = buildQwenTtsGraph({ mode: "design", text, description: voice.description, language: voice.language, seed: 1 });
  graph["40"].inputs.filename_prefix = `Valryn_Voice_${voice.id}`;
  const started = Date.now();
  const queued = await fetch(`${COMFY}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: graph }),
  });
  if (!queued.ok) throw new Error(`${voice.id}: ${queued.status} ${await queued.text()}`);
  const { prompt_id } = await queued.json();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const history = await (await fetch(`${COMFY}/history/${prompt_id}`)).json();
    const entry = history[prompt_id];
    if (!entry) continue;
    if (entry.status?.status_str === "error") throw new Error(`${voice.id}: ${JSON.stringify(entry.status.messages).slice(0, 400)}`);
    const audio = entry.outputs?.["40"]?.audio?.[0];
    if (!audio) continue;
    const view = await fetch(
      `${COMFY}/view?${new URLSearchParams({ filename: audio.filename, subfolder: audio.subfolder ?? "", type: audio.type ?? "output" })}`,
    );
    const temp = path.join(os.tmpdir(), audio.filename);
    fs.writeFileSync(temp, Buffer.from(await view.arrayBuffer()));
    execFileSync(ffmpegPath(), ["-loglevel", "error", "-y", "-i", temp, "-ac", "1", "-ar", "24000", "-b:a", "96k", file]);
    fs.rmSync(temp, { force: true });
    console.log(`${voice.id} ${((Date.now() - started) / 1000).toFixed(0)}s`);
    return;
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const args = process.argv.slice(2);
  const split = args.indexOf("--redo");
  const only = split < 0 ? args : args.slice(0, split);
  const redo = split < 0 ? [] : args.slice(split + 1);
  for (const voice of library.voices) {
    if (only.length && !only.includes(voice.id) && !redo.includes(voice.id)) continue;
    await run(voice, redo.includes(voice.id));
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
