import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  One picture in more than one language: each version's own cues and subtitles,
  exported as a film per language or as one MP4 with a sound and a subtitle
  track for each. Sound is told apart by pitch, measured from the delivered
  files: English narration is 400 Hz, Chinese 1600 Hz, the shared effect 6000 Hz.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut, planCut } = await import("../src/server/project-fs/cut");
const { stepCut } = await import("../src/server/project-fs/cut-edit");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-languages-"));
  projectId = crypto.randomUUID();
  const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  for (const [folder, color] of [
    ["01-a", "blue"],
    ["02-b", "green"],
  ] as const) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await writeFile(join(shot(folder), "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 3, description: folder }));
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=320x180:r=24`,
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=32000:cl=stereo",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(shot(folder), "takes", "take-01.mp4"),
    ]);
  }
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await mkdir(join(root, "subtitles"), { recursive: true });
  for (const [name, hz, seconds] of [
    ["en", 400, 1.5],
    ["zh", 1600, 2.5],
    ["fx", 6000, 1],
  ] as const) {
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${hz}:sample_rate=48000`,
      "-t",
      String(seconds),
      join(root, "cut", "audio", `${name}.wav`),
    ]);
  }
  await writeFile(
    join(root, "subtitles", "en.srt"),
    "1\n00:00:00,200 --> 00:00:01,200\nGood evening.\n\n2\n00:00:04,000 --> 00:00:05,000\nGood night.\n",
  );
  await writeFile(
    join(root, "subtitles", "zh.srt"),
    "1\n00:00:00,200 --> 00:00:01,800\n晚上好。\n\n2\n00:00:04,000 --> 00:00:05,200\n晚安。\n",
  );
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
}, 60_000);

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const op = async (name: string, input: object = {}) => {
  const answer = await projectOp(projectId, name, input);
  expect(answer.ok, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
  return answer.result;
};
const refused = async (name: string, input: object) => {
  const answer = await projectOp(projectId, name, input);
  expect(answer.ok).toBe(false);
  return answer.status;
};
const cutFile = async () => JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
const srts = () => Promise.all(["en", "zh"].map((name) => readFile(join(root, "subtitles", `${name}.srt`), "utf8")));

async function twoLanguages() {
  await op("set_languages", { languages: ["en", "zh"] });
  await op("set_subtitles", { path: "subtitles/en.srt" });
  await op("set_subtitles", { path: "subtitles/zh.srt", language: "zh" });
  await op("add_cue", { kind: "narration", path: "cut/audio/en.wav", start_s: 0.2, language: "en" });
  await op("add_cue", { kind: "narration", path: "cut/audio/zh.wav", start_s: 0.2, language: "zh" });
  await op("add_cue", { kind: "effects", path: "cut/audio/fx.wav", start_s: 4 });
}

/** How loud one pitch is in a span of one sound track. */
async function level(file: string, track: number, hz: number, from: number, seconds: number) {
  const band = `bandpass=f=${hz}:width_type=q:w=12`;
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-i",
    file,
    "-map",
    `0:a:${track}`,
    "-af",
    `atrim=start=${from}:duration=${seconds},${band},${band},volumedetect`,
    "-f",
    "null",
    "-",
  ]);
  return Number(/mean_volume: (-?[\d.]+|-inf) dB/.exec(stderr)?.[1] ?? -Infinity);
}
interface Stream {
  codec_type: string;
  codec_name: string;
  tags?: Record<string, string>;
  disposition: Record<string, number>;
}
async function streams(file: string, type: string): Promise<Stream[]> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file]);
  return (JSON.parse(stdout).streams as Stream[]).filter((stream) => stream.codec_type === type);
}
async function subtitleTrack(file: string, index: number) {
  return (await run("ffmpeg", ["-v", "error", "-i", file, "-map", `0:s:${index}`, "-f", "srt", "-"])).stdout;
}
/** How far apart the darkest and lightest points of a frame are: white text on a plain colour stands out. */
async function contrast(file: string, at: number) {
  const { stdout } = (await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  )) as unknown as { stdout: Buffer };
  const values = [...new Set(stdout)];
  return Math.max(...values) - Math.min(...values);
}
async function plays(file: string, track: number, language: "en" | "zh") {
  const [here, other] = language === "en" ? [400, 1600] : [1600, 400];
  const mine = await level(file, track, here, 0.4, 1);
  expect(mine, `track ${track} plays ${language}`).toBeGreaterThan(-35);
  expect(await level(file, track, other, 0.4, 1), `track ${track} is ${language} alone`).toBeLessThan(mine - 25);
  // The effect names no language, so every version has it.
  expect(await level(file, track, 6000, 4.2, 0.6), `track ${track} has the shared effect`).toBeGreaterThan(-45);
}

