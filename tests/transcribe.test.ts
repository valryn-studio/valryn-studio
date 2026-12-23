import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { buildTranscript, checkLine, lineUnits } from "../src/server/media/transcript";
import { laneOf } from "../src/server/queue/lanes";

/** A transcript of one segment that heard `text`. */
const spoken = (text: string) => ({ text, has_speech: true, segments: [{ start_s: 0, end_s: 1, text }] });

/*
  transcribe: what is said in a take or audio file, as a queued job whose
  transcript is kept in the file's sidecar, and the shot's written line beside
  what was heard. The recognizer (whisper.cpp) is mocked, and FAL only to prove nothing is sent there: each test
  says what is "heard" in a file. Every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
type Heard = {
  language: string | null;
  segments: Array<{ start_s: number; end_s: number; text: string; words?: Array<{ word: string; start_s: number; end_s: number }> }>;
};
/** What the recognizer hears, by the end of the file's path. */
let heard: Record<string, Heard> = {};
const recognized: Array<{ source: string; language?: string }> = [];
/** The Transcripts entries this computer lacks; none unless a test says so. */
let lacking: string[] = [];
/** When set, the recognizer waits on it, as a real one takes time. */
let hold: Promise<void> | null = null;
vi.mock("../src/server/media/whisper", async (original) => ({
  ...(await original<typeof import("../src/server/media/whisper")>()),
  whisperMissing: () => lacking,
  transcribeLocally: async (source: string, options: { language?: string } = {}) => {
    recognized.push({ source: source.replace(/\\/g, "/"), language: options.language });
    await hold;
    const key = Object.keys(heard).find((name) => source.replace(/\\/g, "/").endsWith(name));
    return key ? heard[key] : { language: "en", segments: [] };
  },
}));
const falCalls: Array<{ endpoint: string; input: unknown }> = [];
vi.mock("@fal-ai/client", () => ({
  fal: {
    config: () => {},
    storage: { upload: async () => "https://fal.example/sound.wav" },
    subscribe: async (endpoint: string, options: { input: unknown; onEnqueue?: (id: string) => void }) => {
      falCalls.push({ endpoint, input: options.input });
      options.onEnqueue?.("request-1");
      return { data: {}, requestId: "request-1" };
    },
  },
}));
vi.mock("../src/server/fal/client", async (original) => ({
  ...(await original<typeof import("../src/server/fal/client")>()),
  resolveFalApiKey: () => "test-key",
}));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { getQueueWorker } = await import("../src/server/queue/worker");
const { enqueueTranscribe } = await import("../src/server/queue/intake");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = { talk: crypto.randomUUID(), view: crypto.randomUUID() };
const shotDir = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
const take = (folder: string) => `scenes/01-intro/shots/${folder}/takes/take-01.mp4`;
const sha = async (relative: string) =>
  createHash("sha256")
    .update(await readFile(join(root, ...relative.split("/"))))
    .digest("hex");
const line = (text: string, start_s = 0.2, end_s = 0.9): Heard => ({ language: "en", segments: [{ start_s, end_s, text }] });

beforeEach(async () => {
  heard = {};
  hold = null;
  lacking = [];
  recognized.length = 0;
  falCalls.length = 0;
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-transcribe-"));
  projectId = crypto.randomUUID();
  for (const folder of ["01-talk", "02-view"]) await mkdir(join(shotDir(folder), "takes"), { recursive: true });
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Heard Film",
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
  for (const folder of ["01-talk", "02-view"]) {
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=160x90:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=300:sample_rate=32000",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(shotDir(folder), "takes", "take-01.mp4"),
    ]);
  }
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500",
    "-t",
    "1",
    join(root, "cut", "audio", "narration-01.wav"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  getQueueWorker().stopPolling();
  // A transcript a finished job set off still writes; the database closes after it.
  await getQueueWorker().whenIdle();
  db.close();
  await rm(root, { recursive: true, force: true });
});

