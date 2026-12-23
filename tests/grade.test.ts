import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Grades compiled to one LUT and applied by FFmpeg's lut3d: an identity grade
  is never applied, the same grade compiles to the same file, a .cube look
  applies first, and an item's grade touches only its own frames. Real
  FFmpeg; every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut } = await import("../src/server/project-fs/cut");
const { setGrade } = await import("../src/server/project-fs/cut-edit");
const { compileLut, gradeColour, gradeLut, isIdentity, parseCube, sampleCube, LUT_SIZE } = await import("../src/server/media/grade");
const { LOOKS, lookColour } = await import("../src/server/media/looks");
const { matchClips, measureCut, previewLooks } = await import("../src/server/project-fs/cut-match");
const { GET: lutGet } = await import("../app/api/luts/[hash]/route");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = { a: crypto.randomUUID(), b: crypto.randomUUID(), title: crypto.randomUUID() };

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-grade-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Grade Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  for (const [folder, id] of [
    ["01-a", ids.a],
    ["02-b", ids.b],
  ] as const) {
    const shot = join(root, "scenes", "01-intro", "shots", folder);
    await mkdir(join(shot, "takes"), { recursive: true });
    await writeFile(join(shot, "shot.json"), JSON.stringify({ id, duration_s: 2 }));
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x606060:s=320x180:r=24",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      join(shot, "takes", "take-01.mp4"),
    ]);
  }
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: ids.a, shot: ids.a },
        { id: ids.b, shot: ids.b },
        { id: ids.title, title: "END", duration_s: 1 },
      ],
    }),
  );
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** The mean of each channel of the film's frame at a time, as 8-bit RGB. */
async function meanColour(file: string, at: number): Promise<[number, number, number]> {
  const { stdout } = (await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-vf", "scale=8:8,format=rgb24", "-f", "rawvideo", "-"],
    { encoding: "buffer" } as never,
  )) as unknown as { stdout: Buffer };
  const sum = [0, 0, 0];
  for (let index = 0; index < stdout.length; index += 3)
    for (let channel = 0; channel < 3; channel++) sum[channel] += stdout[index + channel];
  return sum.map((value) => value / (stdout.length / 3)) as [number, number, number];
}

test("a grade compiles to the same LUT every time, and a grade that changes nothing compiles to none", async () => {
  const grade = { exposure: 0.5, saturation: -0.2, lift: [0.02, 0, -0.02] as [number, number, number] };
  expect(compileLut([{ grade, look: null }])).toBe(compileLut([{ grade, look: null }]));
  expect(isIdentity({ exposure: 0, lift: [0, 0, 0] })).toBe(true);
  expect(await gradeLut([{}, null, { contrast: 0 }], async () => "")).toBeNull();
  const first = await gradeLut([grade], async () => "");
  expect(first).toEqual(await gradeLut([grade], async () => ""));
  expect(parseCube(await readFile(first!.file, "utf8")).size).toBe(LUT_SIZE);
  // The maths: a stop up brightens, no saturation is grey, warmer raises red over blue.
  expect(gradeColour([0.4, 0.4, 0.4], { exposure: 1 })[0]).toBeGreaterThan(0.5);
  const grey = gradeColour([0.8, 0.2, 0.4], { saturation: -1 });
  expect(grey[0]).toBeCloseTo(grey[1], 6);
  const warm = gradeColour([0.5, 0.5, 0.5], { temperature: 1 });
  expect(warm[0]).toBeGreaterThan(warm[2]);
});

test("an identity LUT through FFmpeg leaves the picture as it was, within rounding", async () => {
  const identity = compileLut([{ grade: {}, look: null }]);
  await writeFile(join(root, "identity.cube"), identity);
  const take = join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4");
  const graded = join(root, "graded.mp4");
  await run(
    "ffmpeg",
    ["-v", "error", "-i", take, "-vf", "lut3d=file=identity.cube:interp=tetrahedral", "-c:v", "libx264", "-crf", "0", graded],
    { cwd: root },
  );
  const [before, after] = [await meanColour(take, 0.5), await meanColour(graded, 0.5)];
  for (let channel = 0; channel < 3; channel++) expect(Math.abs(after[channel] - before[channel])).toBeLessThanOrEqual(1);
});