test("each version resolves its own cues and subtitles over one picture", async () => {
  await twoLanguages();
  const english = await resolveCut(root);
  const chinese = await resolveCut(root, undefined, { language: "zh" });
  expect(english.language).toBe("en");
  expect(english.languages).toEqual(["en", "zh"]);
  expect(english.cues.map((cue) => cue.path).sort()).toEqual(["cut/audio/en.wav", "cut/audio/fx.wav"]);
  expect(chinese.cues.map((cue) => cue.path).sort()).toEqual(["cut/audio/fx.wav", "cut/audio/zh.wav"]);
  expect(english.subtitles?.lines.map((line) => line.text)).toEqual(["Good evening.", "Good night."]);
  expect(chinese.subtitles?.lines.map((line) => line.text)).toEqual(["晚上好。", "晚安。"]);
  expect(chinese.items.map((item) => item.item_id)).toEqual(english.items.map((item) => item.item_id));
  expect(await refused("get_cut", { language: "fr" })).toBe(400);
}, 60_000);

test("separate exports a film per language with its own sound and subtitles", async () => {
  await twoLanguages();
  const result = await assembleCut(root, undefined, { versions: "separate" });
  expect(result.exports?.map((entry) => entry.language)).toEqual(["en", "zh"]);
  for (const entry of result.exports!) {
    const language = entry.language as "en" | "zh";
    expect(entry.path).toMatch(new RegExp(`^exports/Film-${language}-\\d{8}-\\d{6}`));
    const file = join(root, entry.path!);
    expect((await streams(file, "audio")).map((stream) => stream.tags?.language)).toEqual([language === "en" ? "eng" : "zho"]);
    await plays(file, 0, language);
    expect(await readFile(join(root, entry.srt_path!), "utf8")).toContain(language === "en" ? "Good evening." : "晚上好。");
    expect(JSON.parse(await readFile(join(root, entry.sidecar_path!), "utf8")).settings.language).toBe(language);
  }
}, 120_000);

test("tracks exports one MP4 with a sound and a subtitle stream per language", async () => {
  await twoLanguages();
  const result = await assembleCut(root, undefined, { versions: "tracks" });
  expect(result.exports).toBeUndefined();
  expect(result.path).toMatch(/^exports\/Film-en-zh-/);
  const file = join(root, result.path!);
  expect(await streams(file, "video")).toHaveLength(1);
  const sound = await streams(file, "audio");
  expect(sound.map((stream) => [stream.codec_name, stream.tags?.language])).toEqual([
    ["aac", "eng"],
    ["aac", "zho"],
  ]);
  // Players start on the main language.
  expect(sound.map((stream) => stream.disposition.default)).toEqual([1, 0]);
  expect((await streams(file, "subtitle")).map((stream) => [stream.codec_name, stream.tags?.language])).toEqual([
    ["mov_text", "eng"],
    ["mov_text", "zho"],
  ]);
  await plays(file, 0, "en");
  await plays(file, 1, "zh");
  expect(await subtitleTrack(file, 0)).toContain("Good night.");
  expect(await subtitleTrack(file, 1)).toContain("晚安。");
  expect(result.srt_paths).toEqual([result.path!.replace(".mp4", ".en.srt"), result.path!.replace(".mp4", ".zh.srt")]);
  // The picture is shared, so neither language is burned into it; one version's own film burns its lines.
  expect(await contrast(file, 0.7)).toBeLessThan(60);
  const burned = await assembleCut(root, undefined, { language: "zh" });
  expect(await contrast(join(root, burned.path!), 0.7)).toBeGreaterThan(100);
}, 120_000);

test("a picture edit moves every version’s subtitles, and one undo restores them all", async () => {
  await twoLanguages();
  const before = await srts();
  const { items } = await resolveCut(root);
  await op("ripple_delete", { item_ids: [items[0].item_id] });
  const [english, chinese] = await srts();
  // The second line sat at 4 s in both, ending on whole frames; a three-second shot before it is gone.
  expect(english).toContain("00:00:01,000 --> 00:00:02,000\nGood night.");
  expect(chinese).toContain("00:00:01,000 --> 00:00:02,208\n晚安。");
  await stepCut(root, projectId, "undo");
  expect(await srts()).toEqual(before);
  await stepCut(root, projectId, "redo");
  expect(await srts()).toEqual([english, chinese]);
}, 60_000);