function useLocal() {
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at) VALUES ('local-comfy', 'Local ComfyUI', 'local', 'http://127.0.0.1:8188', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "local-comfy" }),
  );
}
function useFal() {
  db.prepare(`INSERT INTO backends (id, name, kind, url, is_active) VALUES ('fal', 'FAL', 'fal', 'https://fal.ai', 1)`).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "fal" }),
  );
}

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

/** Transcribe files on this machine and answer with each one's transcript from wait_for_jobs. */
async function transcribed(media: string | string[]) {
  const queued = await ui("transcribe", { media });
  expect(queued.status).toBe(200);
  for (const id of queued.body.job_ids) expect(await settle(id)).toMatchObject({ status: "done", error: null });
  const waited = await ui("wait_for_jobs", { job_ids: queued.body.job_ids, timeout_seconds: 1 });
  return waited.body.jobs.map((job: { result: { transcript: Record<string, any> } }) => job.result.transcript);
}

test("a take is transcribed once, on this machine and free: the transcript is kept in its sidecar, the take is unchanged, and the shot's line is checked", async () => {
  useLocal();
  heard[take("01-talk")] = line(" Come in.");
  const before = await sha(take("01-talk"));

  let release = () => {};
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const queued = await ui("transcribe", { media: take("01-talk") });
  expect(queued).toMatchObject({
    status: 200,
    body: { provider: "local", estimate_usd: 0, files: [{ path: take("01-talk"), status: "queued" }] },
  });
  const [jobId] = queued.body.job_ids;
  // The same file asked for again while it waits is the same job.
  expect((await ui("transcribe", { media: take("01-talk") })).body.files[0]).toMatchObject({ status: "already_queued", job_id: jobId });
  const job = db.prepare(`SELECT type, json_extract(params_json, '$.routing.provider') AS provider FROM jobs WHERE id = ?`).get(jobId) as {
    type: string;
    provider: string;
  };
  expect(job).toEqual({ type: "audio_transcribe", provider: "local" });
  expect(laneOf(job.type, job.provider)).toBe("transcribe");
  release();
  expect(await settle(jobId)).toMatchObject({ status: "done", error: null });
  expect(db.prepare("SELECT cost_usd, cost_basis, output_path FROM jobs WHERE id = ?").get(jobId)).toEqual({
    cost_usd: 0,
    cost_basis: "measured",
    output_path: take("01-talk"),
  });

  // wait_for_jobs carries the transcript and the check against shot.json's dialogue.
  const waited = await ui("wait_for_jobs", { job_ids: [jobId], timeout_seconds: 1 });
  expect(waited.body.jobs[0].result.transcript).toMatchObject({
    path: take("01-talk"),
    text: "Come in.",
    language: "en",
    has_speech: true,
    segments: [{ start_s: 0.2, end_s: 0.9, text: "Come in." }],
    provider: "local",
    model: "whisper-large-v3-turbo",
    check: {
      expected: "Come in.",
      heard: "Come in.",
      matches: true,
      line_repeated: false,
      speech_without_dialogue: false,
      dialogue_not_heard: false,
      lines: [{ speaker: "Hero", text: "Come in.", times_heard: 1 }],
      words_missing: [],
      words_extra: [],
    },
  });

  // Kept in the take's own sidecar; no new media, and the take's bytes are as they were.
  expect((await readdir(join(shotDir("01-talk"), "takes"))).sort()).toEqual(["take-01.json", "take-01.mp4"]);
  const sidecar = JSON.parse(await readFile(join(shotDir("01-talk"), "takes", "take-01.json"), "utf8"));
  expect(sidecar).toMatchObject({
    kind: "video",
    role: "take",
    origin: "imported",
    transcript: { text: "Come in.", has_speech: true, language: "en" },
  });
  expect(await sha(take("01-talk"))).toBe(before);

  // Asked again it is read, not made: no job, and the recognizer is not run a second time.
  const again = await ui("transcribe", { media: take("01-talk") });
  expect(again.body).toMatchObject({
    job_ids: [],
    estimate_usd: 0,
    files: [{ status: "exists", job_id: null, transcript: { text: "Come in.", check: { matches: true } } }],
  });
  expect(recognized).toHaveLength(1);
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(1);

  // A second job for the file (asked for just as the first finished) reads the sidecar instead of recognizing again.
  const late = enqueueTranscribe({ projectId, source: take("01-talk"), durationS: 2, db });
  expect(await settle(late.jobId)).toMatchObject({ status: "done", error: null });
  expect(recognized).toHaveLength(1);

  // list_media shows it on the file, by path or by the id its sidecar now has.
  const listed = (await ui("list_media", { owner: ids.talk })).body.media.find((item: { path: string }) => item.path === take("01-talk"));
  expect(listed.transcript).toEqual({ has_speech: true, language: "en", text: "Come in." });
  expect((await ui("transcribe", { media: listed.id })).body.files[0]).toMatchObject({ status: "exists", path: take("01-talk") });
}, 60_000);

