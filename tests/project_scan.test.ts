import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentTake, effectiveFavorite, scanProject } from "../src/server/project-fs/scan";
import { validateProject } from "../src/server/project-fs/validate";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "valryn-scan-"));
  roots.push(root);
  await mkdir(join(root, "characters", "mother", "images"), { recursive: true });
  await mkdir(join(root, "scenes", "02-second", "shots", "10-later", "takes"), { recursive: true });
  await mkdir(join(root, "scenes", "01-first", "shots", "02-middle", "takes"), { recursive: true });
  await mkdir(join(root, "scenes", "01-first", "shots", "01-first", "takes"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Test",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(
    join(root, "characters", "mother", "character.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      name: "母亲",
      favorite: "images/sheet-01.png",
    }),
  );
  await writeFile(join(root, "characters", "mother", "images", "sheet-01.png"), "first");
  await writeFile(join(root, "characters", "mother", "images", "sheet-02.png"), "second");
  for (const [scene, shot] of [
    ["01-first", "01-first"],
    ["01-first", "02-middle"],
    ["02-second", "10-later"],
  ]) {
    await writeFile(join(root, "scenes", scene, "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: scene }));
    await writeFile(
      join(root, "scenes", scene, "shots", shot, "shot.json"),
      JSON.stringify({
        id: crypto.randomUUID(),
        duration_s: 5,
        ...(shot === "01-first" ? { pinned_take: "takes/take-01.mp4" } : {}),
      }),
    );
  }
  const takes = join(root, "scenes", "01-first", "shots", "01-first", "takes");
  await writeFile(join(takes, "take-01.mp4"), "old");
  await writeFile(join(takes, "take-02.mp4"), "new");
  await writeFile(
    join(takes, "take-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      origin: "valryn",
      created_at: "2026-01-01T00:00:00Z",
    }),
  );
  await writeFile(
    join(takes, "take-02.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      origin: "valryn",
      created_at: "2026-02-01T00:00:00Z",
    }),
  );
  return root;
}

test("scan orders folders and resolves explicit selection before newest media", async () => {
  const scan = await scanProject(await fixture());
  expect(scan.issues).toEqual([]);
  expect(scan.scenes.map((scene) => scene.path)).toEqual(["scenes/01-first", "scenes/02-second"]);
  expect(scan.scenes[0].shots.map((shot) => shot.path.split("/").at(-1))).toEqual(["01-first", "02-middle"]);
  expect(effectiveFavorite(scan.characters[0])?.path).toBe("characters/mother/images/sheet-01.png");
  expect(currentTake(scan.scenes[0].shots[0])?.path).toBe("scenes/01-first/shots/01-first/takes/take-01.mp4");
});

test("validate reports duplicate IDs and only fixes IDs when requested", async () => {
  const root = await fixture();
  const file = join(root, "characters", "mother", "character.json");
  const original = JSON.parse(await readFile(file, "utf8"));
  const project = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
  original.id = project.id;
  await writeFile(file, JSON.stringify(original));
  expect((await validateProject(root)).some((issue) => issue.message.includes("Duplicate id"))).toBe(true);
  expect(await validateProject(root, { fix: true })).toEqual([]);
  const fixed = JSON.parse(await readFile(file, "utf8"));
  expect(fixed.id).not.toBe(project.id);
  expect(fixed.name).toBe(original.name);
});

test("validate finds and fixes a duplicate id in a scene's own music cue", async () => {
  const root = await fixture();
  const audio = join(root, "scenes", "01-first", "audio");
  await mkdir(audio);
  const project = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
  await writeFile(join(audio, "music-01.wav"), "cue");
  await writeFile(
    join(audio, "music-01.json"),
    JSON.stringify({ id: project.id, kind: "audio", role: "music", origin: "valryn", created_at: "2026-01-01T00:00:00Z" }),
  );
  expect((await validateProject(root)).some((issue) => issue.message.includes("Duplicate id"))).toBe(true);
  expect(await validateProject(root, { fix: true })).toEqual([]);
  expect(JSON.parse(await readFile(join(audio, "music-01.json"), "utf8")).id).not.toBe(project.id);
});