test("an item's grade touches only its frames, the film's every picture but the title card", async () => {
  const plain = await assembleCut(root);
  await setGrade(root, projectId, { item_ids: [ids.b], grade: { exposure: 1 } });
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => !!item.lut)).toEqual([false, true, false]);
  const graded = await assembleCut(root);
  const [a0, a1] = [await meanColour(join(root, plain.path), 0.5), await meanColour(join(root, graded.path), 0.5)];
  for (let channel = 0; channel < 3; channel++) expect(Math.abs(a1[channel] - a0[channel])).toBeLessThanOrEqual(2);
  const [b0, b1] = [await meanColour(join(root, plain.path), 1.5), await meanColour(join(root, graded.path), 1.5)];
  expect(b1[1] - b0[1]).toBeGreaterThan(30);

  // The film's grade reaches every picture item; a title card is never graded, and asking to grade one is refused.
  await setGrade(root, projectId, { grade: { saturation: -1, temperature: 0.5 } });
  expect((await resolveCut(root)).items.map((item) => !!item.lut)).toEqual([true, true, false]);
  await expect(setGrade(root, projectId, { item_ids: [ids.title], grade: { exposure: 1 } })).rejects.toThrow("never graded");
  // The LUT the player fetches is the one the render applied.
  const hash = (await resolveCut(root)).items[1].lut!;
  const served = await lutGet(new Request(`http://127.0.0.1/api/luts/${hash}`), { params: Promise.resolve({ hash }) });
  expect(served.status).toBe(200);
  expect(parseCube(await served.text()).size).toBe(LUT_SIZE);
  expect((await lutGet(new Request("http://127.0.0.1/api/luts/x"), { params: Promise.resolve({ hash: "../valryn" }) })).status).toBe(400);
}, 60_000);

test("a .cube look in the project applies first, and one that is missing or unreadable is refused", async () => {
  await expect(setGrade(root, projectId, { grade: { lut: "look/missing.cube" } })).rejects.toThrow("not a file in this project");
  await mkdir(join(root, "look"));
  await writeFile(join(root, "look", "broken.cube"), "LUT_3D_SIZE 2\n0 0 0\n");
  await expect(setGrade(root, projectId, { grade: { lut: "look/broken.cube" } })).rejects.toThrow("should hold 8 colours");
  // A two-point look that sends every colour to pure red.
  await writeFile(join(root, "look", "red.cube"), `LUT_3D_SIZE 2\n${Array(8).fill("1 0 0").join("\n")}\n`);
  await setGrade(root, projectId, { grade: { lut: "look/red.cube" } });
  const film = await assembleCut(root);
  const [r, g, b] = await meanColour(join(root, film.path), 0.5);
  expect(r).toBeGreaterThan(200);
  expect(g + b).toBeLessThan(40);
  const sidecar = JSON.parse(await readFile(join(root, film.sidecar_path), "utf8"));
  expect(sidecar.settings.graded_items).toEqual([true, true, false]);
}, 60_000);