test("an export is heard like any file: the finished mix is transcribed into its own sidecar, with no line check", async () => {
  useLocal();
  await mkdir(join(root, "exports"), { recursive: true });
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=400", "-t", "1", join(root, "exports", "heard-film.mp3")]);
  heard["exports/heard-film.mp3"] = line(" Come in. Welcome home.");
  const [transcript] = await transcribed("exports/heard-film.mp3");
  expect(transcript).toMatchObject({ path: "exports/heard-film.mp3", text: "Come in. Welcome home.", has_speech: true });
  expect(transcript.check).toBeUndefined();
  const sidecar = JSON.parse(await readFile(join(root, "exports", "heard-film.json"), "utf8"));
  expect(sidecar).toMatchObject({ kind: "audio", role: "export", transcript: { text: "Come in. Welcome home." } });
  expect((await ui("transcribe", { media: "exports/heard-film.mp3" })).body.files[0]).toMatchObject({ status: "exists" });
}, 60_000);

test("word_times returns each word with its time, and hears again a transcript whose words ran early", async () => {
  useLocal();
  await mkdir(join(root, "exports"), { recursive: true });
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=400", "-t", "1", join(root, "exports", "timed.mp3")]);
  const words = [
    { word: "Come", start_s: 0.2, end_s: 0.4 },
    { word: "in.", start_s: 0.45, end_s: 0.9 },
  ];
  heard["exports/timed.mp3"] = { language: "en", segments: [{ start_s: 0.2, end_s: 0.9, text: " Come in.", words }] };
  // A plain call keeps the words in the sidecar only.
  const [plain] = await transcribed("exports/timed.mp3");
  expect(plain.word_times).toBe(true);
  expect(plain.segments[0].words).toBeUndefined();
  const asked = (await ui("transcribe", { media: "exports/timed.mp3", word_times: true })).body.files[0];
  expect(asked).toMatchObject({ status: "exists", transcript: { word_times: true } });
  expect(asked.transcript.segments[0].words).toEqual(words);
  // A transcript made before word times were on the file's clock has no usable words: word_times hears it again.
  const sidecarPath = join(root, "exports", "timed.json");
  const sidecar = JSON.parse(await readFile(sidecarPath, "utf8"));
  delete sidecar.transcript.words_on_file_clock;
  await writeFile(sidecarPath, JSON.stringify(sidecar));
  expect((await ui("transcribe", { media: "exports/timed.mp3" })).body.files[0]).toMatchObject({
    status: "exists",
    transcript: { word_times: false },
  });
  const again = await ui("transcribe", { media: "exports/timed.mp3", word_times: true });
  expect(again.body.files[0].status).toBe("queued");
  expect(await settle(again.body.job_ids[0])).toMatchObject({ status: "done" });
  const waited = await ui("wait_for_jobs", { job_ids: again.body.job_ids, timeout_seconds: 1 });
  expect(waited.body.jobs[0].result.transcript.segments[0].words).toEqual(words);
}, 60_000);