test("stills filed as role-NN are named for their owner, not their file name", async () => {
  const root = await fixture();
  await writeFile(join(root, "characters", "mother", "images", "mine.png"), "user file");
  const scan = await scanProject(root);
  const { buildModel } = await import("../src/server/project-fs/model");
  const model = buildModel(scan.project!.id, scan, null);
  expect(model.images.map((image) => image.name).sort()).toEqual(["mine", "母亲 · Sheet 01", "母亲 · Sheet 02"]);
});

test("a still or take recreated under the same name carries a new modified_ms, so its card URL changes", async () => {
  // Deleting the newest take frees its number, and the next one lands on the same path.
  // Cards version their URL with modified_ms; the same value would serve the old picture.
  const { utimes } = await import("node:fs/promises");
  const { buildModel } = await import("../src/server/project-fs/model");
  const root = await fixture();
  const still = join(root, "characters", "mother", "images", "sheet-02.png");
  const take = join(root, "scenes", "01-first", "shots", "01-first", "takes", "take-02.mp4");
  const versions = async () => {
    const scan = await scanProject(root);
    const model = buildModel(scan.project!.id, scan, null);
    return {
      still: model.images.find((image) => image.path.endsWith("sheet-02.png"))!.modified_ms,
      take: model.generations.find((item) => item.path.endsWith("take-02.mp4"))!.modified_ms,
    };
  };
  await utimes(still, 1_800_000_000, 1_800_000_000);
  await utimes(take, 1_800_000_000, 1_800_000_000);
  expect(await versions()).toEqual({ still: 1_800_000_000_000, take: 1_800_000_000_000 });
  await rm(still);
  await rm(take);
  await writeFile(still, "replacement");
  await writeFile(take, "replacement");
  await utimes(still, 1_800_000_060, 1_800_000_060);
  await utimes(take, 1_800_000_060, 1_800_000_060);
  expect(await versions()).toEqual({ still: 1_800_000_060_000, take: 1_800_000_060_000 });
});

test("a shot's speech is its favorite clip, else the newest", async () => {
  const root = await fixture();
  const audio = join(root, "scenes", "01-first", "shots", "01-first", "audio");
  await mkdir(audio, { recursive: true });
  for (const [name, created, favorite] of [
    ["speech-01", "2026-01-01", true],
    ["speech-02", "2026-02-01", false],
  ] as const) {
    await writeFile(join(audio, `${name}.mp3`), name);
    await writeFile(
      join(audio, `${name}.json`),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "audio",
        role: "speech",
        origin: "valryn",
        created_at: `${created}T00:00:00Z`,
        ...(favorite ? { favorite: true } : {}),
      }),
    );
  }
  const { currentSpeech } = await import("../src/server/project-fs/scan");
  const shot = (await scanProject(root)).scenes[0].shots[0];
  expect(currentSpeech(shot)?.path.endsWith("speech-01.mp3")).toBe(true);
  await writeFile(
    join(audio, "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: "2026-01-01T00:00:00Z",
    }),
  );
  expect(currentSpeech((await scanProject(root)).scenes[0].shots[0])?.path.endsWith("speech-02.mp3")).toBe(true);
});

test("validation names a renamed valryn.json key, since the format would otherwise drop it silently", async () => {
  const root = await fixture();
  const project = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
  await writeFile(join(root, "valryn.json"), JSON.stringify({ ...project, default_voice: { stock: "zh-m-narrator" } }));
  expect(await validateProject(root)).toContainEqual({
    path: "valryn.json",
    pointer: "/default_voice",
    message: expect.stringContaining("narrator"),
  });
});

test("validation finds a conditioning frame named from the project's folder, as a render does", async () => {
  const root = await fixture();
  const file = join(root, "scenes", "01-first", "shots", "02-middle", "shot.json");
  const shot = JSON.parse(await readFile(file, "utf8"));
  const start = async (named: string) => {
    await writeFile(file, JSON.stringify({ ...shot, conditioning: { mode: "start", start: named } }));
    return (await validateProject(root)).filter((issue) => issue.pointer === "/conditioning/start");
  };
  expect(await start("characters/mother/images/sheet-01.png")).toEqual([]);
  expect(await start("characters/mother/images/sheet-09.png")).toHaveLength(1);
});
