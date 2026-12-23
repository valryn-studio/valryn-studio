import { afterEach, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getSchemaSql } from "../src/server/db/migrate";
import { previewScene, previewSpeechOnTake } from "../src/server/project-fs/previews";
import { probeVideoAsync } from "../src/server/media/probe";
import { scanProject } from "../src/server/project-fs/scan";

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "valryn-preview-"));
  roots.push(root);
  const id = crypto.randomUUID(),
    scene = crypto.randomUUID(),
    take = crypto.randomUUID(),
    speech = crypto.randomUUID();
  const shotDir = join(root, "scenes", "01-test", "shots", "01-test");
  await mkdir(join(shotDir, "takes"), { recursive: true });
  await mkdir(join(shotDir, "audio"));
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-test", "scene.json"), JSON.stringify({ id: scene, name: "Test" }));
  await writeFile(
    join(shotDir, "shot.json"),
    JSON.stringify({ id: crypto.randomUUID(), duration_s: 5, dialogue: [{ speaker: "A", text: "Hello", language: "English" }] }),
  );
  const source = join(shotDir, "takes", "take-01.mp4");
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=320x180:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    source,
  ]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", join(shotDir, "audio", "speech-01.wav")]);
  for (const [path, mediaId, kind, role] of [
    [join(shotDir, "takes", "take-01.json"), take, "video", "take"],
    [join(shotDir, "audio", "speech-01.json"), speech, "audio", "speech"],
  ])
    await writeFile(path, JSON.stringify({ id: mediaId, kind, role, origin: "valryn", created_at: "2026-09-26T00:00:00Z" }));
  const missing = join(root, "scenes", "01-test", "shots", "02-missing");
  await mkdir(missing);
  await writeFile(
    join(missing, "shot.json"),
    JSON.stringify({ id: crypto.randomUUID(), duration_s: 5, dialogue: [{ speaker: "A", text: "Missing", language: "English" }] }),
  );
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, ?, ?)").run(
    id,
    root,
    "Film",
    new Date().toISOString(),
  );
  return { root, id, scene, take, speech, source, db };
}

test("scene preview pads missing shots and speech locally, preserving takes and selections", async () => {
  const f = await fixture();
  try {
    const before = await readFile(f.source);
    const preview = await previewScene(f.id, f.scene, f.db);
    expect(preview.missing).toHaveLength(1);
    expect(preview.missing[0]).toMatchObject({ take: true, speech: true });
    expect(preview.path).toMatch(/^\.valryn\/previews\//);
    const probe = await probeVideoAsync(join(f.root, preview.path));
    expect(probe).toMatchObject({ width: 640, height: 360, has_audio: true });
    expect(probe.duration_s).toBeCloseTo(6, 1);
    expect(await readFile(f.source)).toEqual(before);
    expect((await scanProject(f.root)).scenes[0].shots[0].media.filter((media) => media.kind === "video")).toHaveLength(1);
    await expect(previewScene(f.id, "foreign", f.db)).rejects.toThrow("not found");
  } finally {
    f.db.close();
  }
}, 60_000);

test("speech overlay supports offsets and rejects foreign or traversal media ids", async () => {
  const f = await fixture();
  try {
    const before = await readFile(f.source);
    for (const offset of [-0.1, 0.25, -5, 5]) {
      const preview = await previewSpeechOnTake(f.id, f.take, f.speech, offset, f.db);
      expect((await probeVideoAsync(join(f.root, preview.path))).has_audio).toBe(true);
    }
    expect(await readFile(f.source)).toEqual(before);
    await expect(previewSpeechOnTake(f.id, "../outside.mp4", f.speech, 0, f.db)).rejects.toThrow("not found");
    await expect(previewSpeechOnTake(f.id, f.take, "foreign", 0, f.db)).rejects.toThrow("not found");
    await expect(previewSpeechOnTake("foreign", f.take, f.speech, 0, f.db)).rejects.toThrow("registered");
  } finally {
    f.db.close();
  }
}, 60_000);