test("the check names a line said twice, speech in a shot with no dialogue, and a line that was not heard", async () => {
  useLocal();
  heard[take("01-talk")] = {
    language: "en",
    segments: [
      { start_s: 0.1, end_s: 0.8, text: " Come in!" },
      { start_s: 1.0, end_s: 1.7, text: " come in" },
    ],
  };
  heard[take("02-view")] = line(" Who is there?");
  const [talk, view] = await transcribed([take("01-talk"), take("02-view")]);
  expect(talk.check).toMatchObject({
    matches: false,
    line_repeated: true,
    lines: [{ times_heard: 2 }],
    words_missing: [],
    words_extra: ["come", "in"],
  });
  expect(view).toMatchObject({
    has_speech: true,
    check: { expected: null, heard: "Who is there?", speech_without_dialogue: true, matches: false, line_repeated: false },
  });

  // A file outside any shot has a transcript and no check.
  heard["cut/audio/narration-01.wav"] = line(" Long ago.");
  const [narration] = await transcribed("cut/audio/narration-01.wav");
  expect(narration).toMatchObject({ text: "Long ago.", has_speech: true });
  expect(narration.check).toBeUndefined();
}, 60_000);

test("silence is no speech: nothing heard in a shot with a line is dialogue_not_heard, and the recognizer's own notes are not words", async () => {
  useLocal();
  heard[take("01-talk")] = { language: "en", segments: [{ start_s: 0.5, end_s: 1.9, text: " *music*" }] };
  const [talk] = await transcribed(take("01-talk"));
  expect(talk).toMatchObject({
    text: "",
    has_speech: false,
    language: null,
    segments: [],
    non_speech_notes: ["music"],
    check: {
      expected: "Come in.",
      heard: "",
      matches: false,
      dialogue_not_heard: true,
      speech_without_dialogue: false,
      lines: [{ times_heard: 0 }],
      words_missing: ["come", "in"],
    },
  });
  // Nothing at all heard in a shot without dialogue is no finding.
  const [view] = await transcribed(take("02-view"));
  expect(view).toMatchObject({ has_speech: false, check: { expected: null, speech_without_dialogue: false, dialogue_not_heard: false } });
}, 60_000);

test("a video with no audio stream is answered without a job, and a still or an unknown file is refused", async () => {
  useLocal();
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=160x90:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shotDir("02-view"), "takes", "take-02.mp4"),
  ]);
  const silent = await ui("transcribe", { media: "scenes/01-intro/shots/02-view/takes/take-02.mp4" });
  expect(silent.body).toMatchObject({ job_ids: [], files: [{ status: "no_audio", has_speech: false, job_id: null }] });
  const refused = await ui("transcribe", { media: ["scenes/01-intro/shots/02-view/takes/nothing.mp4"] });
  expect(refused.status).toBe(400);
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
}, 60_000);

test("with Modal selected, a transcript still runs on this machine in the transcribe lane, and a forced language reaches the recognizer", async () => {
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at) VALUES ('modal-1', 'Modal', 'modal', 'https://example--valryn.modal.run', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  heard[take("01-talk")] = { language: "zh", segments: [{ start_s: 0, end_s: 1, text: "进来。" }] };
  const queued = await ui("transcribe", { media: take("01-talk"), language: "zh" });
  expect(queued.body).toMatchObject({ provider: "local", estimate_usd: 0 });
  const row = db.prepare(`SELECT backend_id, json_extract(params_json, '$.routing.provider') AS provider FROM jobs`).get() as {
    backend_id: string | null;
    provider: string;
  };
  expect(row).toEqual({ backend_id: null, provider: "local" });
  expect(laneOf("audio_transcribe", row.provider)).toBe("transcribe");
  expect(await settle(queued.body.job_ids[0])).toMatchObject({ status: "done" });
  expect(recognized).toEqual([expect.objectContaining({ language: "zh" })]);
}, 60_000);