test("a built-in look applies at its strength, an unknown one is refused, and every look keeps black black and moves colour", async () => {
  await expect(setGrade(root, projectId, { grade: { look: "no-such-look" } })).rejects.toThrow("No built-in look");
  const grey: [number, number, number] = [0.5, 0.5, 0.5];
  const full = sampleCube(parseCube(compileLut([{ grade: { look: "warm" }, look: null }])), grey);
  const half = sampleCube(parseCube(compileLut([{ grade: { look: "warm", look_strength: 0.5 }, look: null }])), grey);
  // Warm warms grey; half strength lands halfway between grey and the full look.
  expect(full[0]).toBeGreaterThan(full[2] + 0.05);
  for (let channel = 0; channel < 3; channel++) expect(half[channel]).toBeCloseTo((grey[channel] + full[channel]) / 2, 2);
  expect(isIdentity({ look: "warm" })).toBe(false);
  for (const look of LOOKS) {
    const black = lookColour([0, 0, 0], look.id);
    expect(Math.max(...black), look.id).toBeLessThan(0.1);
    // Skin, sky and foliage: a look changes at least one of them visibly.
    const probes: Array<[number, number, number]> = [
      [0.8, 0.55, 0.42],
      [0.35, 0.5, 0.75],
      [0.3, 0.5, 0.2],
    ];
    const moved = probes.some((probe) => lookColour(probe, look.id).some((value, channel) => Math.abs(value - probe[channel]) > 0.02));
    expect(moved, look.id).toBe(true);
  }
  await setGrade(root, projectId, { grade: { look: "bw" } });
  const film = await assembleCut(root);
  const [r, g, b] = await meanColour(join(root, film.path), 0.5);
  expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(4);
}, 60_000);

test("highlights and shadows move their own range and leave black and white where they are", () => {
  const at = (value: number, grade: object) => gradeColour([value, value, value], grade)[0];
  expect(at(0.25, { shadows: 0.5 })).toBeGreaterThan(0.27);
  expect(at(0.75, { shadows: 0.5 }) - 0.75).toBeLessThan(at(0.25, { shadows: 0.5 }) - 0.25);
  expect(at(0.75, { highlights: -0.5 })).toBeLessThan(0.73);
  for (const grade of [{ shadows: 1 }, { highlights: -1 }]) {
    expect(at(0, grade)).toBeCloseTo(0, 5);
    expect(at(1, grade)).toBeCloseTo(1, 5);
  }
});

test("Match clips brings an outlier to its scene, leaves a clip with its own grade alone, and its result renders", async () => {
  const c = crypto.randomUUID();
  const shot = join(root, "scenes", "01-intro", "shots", "03-c");
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id: c, duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x646262:s=320x180:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot, "takes", "take-01.mp4"),
  ]);
  // Shot b drifted: a little darker and bluer.
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x54585f:s=320x180:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(root, "scenes", "01-intro", "shots", "02-b", "takes", "take-01.mp4"),
  ]);
  // Shot d shows something else entirely (a white sky): no grade could match it without ruining it.
  const d = crypto.randomUUID();
  const other = join(root, "scenes", "01-intro", "shots", "04-d");
  await mkdir(join(other, "takes"), { recursive: true });
  await writeFile(join(other, "shot.json"), JSON.stringify({ id: d, duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0xe8e8e8:s=320x180:r=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(other, "takes", "take-01.mp4"),
  ]);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: ids.a, shot: ids.a },
        { id: ids.b, shot: ids.b },
        { id: c, shot: c },
        { id: d, shot: d },
      ],
    }),
  );

  const first = await matchClips(root, projectId);
  expect(first.skipped).toContainEqual(expect.objectContaining({ item_id: d, reason: "too different from its scene to match safely" }));
  expect(first.skipped_by_reason).toMatchObject({ "too different from its scene to match safely": 1 });
  const b = first.matched.find((entry) => entry.item_id === ids.b)!;
  expect(b.grade).toMatchObject({ match: true });
  expect(b.grade!.exposure!).toBeGreaterThan(0.1);
  expect(b.grade!.temperature!).toBeGreaterThan(0.05);
  // The typical clips barely move.
  for (const id of [ids.a, c])
    expect(Math.abs(first.matched.find((entry) => entry.item_id === id)!.grade?.exposure ?? 0)).toBeLessThan(0.15);

  const film = await assembleCut(root);
  const [ra, ga, ba] = await meanColour(join(root, film.path), 0.5);
  const [rb, gb, bb] = await meanColour(join(root, film.path), 1.5);
  expect(Math.abs(ra - rb) + Math.abs(ga - gb) + Math.abs(ba - bb)).toBeLessThan(12);

  // A grade set by hand is the user's: matching again leaves it and says so.
  await setGrade(root, projectId, { item_ids: [ids.b], grade: { exposure: 0.2 } });
  const again = await matchClips(root, projectId);
  expect(again.skipped).toContainEqual(expect.objectContaining({ item_id: ids.b, reason: "has its own grade" }));
  expect((await resolveCut(root)).items.find((item) => item.item_id === ids.b)!.edit).toMatchObject({ grade: { exposure: 0.2 } });
}, 120_000);