test("a language whose cues or subtitles are in the cut is never dropped", async () => {
  await twoLanguages();
  expect(await refused("set_languages", { languages: ["en"] })).toBe(409);
  expect((await cutFile()).versions[0].subtitles).toBe("subtitles/zh.srt");
  // Reordering changes which one is main; each keeps its own subtitles.
  await op("set_languages", { languages: ["zh", "en"] });
  const turned = await cutFile();
  expect([turned.language, turned.subtitles, turned.versions]).toEqual([
    "zh",
    "subtitles/zh.srt",
    [{ language: "en", subtitles: "subtitles/en.srt" }],
  ]);
  expect(await refused("add_cue", { kind: "narration", path: "cut/audio/en.wav", start_s: 1, language: "fr" })).toBe(400);
  expect(await refused("assemble", { cut: true, versions: "tracks", language: "en" })).toBe(400);
}, 60_000);

test("subtitles set before the film had languages become the main one’s", async () => {
  await op("set_subtitles", { path: "subtitles/en.srt" });
  await op("set_languages", { languages: ["en", "zh"] });
  expect((await resolveCut(root)).subtitles?.path).toBe("subtitles/en.srt");
  expect((await resolveCut(root, undefined, { language: "zh" })).subtitles).toBeNull();
  await op("set_languages", { languages: [] });
  const cut = await cutFile();
  expect([cut.language, cut.versions, cut.subtitles]).toEqual([undefined, undefined, "subtitles/en.srt"]);
}, 60_000);

test("narration is kept clear only of narration heard with it", async () => {
  await op("set_languages", { languages: ["en", "zh"] });
  const { placed } = await op("place_narration", {
    cues: [
      { path: "cut/audio/en.wav", from_s: 0, language: "en" },
      { path: "cut/audio/zh.wav", from_s: 0, language: "zh" },
      { path: "cut/audio/zh.wav", from_s: 0, language: "zh" },
    ],
  });
  expect(placed[0].start_s).toBe(0);
  expect(placed[1].start_s).toBe(0);
  expect(placed[2].start_s).toBeGreaterThan(2.5);
}, 60_000);

test("subtitle lines are edited in the version named", async () => {
  await twoLanguages();
  await op("update_subtitle_line", { index: 0, text: "大家晚上好。", language: "zh" });
  const [english, chinese] = await srts();
  expect(chinese).toContain("大家晚上好。");
  expect(english).toContain("Good evening.");
}, 60_000);

test("a cut that names no language exports one film under the project’s own name", async () => {
  await op("set_subtitles", { path: "subtitles/en.srt" });
  expect(await refused("assemble", { cut: true, versions: "separate" })).toBe(400);
  const result = await assembleCut(root);
  expect(result.path).toMatch(/^exports\/Film-\d{8}-\d{6}\.mp4$/);
  expect(result.srt_path).toBe(result.path!.replace(".mp4", ".srt"));
  expect((await planCut(root)).items).toHaveLength(2);
}, 60_000);

test("each version’s subtitles are written from what that version says", async () => {
  const shotFile = join(root, "scenes", "01-intro", "shots", "01-a", "shot.json");
  await writeFile(
    shotFile,
    JSON.stringify({
      ...JSON.parse(await readFile(shotFile, "utf8")),
      dialogue: [{ speaker: "Host", language: "English", text: "Welcome." }],
    }),
  );
  await writeFile(
    join(root, "cut", "audio", "zh.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "欢迎。",
    }),
  );
  await writeFile(
    join(root, "cut", "audio", "en.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "Welcome.",
    }),
  );
  await op("set_languages", { languages: ["en", "zh"] });
  const { items } = await resolveCut(root);
  await op("update_item", { item_ids: [items[0].item_id], mute: true });
  await op("add_cue", { kind: "dialogue", path: "cut/audio/en.wav", start_s: 0.5, language: "en" });
  await op("add_cue", { kind: "dialogue", path: "cut/audio/zh.wav", start_s: 0.5, language: "zh" });
  const chinese = await op("export_srt", { cut: true, use_in_cut: true, language: "zh" });
  const text = await readFile(join(root, chinese.path), "utf8");
  expect(text).toContain("欢迎");
  // The English line in the muted take is not heard in this version.
  expect(text).not.toContain("Welcome");
  expect((await resolveCut(root, undefined, { language: "zh" })).subtitles?.path).toBe(chinese.path);
  expect((await resolveCut(root)).subtitles).toBeNull();
}, 60_000);
