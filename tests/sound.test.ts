import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { laneOf } from "../src/server/queue/lanes";
import { hostEntries } from "../src/server/comfy/manifest";

/*
  The cut's sound against real FFmpeg: every clip measured and levelled to its
  bus, the finished film brought to its delivery loudness under the true-peak
  ceiling and measured in its sidecar, a clip's clean voice played only when
  it exists, and enhance_voice making one as a queued job beside its source.
  AuK, as its own process and in ComfyUI, and DeepFilterNet are mocked, and FAL only to prove nothing
  is sent there; every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const enhanced: string[] = [];
/** Whether this computer has the deep-filter executable; a test takes it away. */
let installed = true;
vi.mock("../src/server/media/deep-filter", async (original) => {
  const real = await original<typeof import("../src/server/media/deep-filter")>();
  // Stands in for the model: DeepFilterNet's voice is a 48 kHz tone, so a test can tell it from the source.
  const enhanceVoiceLocally = async (source: string, output: string) => {
    enhanced.push(source);
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000", "-t", "2", output]);
  };
  return {
    ...real,
    enhanceVoiceLocally,
    // The real subtraction, from the stand-in voice.
    writeEffectsLocally: async (source: string, output: string) => {
      await enhanceVoiceLocally(source, `${output}.voice.wav`);
      await real.writeEffects(source, `${output}.voice.wav`, output);
      await rm(`${output}.voice.wav`);
    },
    deepFilterBinary: () => (installed ? "deep-filter" : null),
  };
});
/**
 * The graphs the clean-voice job sent to ComfyUI; each is answered with a tone at AuK's 24 kHz, as long as the
 * piece it asks for: 1 kHz for the first piece, 2 kHz for the next, and so on. Saved as the real hook saves every
 * result, 000000.<ext> in the folder it is given.
 */
