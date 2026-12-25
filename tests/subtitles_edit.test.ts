import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  The cut's subtitles as an editor edits them: lines retimed, split, merged,
  added and removed in the .srt itself under cut.json's base and undo;
  problems reported, never fixed; and the export burning them in its style,
  or shipping them as a stream, with the .srt beside it. Real FFmpeg.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut, readCut, readSrt } = await import("../src/server/project-fs/cut");
const { cutBase, editCut, stepCut, setSubtitles } = await import("../src/server/project-fs/cut-edit");
const { validateProject } = await import("../src/server/project-fs/validate");
const { projectOp } = await import("./helpers/api");
const { splitText } = await import("../src/server/ops/subtitles");

const run = promisify(execFile);
let root: string;
let projectId: string;
const SRT = "subtitles/zh.srt";

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-subtitles-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Subtitle Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 4 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=24",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot, "takes", "take-01.mp4"),
  ]);
  await mkdir(join(root, "subtitles"));
  await writeFile(join(root, SRT), "1\n00:00:00,500 --> 00:00:02,500\n我们走吧，天快黑了\n\n2\n00:00:02,500 --> 00:00:03,500\nGo now\n");
  await writeFile(join(root, "cut.json"), JSON.stringify({ subtitles: SRT }));
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** An op through /api/ops, answered as its result, or `{ error }` when refused. */
async function op(name: string, input: object) {
  const reply = await projectOp(projectId, name, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

const lines = async () => (await resolveCut(root)).subtitles!.lines.map(({ start, end, text }) => [start, end, text]);

test("a line is split at a pause near its time, merged back, retimed, added and removed in the .srt, and undo restores the file", async () => {
  const original = await readFile(join(root, SRT), "utf8");
  const split = await op("split_subtitle", { index: 0, at_s: 1.4, base: await cutBase(root) });
  expect(split.status).toBe(200);
  // The words are cut at the comma nearest the time, not mid-word.
  expect(await lines()).toEqual([
    [0.5, 1.417, "我们走吧，"],
    [1.417, 2.5, "天快黑了"],
    [2.5, 3.5, "Go now"],
  ]);
  expect((await op("merge_subtitles", { index: 0, base: split.body.base })).status).toBe(200);
  expect((await lines())[0]).toEqual([0.5, 2.5, "我们走吧，天快黑了"]);
  await op("update_subtitle_line", { index: 1, start_s: 2.6, text: "Go, now" });
  await op("add_subtitle_line", { start_s: 0, end_s: 0.4, text: "Before" });
  expect((await lines()).map((entry) => entry[2])).toEqual(["Before", "我们走吧，天快黑了", "Go, now"]);
  await op("remove_subtitle_line", { index: 0 });
  // cut.json itself was never rewritten; every step is undone through the file.
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8"))).toEqual({ subtitles: SRT });
  for (let step = 0; step < 5; step++) await stepCut(root, projectId, "undo");
  expect(await readFile(join(root, SRT), "utf8")).toBe(original.replace(/\n$/, "") + "\n");
  await stepCut(root, projectId, "redo");
  expect((await lines()).length).toBe(3);
});

// Only Windows refuses to replace a file that is open, so only there can this fail.
test("the cut and its subtitles are edited while they are being read", async () => {
  for (let turn = 0; turn < 6; turn++) {
    let reading = true;
    const reader = async (read: () => Promise<unknown>) => {
      while (reading) {
        await read();
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const readers = [() => readCut(root), () => readSrt(root, SRT), () => cutBase(root)].flatMap((read) => [reader(read), reader(read)]);
    try {
      expect(await op("update_subtitle_line", { index: 1, text: `Go ${turn}` })).toMatchObject({ status: 200 });
      expect(await op("set_subtitles", { burn: turn % 2 === 0 })).toMatchObject({ status: 200 });
      await stepCut(root, projectId, "undo");
    } finally {
      reading = false;
      await Promise.all(readers);
    }
  }
}, 60_000);

test("a base read before the .srt changed by hand is refused, and edits that make no sense are refused", async () => {
  const before = await cutBase(root);
  await writeFile(join(root, SRT), "1\n00:00:00,500 --> 00:00:01,000\nEdited by hand\n");
  expect((await op("update_subtitle_line", { index: 0, text: "Mine", base: before })).status).toBe(409);
  expect((await op("split_subtitle", { index: 0, at_s: 3 })).body.error).toContain("not inside line 1");
  expect((await op("merge_subtitles", { index: 0 })).body.error).toContain("nothing after it");
  expect((await op("update_subtitle_line", { index: 0, end_s: 0.2 })).body.error).toContain("must end after it starts");
  expect((await op("update_subtitle_line", { index: 4, text: "x" })).status).toBe(404);
  expect(splitText("one two three four", 0.5)).toEqual(["one two", "three four"]);
});

test("overlapping, late and long lines are reported in the timeline and validate_project, and the file is left as it is", async () => {
  await writeFile(
    join(root, SRT),
    "1\n00:00:00,000 --> 00:00:02,000\n一二三四五六七八九十\n\n2\n00:00:01,500 --> 00:00:02,500\nB\n\n3\n00:00:09,000 --> 00:00:10,000\nLate\n",
  );
  await setSubtitles(root, projectId, undefined, undefined, { style: { max_chars: 8 } });
  const text = await readFile(join(root, SRT), "utf8");
  const { subtitles } = await resolveCut(root);
  expect(subtitles!.issues.map((issue) => issue.index)).toEqual([0, 0, 2]);
  expect(subtitles!.issues.map((issue) => issue.message).join(" ")).toMatch(/past the start of line 2.*10 characters.*after the film ends/);
  const reported = (await validateProject(root)).filter((issue) => issue.path === SRT);
  expect(reported).toHaveLength(3);
  expect(await readFile(join(root, SRT), "utf8")).toBe(text);
});

/** The mean brightness of a frame's top and bottom fifths. */
async function bands(file: string, at: number) {
  const { stdout } = (await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-vf", "scale=64:36,format=rgb24", "-f", "rawvideo", "-"],
    { encoding: "buffer" } as never,
  )) as unknown as { stdout: Buffer };
  const row = (y: number) => {
    let red = 0,
      all = 0;
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 3;
      red += stdout[i] - (stdout[i + 1] + stdout[i + 2]) / 2;
      all += stdout[i] + stdout[i + 1] + stdout[i + 2];
    }
    return { red, all };
  };
  const sum = (from: number, to: number) => {
    let red = 0,
      all = 0;
    for (let y = from; y < to; y++) {
      const r = row(y);
      red += r.red;
      all += r.all;
    }
    return { red, all };
  };
  return { top: sum(0, 8), bottom: sum(28, 36) };
}

test("the export burns subtitles in their style, or ships them as a stream, and writes the .srt beside the film", async () => {
  await setSubtitles(root, projectId, undefined, undefined, { style: { color: "#FF0000", position: "top", size: 28 } });
  const burned = await assembleCut(root);
  const lit = await bands(join(root, burned.path), 1.5);
  expect(lit.top.red).toBeGreaterThan(200);
  expect(lit.bottom.all).toBe(0);
  const exports = await readdir(join(root, "exports"));
  expect(exports).toContain(burned.path.replace("exports/", "").replace(/\.mp4$/, ".srt"));

  await setSubtitles(root, projectId, undefined, undefined, { burn: false, soft: true });
  const soft = await assembleCut(root);
  const clean = await bands(join(root, soft.path), 1.5);
  expect(clean.top.all + clean.bottom.all).toBe(0);
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "s",
    "-show_entries",
    "stream=codec_name",
    "-of",
    "csv=p=0",
    join(root, soft.path),
  ]);
  expect(stdout.trim()).toBe("mov_text");
  const sidecar = JSON.parse(await readFile(join(root, soft.sidecar_path), "utf8"));
  expect(sidecar.settings).toMatchObject({ subtitles: SRT, subtitles_burned: false, subtitles_soft: true });
}, 120_000);

test("an edit that leaves the cut unreadable changes no subtitles: it is refused before the .srt is written", async () => {
  const before = await readFile(join(root, SRT), "utf8");
  await expect(
    editCut(root, projectId, {}, (cut, ctx) => {
      ctx.srt(SRT)[0].text = "Changed";
      (cut as any).edit = "not a list";
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(await readFile(join(root, SRT), "utf8")).toBe(before);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8"))).toEqual({ subtitles: SRT });
});