test("with FAL selected a transcript is still made on this computer, free, and nothing is sent to FAL", async () => {
  useFal();
  heard[take("01-talk")] = line(" Come in.");
  // No spend guard is needed or taken: the op queues free work.
  const queued = await ui("transcribe", { media: take("01-talk") });
  expect(queued.body).toMatchObject({ provider: "local", estimate_usd: 0, files: [{ status: "queued" }] });
  const row = db
    .prepare(
      `SELECT backend_id, json_extract(params_json, '$.routing.provider') AS provider, json_extract(params_json, '$.routing.model_id') AS model FROM jobs`,
    )
    .get();
  expect(row).toEqual({ backend_id: null, provider: "local", model: "whisper-large-v3-turbo" });
  expect(laneOf("audio_transcribe", "fal")).toBe("transcribe");
  // A transcript never waits behind an export: they are separate lanes.
  expect(laneOf("assemble", "local")).toBe("files");
  expect(await settle(queued.body.job_ids[0])).toMatchObject({ status: "done", error: null });
  expect(recognized).toHaveLength(1);
  expect(falCalls).toEqual([]);
  expect(db.prepare("SELECT remote_id, cost_usd, cost_basis FROM jobs").get()).toEqual({
    remote_id: null,
    cost_usd: 0,
    cost_basis: "measured",
  });
  const waited = await ui("wait_for_jobs", { job_ids: queued.body.job_ids, timeout_seconds: 1 });
  expect(waited.body.jobs[0]).toMatchObject({
    provider: "local",
    cost_usd: 0,
    cost_basis: "measured",
    result: { transcript: { text: "Come in.", provider: "local", model: "whisper-large-v3-turbo", check: { matches: true } } },
  });
}, 60_000);

test("without the Transcripts pack on this computer the call is refused with the pack to install, and nothing is queued, on FAL too", async () => {
  useLocal();
  lacking = ["whisper-large-v3-turbo", "whisper-vad-silero"];
  const reply = await projectOp(projectId, "transcribe", { media: take("01-talk") });
  expect(reply).toMatchObject({ status: 409, ok: false });
  expect(reply.error!.message).toContain('install_model_packs({packs: ["transcripts"]})');
  // The data the app's missing-models dialog opens on.
  expect(reply.error!.data!.missing_models).toEqual([
    {
      backend_id: "host",
      backend_name: "This computer",
      models: [
        expect.objectContaining({
          id: "whisper-large-v3-turbo",
          pack: "transcripts",
          pack_name: "Whisper transcripts",
          filename: "ggml-large-v3-turbo-q5_0.bin",
          directory: "packs/whisper/models",
        }),
        expect.objectContaining({ id: "whisper-vad-silero", pack: "transcripts" }),
      ],
    },
  ]);
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);

  // FAL selected changes nothing: the recognizer is still this computer's.
  db.prepare("UPDATE backends SET is_active = 0").run();
  useFal();
  expect((await projectOp(projectId, "transcribe", { media: take("01-talk") })).status).toBe(409);
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
  expect(falCalls).toEqual([]);
}, 60_000);

test("lines are compared as words, and Chinese character by character, with case, punctuation, width and spacing dropped", () => {
  expect(lineUnits("Don't  STOP—now!")).toEqual(["dont", "stop", "now"]);
  expect(lineUnits("这讨债鬼。OK？")).toEqual(["这", "讨", "债", "鬼", "ok"]);
  const zh = [{ speaker: "父", text: "属虎的。我是龙，他偏是虎。" }];
  expect(checkLine(zh, spoken("属虎的我是龙他偏是虎"))).toMatchObject({
    matches: true,
    line_repeated: false,
    words_missing: [],
    words_extra: [],
  });
  expect(checkLine(zh, spoken("属虎的我是龙他是虎了"))).toMatchObject({ matches: false, words_missing: ["偏"], words_extra: ["了"] });
  // Each written line is counted on its own; one of two said twice is a repeat.
  const two = [
    { speaker: "A", text: "Come in." },
    { speaker: "B", text: "Thank you!" },
  ];
  expect(checkLine(two, spoken("Come in. Thank you. Thank you."))).toMatchObject({
    expected: "Come in. Thank you!",
    matches: false,
    line_repeated: true,
    lines: [{ times_heard: 1 }, { times_heard: 2 }],
    words_extra: ["thank", "you"],
  });
});