const aukGraphs: Array<Record<string, any>> = [];
vi.mock("../src/server/queue/media/voice", async (original) => {
  const real = await original<typeof import("../src/server/queue/media/voice")>();
  const comfy = async (graph: Record<string, any>, into: string) => {
    aukGraphs.push(graph);
    const output = join(into, "000000.flac");
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${1000 * aukGraphs.length}:sample_rate=24000`,
      "-t",
      String(graph["3"].inputs.generation_seconds),
      output,
    ]);
    return [output];
  };
  return {
    ...real,
    audioEnhance: {
      ...real.audioEnhance,
      run: (hooks: Parameters<typeof real.audioEnhance.run>[0]) => real.audioEnhance.run({ ...hooks, comfy }),
    },
  };
});
/** The Python AuK runs on here; null, as beside the test's models folder, is the ComfyUI route. */
let aukPython: string | null = null;
const aukRuns: Array<Parameters<typeof import("../src/server/media/auk").enhanceWithAuk>[0]> = [];
vi.mock("../src/server/media/auk", async (original) => ({
  ...(await original<typeof import("../src/server/media/auk")>()),
  aukPython: async () => aukPython,
  // AuK answers at 24 kHz, a little off the length asked for.
  enhanceWithAuk: async (options: (typeof aukRuns)[number]) => {
    aukRuns.push(options);
    for (const piece of options.pieces) {
      await promisify(execFile)("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=1000:sample_rate=24000",
        "-t",
        String(piece.seconds + 0.02),
        piece.output,
      ]);
    }
  },
}));
const falCalls: Array<{ endpoint: string; input: unknown }> = [];
/** When set, the next wait on FAL drops after the request is accepted, as a lost connection does. */
let dropAfterEnqueue = false;
const falQueue: string[] = [];
vi.mock("@fal-ai/client", () => ({
  fal: {
    config: () => {},
    storage: { upload: async () => "https://fal.example/upload.wav" },
    subscribe: async (endpoint: string, options: { input: unknown; onEnqueue?: (id: string) => void }) => {
      falCalls.push({ endpoint, input: options.input });
      options.onEnqueue?.("request-1");
      if (dropAfterEnqueue) {
        dropAfterEnqueue = false;
        throw new Error("socket hang up");
      }
      return { data: { audio_file: { url: "https://fal.example/clean.wav" } }, requestId: "request-1" };
    },
    queue: {
      status: async (endpoint: string, { requestId }: { requestId: string }) => {
        falQueue.push(`status ${endpoint} ${requestId}`);
        return { status: "COMPLETED" };
      },
      result: async (endpoint: string, { requestId }: { requestId: string }) => {
        falQueue.push(`result ${endpoint} ${requestId}`);
        return { data: { audio_file: { url: "https://fal.example/clean.wav" } }, requestId };
      },
    },
  },
}));
vi.mock("../src/server/fal/client", async (original) => ({
  ...(await original<typeof import("../src/server/fal/client")>()),
  resolveFalApiKey: () => "test-key",
  // FAL's file is a tone made here; nothing is fetched.
  downloadMediaFile: async (_url: string, destination: string) => {
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=1000:sample_rate=48000",
      "-t",
      "2",
      destination,
    ]);
  },
}));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut } = await import("../src/server/project-fs/cut");
const { updateItem } = await import("../src/server/project-fs/cut-picture");
const { setMix } = await import("../src/server/project-fs/cut-edit");
const { busLoudness, estimatedDuckDb, measureLoudness, measureNow, BUS_TARGETS_LUFS, LEVEL_MAX_BOOST_DB, TRUE_PEAK_CEILING_DBTP } =
  await import("../src/server/media/loudness");
const { spanGate } = await import("../src/server/project-fs/assembly/mix");
const { getQueueWorker } = await import("../src/server/queue/worker");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = {
  talk: crypto.randomUUID(),
  view: crypto.randomUUID(),
  quiet: crypto.randomUUID(),
  hot: crypto.randomUUID(),
  music: crypto.randomUUID(),
};
const shotDir = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
const take = (folder: string) => `scenes/01-intro/shots/${folder}/takes/take-01.mp4`;

async function makeTake(folder: string, audio: string) {
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24",
    "-f",
    "lavfi",
    "-i",
    audio,
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "32000",
    "-ac",
    "2",
    "-shortest",
    join(shotDir(folder), "takes", "take-01.mp4"),
  ]);
}

beforeEach(async () => {
  enhanced.length = 0;
  aukGraphs.length = 0;
  aukPython = null;
  aukRuns.length = 0;
  installed = true;
  falCalls.length = 0;
  falQueue.length = 0;
  dropAfterEnqueue = false;
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-sound-"));
  projectId = crypto.randomUUID();
  for (const folder of ["01-talk", "02-view"]) await mkdir(join(shotDir(folder), "takes"), { recursive: true });
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Sound Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(
    join(shotDir("01-talk"), "shot.json"),
    JSON.stringify({ id: ids.talk, duration_s: 2, dialogue: [{ speaker: "Hero", language: "English", text: "Come in." }] }),
  );
  await writeFile(join(shotDir("02-view"), "shot.json"), JSON.stringify({ id: ids.view, duration_s: 2 }));
  await makeTake("01-talk", "sine=frequency=300:sample_rate=32000");
  await makeTake("02-view", "anoisesrc=color=pink:amplitude=0.05:sample_rate=32000");
  // Two narration lines, the second 6 dB hotter than the first, and a loud music bed.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500",
    "-af",
    "volume=-9dB",
    "-t",
    "1",
    join(root, "cut", "audio", "speech-01.wav"),
  ]);
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500",
    "-af",
    "volume=-3dB",
    "-t",
    "1",
    join(root, "cut", "audio", "speech-02.wav"),
  ]);
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.98*sgn(sin(2*PI*110*t)):s=48000",
    "-t",
    "6",
    join(root, "cut", "audio", "music-01.wav"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  getQueueWorker().stopPolling();
  db.close();
  await rm(root, { recursive: true, force: true });
});

const writeCut = (cut: object) => writeFile(join(root, "cut.json"), JSON.stringify(cut));
const cues = [
  { id: ids.quiet, kind: "narration", path: "cut/audio/speech-01.wav", start_s: 0.2 },
  { id: ids.hot, kind: "narration", path: "cut/audio/speech-02.wav", start_s: 2.2 },
  { id: ids.music, kind: "music", path: "cut/audio/music-01.wav", start_s: 0 },
];

test("each clip is measured and levelled to its bus: a line 6 dB hotter is lowered 6 dB more, and a take with a line is dialogue", async () => {
  await writeCut({ cues });
  const timeline = await resolveCut(root);
  const [quiet, hot, music] = [ids.quiet, ids.hot, ids.music].map((id) => timeline.cues.find((cue) => cue.id === id)!);
  expect(hot.sound.measured_lufs! - quiet.sound.measured_lufs!).toBeCloseTo(6, 0);
  expect(quiet.sound.level_db - hot.sound.level_db).toBeCloseTo(6, 0);
  for (const cue of [quiet, hot]) expect(cue.sound.measured_lufs! + cue.sound.level_db).toBeCloseTo(BUS_TARGETS_LUFS.narration, 0);
  expect(music.sound).toMatchObject({ bus: "music" });
  expect(music.mix.gain_db).toBe(music.sound.gain_db);
  expect(timeline.items.map((item) => item.sound?.bus)).toEqual(["dialogue", "effects"]);
  // A quiet take without a line is atmosphere: never lifted to its bus, only ever cut.
  expect(timeline.items[1].sound!.measured_lufs!).toBeLessThan(BUS_TARGETS_LUFS.effects);
  expect(timeline.items[1].sound!.level_db).toBe(0);
  // A cue's own gain_db and its bus's trim move it from its level.
  await writeCut({ cues: [{ ...cues[0], gain_db: -3 }], mix: { buses: { narration: 2 } } });
  const trimmed = (await resolveCut(root)).cues[0];
  expect(trimmed.sound.gain_db).toBeCloseTo(quiet.sound.level_db - 3 + 2, 5);
  for (const cue of [quiet, hot]) expect(cue.sound.short_by_db).toBeNull();
});

test("a voice too quiet to lift to its bus shows how far short it stays, less what its own gain_db makes up", async () => {
  // About -38 LUFS: levelling to narration's -20 would need some 18 dB, more than speech is ever lifted.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500",
    "-af",
    "volume=-16dB",
    "-t",
    "1",
    join(root, "cut", "audio", "speech-03.wav"),
  ]);
  const whisper = { id: crypto.randomUUID(), kind: "narration", path: "cut/audio/speech-03.wav", start_s: 0.2 };
  await writeCut({ cues: [whisper] });
  const { sound } = (await resolveCut(root)).cues[0];
  expect(sound.level_db).toBe(LEVEL_MAX_BOOST_DB.narration);
  expect(sound.short_by_db!).toBeCloseTo(BUS_TARGETS_LUFS.narration - sound.measured_lufs! - sound.level_db, 1);
  expect(sound.short_by_db!).toBeGreaterThan(3);
  await writeCut({ cues: [{ ...whisper, gain_db: 2 }] });
  expect((await resolveCut(root)).cues[0].sound.short_by_db).toBeCloseTo(sound.short_by_db! - 2, 1);
  await writeCut({ cues: [{ ...whisper, gain_db: 12 }] });
  expect((await resolveCut(root)).cues[0].sound.short_by_db).toBeNull();
});

test("the film is brought to its delivery loudness under the true-peak ceiling, and its sidecar records what was measured", async () => {
  await writeCut({ cues });
  const result = await assembleCut(root);
  const film = await measureNow(join(root, result.path));
  expect(film.integrated_lufs!).toBeGreaterThan(-15);
  expect(film.integrated_lufs!).toBeLessThan(-13);
  expect(film.true_peak_dbtp!).toBeLessThanOrEqual(TRUE_PEAK_CEILING_DBTP);
  const sidecar = JSON.parse(await readFile(join(root, result.sidecar_path), "utf8"));
  expect(sidecar.loudness).toMatchObject({ basis: "measured", integrated_lufs: film.integrated_lufs, true_peak_dbtp: film.true_peak_dbtp });
  expect(sidecar.settings).toMatchObject({ loudness_lufs: -14, true_peak_ceiling_dbtp: TRUE_PEAK_CEILING_DBTP });

  await setMix(root, projectId, { lufs: -18 });
  const quieter = await assembleCut(root);
  const second = await measureNow(join(root, quieter.path));
  expect(second.integrated_lufs!).toBeGreaterThan(-19);
  expect(second.integrated_lufs!).toBeLessThan(-17);
  expect(second.true_peak_dbtp!).toBeLessThanOrEqual(TRUE_PEAK_CEILING_DBTP);
}, 120_000);

test("the export sidecar measures voice against music: music under speech and in gaps, the duck depth, and the gap in LU", async () => {
  await writeCut({ cues });
  const first = await assembleCut(root);
  const { buses } = JSON.parse(await readFile(join(root, first.sidecar_path), "utf8")).loudness;
  expect(buses).toMatchObject({ basis: "measured" });
  // The dialogue take plays 0 to 2 s and the second narration line 2.2 to 3.2 s; the music runs the whole 4 s film.
  expect(buses.speech_s).toBeGreaterThan(2);
  expect(buses.speech_s).toBeLessThan(4);
  expect(buses.music_s).toBeGreaterThan(3.5);
  expect(buses.duck_db).toBeGreaterThan(3);
  expect(buses.voice_to_music_lu).toBeCloseTo(buses.voice_lufs - buses.music_under_speech_lufs, 0);
  // The duck holds the music about as far down as the guide estimates for a line at the dialogue target.
  expect(Math.abs(buses.duck_db - estimatedDuckDb())).toBeLessThan(3);
  // Between lines (here only the music's fade at the end) it is measured on its own.
  expect(buses.music_in_gaps_lufs).toEqual(expect.any(Number));
  expect((first as { loudness: { buses?: unknown } }).loudness.buses).toEqual(buses);

  // The bed 6 dB lower opens the voice-to-music gap by about as much; the duck keys on the voice, so its depth holds.
  await writeCut({ cues: cues.map((cue) => (cue.kind === "music" ? { ...cue, gain_db: -6 } : cue)) });
  const second = await assembleCut(root);
  const lower = JSON.parse(await readFile(join(root, second.sidecar_path), "utf8")).loudness.buses;
  expect(lower.voice_to_music_lu - buses.voice_to_music_lu).toBeGreaterThan(4.5);
  expect(lower.voice_to_music_lu - buses.voice_to_music_lu).toBeLessThan(7.5);
  expect(Math.abs(lower.duck_db - buses.duck_db)).toBeLessThan(1.5);

  // A film with no music has nothing to compare, so no bus loudness is recorded.
  await writeCut({ cues: cues.filter((cue) => cue.kind !== "music") });
  const plain = await assembleCut(root);
  expect(JSON.parse(await readFile(join(root, plain.sidecar_path), "utf8")).loudness.buses).toBeUndefined();
}, 180_000);

test("bus loudness counts speech within its window of the voice, and music by where it plays", () => {
  // Ten moments: voice at -20 for the first four, silent after; dry music at -30 throughout, ducked to -40 under the voice.
  const voice = { moments: [-20, -20, -20, -20, -120, -120, -120, -120, -120, -120], integrated_lufs: -20 };
  const dry = Array(10).fill(-30);
  const wet = [-40, -40, -40, -40, -30, -30, -30, -30, -30, -30];
  expect(busLoudness(voice, dry, wet, 6)).toEqual({
    basis: "measured",
    speech_s: 0.4,
    music_s: 1,
    voice_lufs: -14,
    music_under_speech_lufs: -34,
    music_in_gaps_lufs: -24,
    duck_db: 10,
    voice_to_music_lu: 20,
  });
  expect(busLoudness({ moments: Array(10).fill(-120), integrated_lufs: null }, dry, dry, 0)).toMatchObject({
    speech_s: 0,
    voice_lufs: null,
    music_under_speech_lufs: null,
    duck_db: null,
    voice_to_music_lu: null,
    music_in_gaps_lufs: -30,
  });
  expect(
    spanGate([
      { from_s: 2, to_s: 3 },
      { from_s: 0, to_s: 1 },
      { from_s: 1, to_s: 1.5 },
    ]),
  ).toBe("between(t,0.000,1.500)+between(t,2.000,3.000)");
  expect(spanGate([])).toBe("0");
});

test("a measurement is kept per file version: a file rewritten louder is measured again", async () => {
  const file = join(root, "cut", "audio", "speech-01.wav");
  const before = await measureLoudness(file);
  await copyFile(join(root, "cut", "audio", "speech-02.wav"), file);
  const after = await measureLoudness(file);
  expect(after.integrated_lufs! - before.integrated_lufs!).toBeCloseTo(6, 0);
});

test("a take with no sound is kept as measured, all null, while a broken file still fails", async () => {
  // A silent take used to fail its measurement every time, and a failure is not cached, so every read of the cut measured it again.
  const silent = join(root, "cut", "silent.mp4");
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    silent,
  ]);
  await expect(measureLoudness(silent, { from_s: 0, duration_s: 1 })).resolves.toEqual({
    integrated_lufs: null,
    true_peak_dbtp: null,
    lra_lu: null,
  });
  const broken = join(root, "cut", "broken.mp4");
  await writeFile(broken, "not a video");
  await expect(measureLoudness(broken)).rejects.toThrow();
});

/** An op through /api/ops, answered as its result, or `{ error }` when refused. */
async function ui(op: string, input: object) {
  const reply = await projectOp(projectId, op, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

async function settle(id: string) {
  for (let tries = 0; tries < 300; tries++) {
    await getQueueWorker().tick();
    const row = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(id) as { status: string; error: string | null };
    if (["done", "failed", "canceled"].includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Job ${id} did not finish.`);
}

/** Local ComfyUI, selected, with a models folder that holds AuK's weights unless told otherwise (a key file over 1 MB counts as a folder installed). */
async function useLocal(select = true, weights = true) {
  const models = join(root, ".models");
  if (weights) {
    for (const [folder, key] of [
      ["AuK", "auk_base.safetensors"],
      ["Qwen2.5-Omni-3B", "model-00003-of-00003.safetensors"],
    ]) {
      await mkdir(join(models, "auk", folder), { recursive: true });
      await writeFile(join(models, "auk", folder, key), Buffer.alloc(2 * 1024 * 1024));
    }
  }
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at, models_dir) VALUES ('local-comfy', 'Local ComfyUI', 'local', 'http://127.0.0.1:8188', ?, 'connected', ?, ?)`,
  ).run(select ? 1 : 0, new Date().toISOString(), models);
  if (select)
    db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
      JSON.stringify({ connection_id: "local-comfy" }),
    );
}

test("a clean voice plays only once it exists: enhance_voice makes it beside the take as a job, and the cut then plays it", async () => {
  await useLocal();
  await writeCut({
    edit: [
      { id: ids.talk, shot: ids.talk },
      { id: ids.view, shot: ids.view },
    ],
  });
  // Asking for a clean voice that does not exist names the op that makes one.
  const refused = await ui("update_item", { item_id: ids.talk, voice: "clean" });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain(`enhance_voice({media: "${take("01-talk")}"})`);

  const queued = await ui("enhance_voice", { media: take("01-talk") });
  expect(queued).toMatchObject({ status: 200, body: { status: "queued", provider: "local", estimate_usd: 0 } });
  // The same file asked for again while it runs is the same job.
  expect((await ui("enhance_voice", { media: take("01-talk") })).body).toMatchObject({
    status: "already_queued",
    job_id: queued.body.job_id,
  });
  expect(await settle(queued.body.job_id)).toMatchObject({ status: "done", error: null });
  // AuK cleaned the take's sound in one piece, as long as the take, on Local's models folder; DeepFilterNet only made the effects.
  expect(aukGraphs).toHaveLength(1);
  expect(aukGraphs[0]["1"].inputs).toMatchObject({
    checkpoint_path: join(root, ".models", "auk", "AuK", "auk_base.safetensors"),
    qwen_path: join(root, ".models", "auk", "Qwen2.5-Omni-3B"),
    cpu_offload: true,
  });
  expect(aukGraphs[0]["3"].inputs).toMatchObject({
    use_prompt_enhancer: false,
    instruction: "Preserve all speakers, remove noise and reverberation, and output clean speech of the same length.",
  });
  expect(aukGraphs[0]["3"].inputs.generation_seconds).toBeCloseTo(2, 1);
  expect(enhanced).toEqual([join(root, ...take("01-talk").split("/"))]);
  expect(db.prepare("SELECT cost_usd, cost_basis FROM jobs WHERE id = ?").get(queued.body.job_id)).toEqual({
    cost_usd: 0,
    cost_basis: "measured",
  });
  // The pieces sent to ComfyUI are gone once the voice lands.
  await expect(readdir(join(root, ".valryn", "enhance"))).resolves.toEqual([]);

  // It lands in the shot's audio/ as clean-01, with the rest of the sound as effects-01, each sidecar naming the take; the take is untouched.
  const audio = await readdir(join(shotDir("01-talk"), "audio"));
  expect(audio.sort()).toEqual(["clean-01.json", "clean-01.wav", "effects-01.json", "effects-01.wav"]);
  expect(JSON.parse(await readFile(join(shotDir("01-talk"), "audio", "effects-01.json"), "utf8"))).toMatchObject({
    role: "effects",
    parent: take("01-talk"),
    provider: "local",
    cost: { usd: 0, basis: "measured" },
  });
  const sidecar = JSON.parse(await readFile(join(shotDir("01-talk"), "audio", "clean-01.json"), "utf8"));
  expect(sidecar).toMatchObject({
    role: "clean",
    parent: take("01-talk"),
    prompt_mode: "enhance_voice",
    provider: "local",
    cost: { usd: 0, basis: "measured" },
    settings: { engine: "auk", pieces: 1, sample_rate: 48000, model_sample_rate: 24000 },
  });
  // At 48 kHz and exactly as long as the take's sound.
  const { stdout: clean } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=sample_rate,duration_ts",
    "-of",
    "csv=p=0",
    join(shotDir("01-talk"), "audio", "clean-01.wav"),
  ]);
  const { stdout: decoded } = await run(
    "ffmpeg",
    ["-v", "error", "-i", join(root, ...take("01-talk").split("/")), "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  expect(clean.trim()).toBe(`48000,${decoded.length / 2}`);
  // Made once: asking again returns the file, with no job.
  expect((await ui("enhance_voice", { media: take("01-talk") })).body).toMatchObject({
    status: "exists",
    path: "scenes/01-intro/shots/01-talk/audio/clean-01.wav",
    job_id: null,
  });
  // Nothing switched to it by itself; set, the cut plays it.
  const cleanPath = "scenes/01-intro/shots/01-talk/audio/clean-01.wav";
  expect((await resolveCut(root)).items[0].sound).toMatchObject({ path: take("01-talk"), clean_path: cleanPath });
  await updateItem(root, projectId, { item_ids: [ids.talk], voice: "clean" });
  expect((await resolveCut(root)).items[0].sound).toMatchObject({ path: cleanPath });
  const film = await assembleCut(root);
  const settings = JSON.parse(await readFile(join(root, film.sidecar_path), "utf8")).settings;
  expect(settings.item_sounds[0]).toMatchObject({ path: cleanPath });
  // The clean file is a 1 kHz tone where the take had 300 Hz: the render plays the clean one.
  const { stderr } = await run("ffmpeg", [
    "-hide_banner",
    "-t",
    "1.5",
    "-i",
    join(root, film.path),
    "-af",
    "highpass=f=800,volumedetect",
    "-f",
    "null",
    "-",
  ]);
  expect(Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)![1])).toBeGreaterThan(-40);
}, 120_000);

function useFal() {
  db.prepare(`INSERT INTO backends (id, name, kind, url, is_active) VALUES ('fal', 'FAL', 'fal', 'https://fal.ai', 1)`).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "fal" }),
  );
}

test("with FAL selected a clean voice is still made on Local, free, and nothing is sent to FAL", async () => {
  await useLocal(false);
  useFal();
  // No spend guard is needed or taken: the op queues free work.
  const queued = await ui("enhance_voice", { media: take("01-talk") });
  expect(queued.body).toMatchObject({ status: "queued", provider: "local", estimate_usd: 0 });
  const row = db
    .prepare(
      `SELECT type, json_extract(params_json, '$.routing.provider') AS provider, json_extract(params_json, '$.routing.model_id') AS model FROM jobs`,
    )
    .get() as { type: string; provider: string; model: string };
  expect(row).toEqual({ type: "audio_enhance", provider: "local", model: "auk-base" });
  expect(laneOf(row.type, row.provider)).toBe("local");
  expect(await settle(queued.body.job_id)).toMatchObject({ status: "done", error: null });
  expect(aukGraphs).toHaveLength(1);
  expect(falCalls).toEqual([]);
  expect(falQueue).toEqual([]);
  expect(db.prepare("SELECT remote_id, cost_usd, cost_basis FROM jobs").get()).toEqual({
    remote_id: null,
    cost_usd: 0,
    cost_basis: "measured",
  });
  const sidecar = JSON.parse(await readFile(join(shotDir("01-talk"), "audio", "clean-01.json"), "utf8"));
  expect(sidecar).toMatchObject({ provider: "local", model: "auk-base", cost: { usd: 0, basis: "measured" } });
}, 60_000);

test("a job left in the queue with FAL routing is failed with a message to queue it again, whether waiting or already sent, and FAL is not asked", async () => {
  useFal();
  const routing = { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "fal-ai/deepfilternet3" };
  const insert = db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, remote_id, created_at, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  insert.run("waiting", projectId, "audio_enhance", "queued", JSON.stringify({ routing, source: take("01-talk") }), null, now, null);
  insert.run("sent", projectId, "audio_enhance", "running", JSON.stringify({ routing, source: take("01-talk") }), "request-9", now, now);
  insert.run(
    "heard",
    projectId,
    "audio_transcribe",
    "queued",
    JSON.stringify({ routing: { ...routing, model_id: "fal-ai/whisper" }, source: take("01-talk") }),
    null,
    now,
    null,
  );
  for (const id of ["waiting", "sent", "heard"]) {
    const row = await settle(id);
    expect(row.status).toBe("failed");
    expect(row.error).toContain("Queue it again");
  }
  expect(falCalls).toEqual([]);
  expect(falQueue).toEqual([]);
  expect(enhanced).toEqual([]);
  expect(aukGraphs).toEqual([]);
}, 60_000);

test("without the Voice clean-up pack on this computer enhance_voice is refused with the pack to install, and nothing is queued", async () => {
  await useLocal();
  installed = false;
  const reply = await projectOp(projectId, "enhance_voice", { media: take("01-talk") });
  expect(reply).toMatchObject({ status: 409, ok: false });
  expect(reply.error!.message).toContain('install_model_packs({packs: ["voice"]})');
  expect(reply.error!.data!.missing_models).toEqual([
    {
      backend_id: "host",
      backend_name: "This computer",
      models: hostEntries("voice").map((entry) =>
        expect.objectContaining({ id: entry.id, pack: "voice", pack_name: "DeepFilterNet clean-up", directory: "bundled/deep-filter" }),
      ),
    },
  ]);
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
}, 60_000);

/** How loud a stretch of a file is around `hz` (a band-pass around it), in dB. */
async function band(file: string, hz: number, from = 0, seconds = 1.5) {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner",
    "-ss",
    String(from),
    "-t",
    String(seconds),
    "-i",
    file,
    "-af",
    `bandpass=f=${hz}:width_type=q:w=8,volumedetect`,
    "-f",
    "null",
    "-",
  ]);
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)![1]);
}

test("separate_audio lays each take's sound on its own track as CapCut does: muted picture, a dialogue or effects cue over the same stretch, one undo", async () => {
  await writeCut({
    edit: [
      { id: ids.talk, shot: ids.talk },
      { id: ids.view, shot: ids.view, in_s: 0.5 },
    ],
  });
  const separated = await ui("separate_audio", { item_ids: [ids.talk, ids.view] });
  expect(separated.status).toBe(200);
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => (item.edit as { mute?: boolean }).mute)).toEqual([true, true]);
  // The talking shot's sound is dialogue, the other's effects; each starts where its picture does, from the same place in its take.
  expect(
    timeline.cues.map((cue) => ({ kind: cue.kind, path: cue.path, start_s: cue.start_s, in_s: cue.in_s, play_s: cue.play_s })),
  ).toEqual([
    { kind: "dialogue", path: take("01-talk"), start_s: 0, in_s: undefined, play_s: 2 },
    { kind: "effects", path: take("02-view"), start_s: 2, in_s: 0.5, play_s: 1.5 },
  ]);
  expect(timeline.cues.map((cue) => cue.sound.bus)).toEqual(["dialogue", "effects"]);
  // The film still has the talking take's 300 Hz where it was.
  const film = await assembleCut(root);
  expect(await band(join(root, film.path), 300)).toBeGreaterThan(-40);
  // A separated sound trims on its own: duration_s shortens it, the picture stays.
  const dialogue = timeline.cues[0];
  expect((await ui("update_cue", { cue_id: dialogue.id, duration_s: 1 })).status).toBe(200);
  expect((await resolveCut(root)).cues[0].play_s).toBe(1);
  expect((await resolveCut(root)).total_s).toBe(3.5);
  // Already off the picture: refused, naming why.
  expect((await ui("separate_audio", { item_ids: [ids.talk] })).body.error).toContain("muted");
  // Undo twice: the sound is back on the picture and no cue is left.
  await ui("undo", {});
  await ui("undo", {});
  const back = await resolveCut(root);
  expect(back.cues).toEqual([]);
  expect(back.items.map((item) => (item.edit as { mute?: boolean }).mute)).toEqual([undefined, undefined]);
}, 120_000);

test("with stems, a take splits into its voice on Dialogue and the rest on Effects, once enhance_voice has made both", async () => {
  await useLocal();
  await writeCut({
    edit: [
      { id: ids.talk, shot: ids.talk },
      { id: ids.view, shot: ids.view },
    ],
  });
  const refused = await ui("separate_audio", { item_ids: [ids.talk], stems: true });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain(`enhance_voice({media: "${take("01-talk")}"})`);
  const queued = await ui("enhance_voice", { media: take("01-talk") });
  await settle(queued.body.job_id);
  expect((await ui("separate_audio", { item_ids: [ids.talk], stems: true })).status).toBe(200);
  const [voice, rest] = (await resolveCut(root)).cues;
  expect(voice).toMatchObject({
    kind: "dialogue",
    voice: "clean",
    start_s: 0,
    sound: { bus: "dialogue", path: "scenes/01-intro/shots/01-talk/audio/clean-01.wav" },
  });
  expect(rest).toMatchObject({
    kind: "effects",
    voice: "effects",
    start_s: 0,
    sound: { bus: "effects", path: "scenes/01-intro/shots/01-talk/audio/effects-01.wav" },
  });
  // The "voice" stands in as a 1 kHz tone: the effects file is the take less it, so it keeps the take's 300 Hz and loses the 1 kHz.
  const effects = join(root, "scenes", "01-intro", "shots", "01-talk", "audio", "effects-01.wav");
  const source = join(root, ...take("01-talk").split("/"));
  expect(await band(effects, 300)).toBeCloseTo(await band(source, 300), 0);
  // The stand-in voice was never in the take, so taking it out leaves its inverse there: the effects file is the take less the voice, sample for sample.
  expect(await band(effects, 1000)).toBeGreaterThan((await band(source, 1000)) + 10);
  const film = await assembleCut(root);
  expect(await band(join(root, film.path), 300)).toBeGreaterThan(-40);
}, 120_000);

test("a clean voice made before effects were kept gets its effects the next time enhance_voice is asked, at no cost and without a job", async () => {
  await useLocal();
  const queued = await ui("enhance_voice", { media: take("01-talk") });
  await settle(queued.body.job_id);
  await rm(join(shotDir("01-talk"), "audio", "effects-01.wav"));
  await rm(join(shotDir("01-talk"), "audio", "effects-01.json"));
  const again = await ui("enhance_voice", { media: take("01-talk") });
  expect(again.body).toMatchObject({ status: "exists", job_id: null, effects_path: "scenes/01-intro/shots/01-talk/audio/effects-01.wav" });
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(1);
});

test("without AuK's weights on Local enhance_voice is refused with the pack to install, and nothing is queued", async () => {
  await useLocal(true, false);
  const reply = await projectOp(projectId, "enhance_voice", { media: take("01-talk") });
  expect(reply).toMatchObject({ status: 409, ok: false });
  expect(reply.error!.data!.missing_models).toEqual([
    {
      backend_id: "local-comfy",
      backend_name: "Local ComfyUI",
      models: [
        expect.objectContaining({ id: "auk-base", pack: "enhance" }),
        expect.objectContaining({ id: "auk-qwen2.5-omni-3b", pack: "enhance" }),
      ],
    },
  ]);
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
  expect(aukGraphs).toEqual([]);
}, 60_000);

test("a voice longer than AuK takes at once is cleaned in pieces cut at its pauses and put back exactly where they were", async () => {
  await useLocal();
  // 20 s of speech-like tone with one pause from 9 to 10 s: AuK takes at most 14 s, so it is cut in that pause.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:sample_rate=48000",
    "-af",
    "volume='if(between(t,9,10),0,1)':eval=frame",
    "-t",
    "20",
    join(root, "cut", "audio", "speech-03.wav"),
  ]);
  const queued = await ui("enhance_voice", { media: "cut/audio/speech-03.wav" });
  expect(await settle(queued.body.job_id)).toMatchObject({ status: "done", error: null });
  const pieces = aukGraphs.map((graph) => graph["3"].inputs.generation_seconds as number);
  expect(pieces).toHaveLength(2);
  expect(pieces[0]).toBeGreaterThan(9);
  expect(pieces[0]).toBeLessThan(10);
  expect(pieces[0] + pieces[1]).toBeCloseTo(20, 2);
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=sample_rate,duration_ts",
    "-of",
    "csv=p=0",
    join(root, "cut", "audio", "clean-01.wav"),
  ]);
  expect(stdout.trim()).toBe("48000,960000");
  // Each piece is put back from its own result: the first piece's tone, then the second's.
  const clean = join(root, "cut", "audio", "clean-01.wav");
  expect(await band(clean, 1000, 2)).toBeGreaterThan((await band(clean, 2000, 2)) + 10);
  expect(await band(clean, 2000, 15)).toBeGreaterThan((await band(clean, 1000, 15)) + 10);
  expect(JSON.parse(await readFile(join(root, "cut", "audio", "clean-01.json"), "utf8")).settings).toMatchObject({ pieces: 2 });
}, 120_000);

test("with AuK on this computer it runs as a process of its own, after ComfyUI is asked for its memory, and ComfyUI renders nothing", async () => {
  await useLocal();
  aukPython = "python.exe";
  const { ComfyClient } = await import("../src/server/comfy/client");
  const freedBefore: number[] = [];
  const freed = vi.spyOn(ComfyClient.prototype, "freeMemory").mockImplementation(async () => {
    freedBefore.push(aukRuns.length);
  });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:sample_rate=48000",
    "-af",
    "volume='if(between(t,9,10),0,1)':eval=frame",
    "-t",
    "20",
    join(root, "cut", "audio", "speech-03.wav"),
  ]);
  try {
    const queued = await ui("enhance_voice", { media: "cut/audio/speech-03.wav" });
    expect(await settle(queued.body.job_id)).toMatchObject({ status: "done", error: null });
  } finally {
    freed.mockRestore();
  }
  expect(freedBefore[0]).toBe(0);
  expect(aukGraphs).toEqual([]);
  // One process for the whole file: it loads once.
  expect(aukRuns).toHaveLength(1);
  expect(aukRuns[0]).toMatchObject({ python: "python.exe", modelsDir: join(root, ".models") });
  expect(aukRuns[0].pieces).toHaveLength(2);
  expect(aukRuns[0].pieces[0].seconds + aukRuns[0].pieces[1].seconds).toBeCloseTo(20, 2);
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=sample_rate,duration_ts",
    "-of",
    "csv=p=0",
    join(root, "cut", "audio", "clean-01.wav"),
  ]);
  expect(stdout.trim()).toBe("48000,960000");
  await expect(readdir(join(root, ".valryn", "enhance"))).resolves.toEqual([]);
}, 120_000);

test("pieces cover the sound once, in order, each at most AuK's limit, ending in the middle of the last pause in reach", async () => {
  const { planPieces, parsePauses } = await import("../src/server/queue/media/voice");
  expect(planPieces(10, [])).toEqual([{ from: 0, to: 10 }]);
  expect(planPieces(30, [])).toEqual([
    { from: 0, to: 14 },
    { from: 14, to: 28 },
    { from: 28, to: 30 },
  ]);
  expect(
    planPieces(30, [
      { start: 4, end: 5 },
      { start: 12, end: 13 },
      { start: 20, end: 21 },
    ]),
  ).toEqual([
    { from: 0, to: 12.5 },
    { from: 12.5, to: 20.5 },
    { from: 20.5, to: 30 },
  ]);
  expect(
    parsePauses(
      "[silencedetect] silence_start: 1.5\n[silencedetect] silence_end: 2.25 | silence_duration: 0.75\n[silencedetect] silence_start: 8\n",
      9,
    ),
  ).toEqual([
    { start: 1.5, end: 2.25 },
    { start: 8, end: 9 },
  ]);
});