/** A one-second grey-ish take in a new shot folder; returns the shot's id. */
async function addShot(scene: string, folder: string, colour: string, shotJson: object = {}): Promise<string> {
  const id = crypto.randomUUID();
  const shot = join(root, "scenes", scene, "shots", folder);
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id, duration_s: 2, ...shotJson }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${colour}:s=320x180:r=24`,
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot, "takes", "take-01.mp4"),
  ]);
  return id;
}

test("measure_cut reports drift from the storyboard, the graded frame, and the cuts that jump, largest first", async () => {
  // Shot a's storyboard is brighter than its take: the model drifted darker.
  await mkdir(join(root, "scenes", "01-intro", "shots", "01-a", "storyboards"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0xa0a0a0:s=320x180",
    "-frames:v",
    "1",
    join(root, "scenes", "01-intro", "shots", "01-a", "storyboards", "first.png"),
  ]);
  await writeFile(
    join(root, "scenes", "01-intro", "shots", "01-a", "shot.json"),
    JSON.stringify({
      id: ids.a,
      duration_s: 2,
      cast: { characters: [], locations: ["Roof"], objects: [] },
      conditioning: { mode: "references", references: ["Someone", "storyboards/first.png"] },
    }),
  );
  const dark = await addShot("01-intro", "03-dark", "0x202020");
  const close = await addShot("01-intro", "04-close", "0x5c5c5c");
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: ids.a, shot: ids.a },
        { id: ids.b, shot: ids.b, grade: { exposure: 1 } },
        { id: close, shot: close },
        { id: ids.title, title: "MID", duration_s: 1 },
        { id: dark, shot: dark },
      ],
    }),
  );

  const measured = await measureCut(root);
  const a = measured.items.find((item) => item.item_id === ids.a)!;
  expect(a.locations).toEqual(["Roof"]);
  expect(a.storyboard).toMatchObject({ path: "scenes/01-intro/shots/01-a/storyboards/first.png" });
  expect(a.drift!.brightness).toBeLessThan(-0.15);
  const b = measured.items.find((item) => item.item_id === ids.b)!;
  expect(b.graded.brightness).toBeGreaterThan(b.as_shot.brightness + 0.1);
  expect(b.storyboard).toBeNull();
  // The title breaks the cut before the dark shot, so only the three neighbours are judged, the over-bright b's cuts first.
  expect(measured.jumps.map((jump) => [jump.from_item_id, jump.to_item_id])).toEqual(
    expect.arrayContaining([
      [ids.a, ids.b],
      [ids.b, close],
    ]),
  );
  expect(measured.jumps).toHaveLength(2);
  expect(measured.jumps[0].score).toBeGreaterThanOrEqual(measured.jumps[1].score);
  expect(measured.jumps[0].score).toBeGreaterThan(0.2);
}, 120_000);

test("the look tiles are one frame as it is and through every look", async () => {
  const preview = await previewLooks(root);
  expect(preview.tiles.map((tile) => tile.look)).toEqual([null, ...LOOKS.map((look) => look.id)]);
  for (const tile of preview.tiles) expect((await readFile(join(root, tile.path))).length).toBeGreaterThan(100);
  const [r, , b] = await meanColour(join(root, preview.tiles.find((tile) => tile.look === "warm")!.path), 0);
  expect(r).toBeGreaterThan(b + 5);
}, 60_000);

test("a look that is no longer built in applies as none, without a message", async () => {
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: ids.a, shot: ids.a }], grade: { look: "retired-look" } }));
  const timeline = await resolveCut(root);
  expect(timeline.issues).toEqual([]);
  expect(timeline.items[0].lut).toBeNull();
});

test("a compiled LUT nothing has used for a month is pruned, and one in use is kept and compiled again if asked for", async () => {
  const { LUT_CACHE_MAX_AGE_MS, pruneLuts } = await import("../src/server/media/grade");
  const { utimes } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  const old = await gradeLut([{ exposure: 0.25 }], async () => "");
  const recent = await gradeLut([{ exposure: 0.75 }], async () => "");
  const now = Date.now();
  const stale = new Date(now - LUT_CACHE_MAX_AGE_MS - 60_000);
  await utimes(old!.file, stale, stale);
  expect(await pruneLuts(now, true)).toBeGreaterThanOrEqual(1);
  expect(existsSync(old!.file)).toBe(false);
  expect(existsSync(recent!.file)).toBe(true);
  // The cut asks for it again: the same hash, compiled anew.
  expect(await gradeLut([{ exposure: 0.25 }], async () => "")).toEqual(old);
  expect(existsSync(old!.file)).toBe(true);
});

test("past the size cap the least recently used LUTs go first, and one used in the last hour stays", async () => {
  const { pruneLuts } = await import("../src/server/media/grade");
  const { utimes } = await import("node:fs/promises");
  const { existsSync, statSync } = await import("node:fs");
  const oldest = await gradeLut([{ exposure: 0.11 }], async () => "");
  const older = await gradeLut([{ exposure: 0.12 }], async () => "");
  const current = await gradeLut([{ exposure: 0.13 }], async () => "");
  const now = Date.now();
  await utimes(oldest!.file, new Date(now - 3 * 86_400_000), new Date(now - 3 * 86_400_000));
  await utimes(older!.file, new Date(now - 2 * 86_400_000), new Date(now - 2 * 86_400_000));
  // The folder holds this file's other LUTs too: a cap one LUT under what is there removes only the oldest.
  const { readdirSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const folder = dirname(current!.file);
  const total = readdirSync(folder)
    .filter((name) => name.endsWith(".cube"))
    .reduce((sum, name) => sum + statSync(join(folder, name)).size, 0);
  await pruneLuts(now, true, total - statSync(oldest!.file).size);
  expect([existsSync(oldest!.file), existsSync(older!.file), existsSync(current!.file)]).toEqual([false, true, true]);
  // Room for none: the day-old one goes, the one in use this hour stays.
  await pruneLuts(now, true, 0);
  expect([existsSync(older!.file), existsSync(current!.file)]).toEqual([false, true]);
});

test("a temporary LUT left by an interrupted compile is pruned after an hour, not a month", async () => {
  const { pruneLuts } = await import("../src/server/media/grade");
  const { utimes, writeFile } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  const compiled = await gradeLut([{ exposure: 0.4 }], async () => "");
  const leftover = `${compiled!.file}.1234.1700000000000.tmp`;
  await writeFile(leftover, "partial");
  const now = Date.now();
  const stale = new Date(now - 2 * 60 * 60 * 1000);
  await utimes(leftover, stale, stale);
  await pruneLuts(now, true);
  expect(existsSync(leftover)).toBe(false);
  expect(existsSync(compiled!.file)).toBe(true);
});

test("a cut whose LUTs are all compiled still prunes the ones nobody has used", async () => {
  const { LUT_CACHE_MAX_AGE_MS, pruneLuts } = await import("../src/server/media/grade");
  const { utimes } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  const old = await gradeLut([{ exposure: 0.3 }], async () => "");
  const used = await gradeLut([{ exposure: 0.6 }], async () => "");
  const stale = new Date(Date.now() - LUT_CACHE_MAX_AGE_MS - 60_000);
  await utimes(old!.file, stale, stale);
  // The last pruning was over an hour ago, so the next look at the cache may prune.
  await pruneLuts(Date.now() - 2 * 60 * 60 * 1000, true);
  // Only cache hits from here: nothing compiles.
  expect(await gradeLut([{ exposure: 0.6 }], async () => "")).toEqual(used);
  await vi.waitFor(() => expect(existsSync(old!.file)).toBe(false));
  expect(existsSync(used!.file)).toBe(true);
});