test("line_end_s is where the written line has all been heard, and speech after it is named", () => {
  const dialogue = [{ speaker: "Hero", text: "Come in. Sit down." }];
  const segments = (...parts: Array<[number, number, string]>) => ({
    text: parts.map(([, , text]) => text).join(" "),
    has_speech: true,
    segments: parts.map(([start_s, end_s, text]) => ({ start_s, end_s, text })),
  });
  expect(checkLine(dialogue, segments([0.2, 0.9, "Come in."], [1.1, 1.8, "Sit down."], [2.4, 3.1, "Uh, yeah."]))).toMatchObject({
    line_end_s: 1.8,
    speech_after_line: true,
  });
  expect(checkLine(dialogue, segments([0.2, 0.9, "Come in."], [1.1, 1.8, "Sit down."]))).toMatchObject({
    line_end_s: 1.8,
    speech_after_line: false,
  });
  // A word never heard leaves no end to cut at.
  expect(checkLine(dialogue, segments([0.2, 0.9, "Come in."], [1.1, 1.8, "Sit."]))).toMatchObject({
    line_end_s: null,
    speech_after_line: false,
  });
  expect(checkLine([], segments([0.2, 0.9, "Hello."]))).toMatchObject({ line_end_s: null });
});

test("a homophone the recognizer wrote matches the line by sound, never by text", () => {
  const line = [{ speaker: "啸谷", text: "啸谷，回家。" }];
  expect(checkLine(line, spoken("笑谷回家"))).toMatchObject({
    matches: false,
    matches_by_sound: true,
    words_missing: ["啸"],
    words_extra: ["笑"],
  });
  expect(checkLine(line, spoken("笑哭回家"))).toMatchObject({ matches: false, matches_by_sound: false });
  // A line without Chinese has no comparison by sound.
  expect(checkLine([{ speaker: "A", text: "Come in." }], spoken("Come in.")).matches_by_sound).toBeNull();
});

test("Whisper's stock phrases over silence are set apart, neither a stray voice nor a spoken line", () => {
  const stock = (...texts: string[]) => ({
    text: texts.join(""),
    has_speech: true,
    segments: texts.map((text, index) => ({ start_s: index, end_s: index + 1, text })),
  });
  // A silent shot where Whisper wrote its closing credits over the room tone.
  expect(checkLine([], stock("谢谢观看"))).toMatchObject({ speech_without_dialogue: false, stock_phrases: ["谢谢观看"] });
  expect(checkLine([], stock("字幕志愿者 杨茜茜"))).toMatchObject({ speech_without_dialogue: false });
  expect(checkLine([], stock("Thanks for watching!"))).toMatchObject({ speech_without_dialogue: false });
  // A real stray voice still counts.
  expect(checkLine([], stock("谢谢观看", "你去哪儿"))).toMatchObject({ speech_without_dialogue: true, stock_phrases: ["谢谢观看"] });
  // A spoken line with a stock phrase after it still matches; a stock phrase alone is not the line heard.
  const line = [{ speaker: "父", text: "回家吃饭" }];
  expect(checkLine(line, stock("回家吃饭", "中文字幕 李宗盛"))).toMatchObject({ matches: true, dialogue_not_heard: false });
  expect(checkLine(line, stock("谢谢观看"))).toMatchObject({ matches: false, dialogue_not_heard: true });
});

test("a segment keeps the confidence the recognizer gave its words", () => {
  const made = { provider: "local", model: "m" };
  expect(
    buildTranscript(
      {
        language: "zh",
        segments: [
          { start_s: 0, end_s: 1, text: "回家", confidence: 0.91234 },
          { start_s: 1, end_s: 2, text: "吃饭" },
        ],
      },
      made,
    ).segments,
  ).toEqual([
    { start_s: 0, end_s: 1, text: "回家", confidence: 0.91 },
    { start_s: 1, end_s: 2, text: "吃饭" },
  ]);
});

test("a transcript joins its segments, without spaces in Chinese, and keeps annotations apart from speech", () => {
  const made = { provider: "local", model: "m" };
  expect(
    buildTranscript(
      {
        language: "zh",
        segments: [
          { start_s: 0.16, end_s: 0.8, text: "属虎的" },
          { start_s: 0.8, end_s: 1.911, text: "我是龙" },
        ],
      },
      made,
    ),
  ).toMatchObject({
    text: "属虎的我是龙",
    language: "zh",
    has_speech: true,
    segments: [
      { start_s: 0.16, end_s: 0.8 },
      { start_s: 0.8, end_s: 1.91 },
    ],
  });
  expect(
    buildTranscript(
      {
        language: "en",
        segments: [
          { start_s: 0, end_s: 2, text: " [Music] Hello there. " },
          { start_s: 2, end_s: 3, text: " (applause)" },
          { start_s: 3, end_s: 4, text: " Bye." },
        ],
      },
      made,
    ),
  ).toMatchObject({
    text: "Hello there. Bye.",
    has_speech: true,
    non_speech_notes: ["music", "applause"],
    segments: [{ text: "Hello there." }, { text: "Bye." }],
  });
});

/** A finished generation job of this project that landed `output`. */
function landed(type: string, output: string, params: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, output_path, created_at, started_at, finished_at) VALUES (?, ?, ?, 'done', ?, ?, ?, ?, ?)`,
  ).run(id, projectId, type, JSON.stringify({ routing: { provider: "local" }, ...params }), output, now, now, now);
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as any;
}
const transcriptJobs = () =>
  db.prepare(`SELECT id, json_extract(params_json, '$.source') AS source FROM jobs WHERE type = 'audio_transcribe'`).all() as Array<{
    id: string;
    source: string;
  }>;

test("a take or line is transcribed as it lands, so the agent's transcribe joins that job instead of queuing after the batch", async () => {
  useLocal();
  // Queueing ticks the worker at once: the recognizer is held so the transcript is still open when the op asks.
  let release!: () => void;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const { transcribeLanded } = await import("../src/server/queue/auto-transcribe");
  const jobId = await transcribeLanded(db, landed("video_generate", take("01-talk")));
  expect(transcriptJobs()).toEqual([{ id: jobId, source: take("01-talk") }]);
  // Asked for the same file, the op joins it rather than queuing a second.
  expect((await ui("transcribe", { media: take("01-talk") })).body.files[0]).toMatchObject({ status: "already_queued", job_id: jobId });
  // Speech is heard too; music and sound effects are not.
  expect(await transcribeLanded(db, landed("audio_tts", "cut/audio/narration-01.wav"))).not.toBeNull();
  expect(await transcribeLanded(db, landed("audio_generate", "cut/audio/narration-01.wav"))).toBeNull();
  expect(transcriptJobs()).toHaveLength(2);
  release();
  expect(await settle(jobId!)).toMatchObject({ status: "done" });
});

test("a silent take, or a computer without Whisper, queues no transcript on landing, and the job that landed is untouched", async () => {
  useLocal();
  const { transcribeLanded } = await import("../src/server/queue/auto-transcribe");
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=160x90:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shotDir("02-view"), "takes", "take-01.mp4"),
  ]);
  const silent = landed("video_generate", take("02-view"));
  expect(await transcribeLanded(db, silent)).toBeNull();
  lacking = ["whisper-cli"];
  expect(await transcribeLanded(db, landed("video_generate", take("01-talk")))).toBeNull();
  expect(transcriptJobs()).toEqual([]);
  expect(db.prepare("SELECT status FROM jobs WHERE id = ?").get(silent.id)).toEqual({ status: "done" });
});

test("the worker queues the transcript when a take finishes", async () => {
  useLocal();
  const job = landed("video_generate", take("01-talk"));
  db.prepare("UPDATE jobs SET status = 'running', finished_at = NULL WHERE id = ?").run(job.id);
  const worker = getQueueWorker();
  worker.finishJob(db, { ...job, status: "running" }, "done");
  for (let tries = 0; tries < 100 && !transcriptJobs().length; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(transcriptJobs()).toEqual([{ id: expect.any(String), source: take("01-talk") }]);
});

test("a line is heard in the language it was spoken in, and a forced language is never answered by a transcript heard in another", async () => {
  useLocal();
  const { transcribeLanded } = await import("../src/server/queue/auto-transcribe");
  // Speech in Chinese is recognized as Chinese, not detected from a short clip.
  heard["narration-01.wav"] = { language: "zh", segments: [{ start_s: 0.1, end_s: 0.8, text: "请进" }] };
  const spoken = await transcribeLanded(db, landed("audio_tts", "cut/audio/narration-01.wav", { language_code: "Chinese" }));
  expect(await settle(spoken!)).toMatchObject({ status: "done" });
  expect(recognized.at(-1)).toMatchObject({ source: expect.stringContaining("narration-01.wav"), language: "zh" });

  // A take is detected; detection heard English.
  heard[take("01-talk")] = line(" Come in.");
  const detected = await transcribeLanded(db, landed("video_generate", take("01-talk")));
  expect(await settle(detected!)).toMatchObject({ status: "done" });
  expect(recognized.at(-1)!.language).toBeUndefined();
  expect((await ui("transcribe", { media: take("01-talk"), language: "en" })).body.files[0]).toMatchObject({ status: "exists" });
  // Asked for Chinese, the English transcript is not the answer: it is heard again with the language forced.
  const forced = (await ui("transcribe", { media: take("01-talk"), language: "zh" })).body.files[0];
  expect(forced.status).toBe("queued");
  expect(await settle(forced.job_id)).toMatchObject({ status: "done" });
  expect(recognized.at(-1)).toMatchObject({ source: expect.stringContaining(take("01-talk")), language: "zh" });
});

test("a forced language does not join an open transcript that was not asked for it", async () => {
  useLocal();
  let release!: () => void;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const { transcribeLanded } = await import("../src/server/queue/auto-transcribe");
  const detected = await transcribeLanded(db, landed("video_generate", take("01-talk")));
  const forced = (await ui("transcribe", { media: take("01-talk"), language: "zh" })).body.files[0];
  expect(forced).toMatchObject({ status: "queued" });
  expect(forced.job_id).not.toBe(detected);
  // Without a language, the op joins the one already running.
  expect((await ui("transcribe", { media: take("01-talk") })).body.files[0]).toMatchObject({ status: "already_queued" });
  release();
  for (const id of [detected!, forced.job_id]) expect(await settle(id)).toMatchObject({ status: "done" });
});

test("two transcripts run at once on this machine, and a third waits for a free slot", async () => {
  useLocal();
  let release!: () => void;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const queued = await ui("transcribe", { media: [take("01-talk"), take("02-view"), "cut/audio/narration-01.wav"] });
  expect(queued.body.job_ids).toHaveLength(3);
  // A tick waits for the jobs it starts, which the held recognizer keeps running, so it is not awaited here.
  for (let tries = 0; tries < 100 && recognized.length < 2; tries++) {
    void getQueueWorker().tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(recognized).toHaveLength(2);
  release();
  for (const id of queued.body.job_ids) expect(await settle(id)).toMatchObject({ status: "done" });
  expect(recognized).toHaveLength(3);
});
