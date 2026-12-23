import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gradeLut, lutFile, parseCube, sampleCube, type Cube } from "../media/grade";
import { CAMERAS, cameraGraph } from "../media/cameras";
import { findLook, LOOKS } from "../media/looks";
import { fitGrade, frameLevels, frameStats, jumpScore, sampleFrame, sceneTarget, type FrameLevels } from "../media/match";
import { resolveCut, type Timeline, type TimelineItem } from "./cut";
import { setMatchedGrades } from "./cut-edit";
import type { CutGrade, ShotFile } from "./format";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { findScannedShot, scanProject, type ScannedEntity } from "./scan";
import { ffmpegPath, ffprobePath } from "../media/ffmpeg";

/*
  The cut's colour helpers: Match clips (each scene's clips brought to look
  shot together, media/match.ts), measure_cut (every picture measured, and the
  cuts that jump) and the look tiles the Inspector chooses
  from (one small frame through each built-in look).
*/

const run = promisify(execFile);

type Picture = TimelineItem & { path: string };
const isPicture = (item: TimelineItem): item is Picture => item.kind !== "title" && !!item.path;
/** A picture item's own grade, if it has one. */
const gradeOf = (item: Picture) => ("grade" in item.edit ? item.edit.grade : undefined);
/** Where in its source an item's middle plays; null for a still. */
const middleOf = (item: Picture) =>
  item.kind === "shot" ? (("in_s" in item.edit ? item.edit.in_s : undefined) ?? 0) + item.duration_s / 2 : null;

export interface MatchResult {
  matched: Array<{ item_id: string; label: string; scene_id: string | null; grade: CutGrade | null }>;
  skipped: Array<{ item_id: string; label: string; reason: string }>;
  /** How many items were skipped for each reason, so a long skipped list is not missed. */
  skipped_by_reason?: Record<string, number>;
}

function summarize(result: MatchResult): MatchResult {
  if (!result.skipped.length) return result;
  const counts: Record<string, number> = {};
  for (const entry of result.skipped) counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
  return { ...result, skipped_by_reason: counts };
}

/**
 * Match every scene's clips (or only `sceneIds`): a clip whose own grade was
 * set by hand or by the agent is left alone and listed; a clip graded by an
 * earlier match is matched again; a clip that would need a slider's whole
 * range (a close-up, a different subject) is left as shot and listed. A
 * scene with one clip has nothing to match.
 */
export async function matchClips(
  root: string,
  projectId: string,
  sceneIds?: string[],
  base?: string,
): Promise<MatchResult & { base: string }> {
  const timeline = await resolveCut(root);
  const result: MatchResult = { matched: [], skipped: [] };
  const scenes = new Map<string, Picture[]>();
  for (const item of timeline.items.filter(isPicture)) {
    if (sceneIds?.length && !sceneIds.includes(item.scene_id ?? "")) continue;
    const own = gradeOf(item);
    if (own && !own.match) {
      result.skipped.push({ item_id: item.item_id, label: item.label, reason: "has its own grade" });
      continue;
    }
    const key = item.scene_id ?? "";
    scenes.set(key, [...(scenes.get(key) ?? []), item]);
  }
  const grades: Array<{ item_id: string; grade: CutGrade | null }> = [];
  for (const [scene, items] of scenes) {
    if (items.length < 2) {
      for (const item of items) result.skipped.push({ item_id: item.item_id, label: item.label, reason: "only clip in its scene" });
      continue;
    }
    const frames: Array<{ item: Picture; pixels: Awaited<ReturnType<typeof sampleFrame>> }> = [];
    for (const item of items) {
      try {
        frames.push({ item, pixels: await sampleFrame(await resolveProjectPath(root, item.path), middleOf(item)) });
      } catch {
        result.skipped.push({ item_id: item.item_id, label: item.label, reason: "no frame could be read" });
      }
    }
    const target = sceneTarget(frames.map((frame) => frameStats(frame.pixels)));
    for (const { item, pixels } of frames) {
      const { grade: fitted, limited } = fitGrade(pixels, target);
      if (limited) {
        result.skipped.push({ item_id: item.item_id, label: item.label, reason: "too different from its scene to match safely" });
        // A grade an earlier match wrote is cleared, so the clip shows as shot.
        if (gradeOf(item)?.match) grades.push({ item_id: item.item_id, grade: null });
        continue;
      }
      const grade: CutGrade | null = Object.keys(fitted).length ? ({ ...fitted, match: true, matched_on: item.path } as CutGrade) : null;
      grades.push({ item_id: item.item_id, grade });
      result.matched.push({ item_id: item.item_id, label: item.label, scene_id: scene || null, grade });
    }
  }
  if (!grades.length) return { ...summarize(result), base: base ?? "" };
  const written = await setMatchedGrades(root, projectId, grades, base);
  return { ...summarize(result), base: written.base };
}

type RGB = [number, number, number];
const through = (cube: Cube | null, pixels: RGB[]): RGB[] => (cube ? pixels.map((pixel) => sampleCube(cube, pixel)) : pixels);

/** The storyboard frame a shot was made from: its start frame, else the first image among its references. */
async function storyboardOf(root: string, shot: ScannedEntity<ShotFile>): Promise<{ path: string; file: string } | null> {
  const conditioning = shot.data.conditioning;
  const named =
    conditioning?.mode === "references"
      ? conditioning.references.find((entry) => /\.(png|jpe?g|webp)$/i.test(entry))
      : conditioning
        ? conditioning.start
        : undefined;
  if (!named) return null;
  for (const relative of [`${shot.path}/${named}`, named]) {
    try {
      const file = await resolveProjectPath(root, relative);
      if ((await stat(file)).isFile()) return { path: relative, file };
    } catch {
      /* Not here. */
    }
  }
  return null;
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const rounded = <T extends object>(stats: T): T =>
  Object.fromEntries(Object.entries(stats).map(([key, value]) => [key, round(value as number)])) as T;
const difference = (a: FrameLevels, b: FrameLevels): FrameLevels =>
  rounded(
    Object.fromEntries(
      Object.keys(a).map((key) => [key, a[key as keyof FrameLevels] - b[key as keyof FrameLevels]]),
    ) as unknown as FrameLevels,
  );

export interface MeasuredItem {
  item_id: string;
  label: string;
  scene_id: string | null;
  start_s: number;
  take: string;
  locations: string[];
  /** The item's own grade, as the cut has it. */
  grade: CutGrade | null;
  /** The middle frame as the take holds it, and as the cut renders it (the film's grade, then the item's). */
  as_shot: FrameLevels;
  graded: FrameLevels;
  /** The storyboard the shot was made from, and the take as shot minus it: how far the model drifted. */
  storyboard: (FrameLevels & { path: string }) | null;
  drift: FrameLevels | null;
}
export interface CutJump {
  from_item_id: string;
  to_item_id: string;
  from_label: string;
  to_label: string;
  at_s: number;
  /** The weighted distance between the two graded frames (brightness and casts count most). */
  score: number;
  /** The graded second frame minus the first, per measure. */
  change: FrameLevels;
}

/**
 * The agent's scopes: every picture item's middle frame measured as shot, as
 * graded and against its storyboard, and how much each cut between two
 * neighbouring pictures jumps, largest first. Reads only.
 */
export async function measureCut(
  root: string,
): Promise<{ items: MeasuredItem[]; jumps: CutJump[]; skipped: Array<{ item_id: string; label: string; reason: string }> }> {
  const [timeline, scan] = await Promise.all([resolveCut(root), scanProject(root)]);
  const cubes = new Map<string, Promise<Cube>>();
  const cube = (hash: string) => {
    if (!cubes.has(hash)) cubes.set(hash, readFile(lutFile(hash), "utf8").then(parseCube));
    return cubes.get(hash)!;
  };
  const skipped: Array<{ item_id: string; label: string; reason: string }> = [];
  const measure = async (item: TimelineItem): Promise<MeasuredItem | null> => {
    if (!isPicture(item)) return null;
    let pixels: RGB[];
    try {
      pixels = await sampleFrame(await resolveProjectPath(root, item.path), middleOf(item));
    } catch {
      skipped.push({ item_id: item.item_id, label: item.label, reason: "no frame could be read" });
      return null;
    }
    const shot = item.shot_id ? (findScannedShot(scan, item.shot_id)?.shot ?? null) : null;
    const board = shot ? await storyboardOf(root, shot) : null;
    const boardStats = board ? await sampleFrame(board.file, null).then(frameLevels, () => null) : null;
    const as_shot = frameLevels(pixels);
    const graded = item.lut ? frameLevels(through(await cube(item.lut), pixels)) : as_shot;
    return {
      item_id: item.item_id,
      label: item.label,
      scene_id: item.scene_id,
      start_s: round(item.start_s),
      take: item.path,
      locations: shot?.data.cast?.locations ?? [],
      grade: gradeOf(item) ?? null,
      as_shot: rounded(as_shot),
      graded: rounded(graded),
      storyboard: board && boardStats ? { path: board.path, ...rounded(boardStats) } : null,
      drift: boardStats ? difference(as_shot, boardStats) : null,
    };
  };
  // A few at a time: each is two short FFmpeg reads.
  const measured: Array<MeasuredItem | null> = new Array(timeline.items.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (next < timeline.items.length) {
        const index = next++;
        measured[index] = await measure(timeline.items[index]);
      }
    }),
  );
  // A title card, or a picture that could not be read, sits between two pictures: no cut between them to judge.
  const jumps: CutJump[] = [];
  for (let index = 1; index < measured.length; index++) {
    const from = measured[index - 1];
    const to = measured[index];
    if (!from || !to) continue;
    jumps.push({
      from_item_id: from.item_id,
      to_item_id: to.item_id,
      from_label: from.label,
      to_label: to.label,
      at_s: to.start_s,
      score: round(jumpScore(from.graded, to.graded)),
      change: difference(to.graded, from.graded),
    });
  }
  return { items: measured.filter((entry): entry is MeasuredItem => !!entry), jumps: jumps.sort((a, b) => b.score - a.score), skipped };
}

/**
 * One small frame of `itemId` (else the first picture) as it is and through
 * each built-in look, as JPEGs in .valryn/previews/ (disposable), kept by what
 * went into them so choosing again is instant.
 */
export async function previewLooks(root: string, itemId?: string, timeline?: Timeline) {
  const cut = timeline ?? (await resolveCut(root));
  const pictures = cut.items.filter(isPicture);
  const item = (itemId && pictures.find((entry) => entry.item_id === itemId)) || pictures[0];
  if (!item) throw Object.assign(new Error("Nothing to preview yet: no shot has a take."), { status: 400 });
  const source = await resolveProjectPath(root, item.path);
  const info = await stat(source);
  const at = middleOf(item);
  const key = createHash("sha256")
    .update(JSON.stringify([item.path, info.size, info.mtimeMs, at, LOOKS]))
    .digest("hex")
    .slice(0, 16);
  const relative = `.valryn/previews/looks-${key}`;
  const dir = await resolveNewProjectPath(root, relative);
  const tiles = [
    { look: null as string | null, label: "None" },
    ...LOOKS.map((look) => ({ look: look.id as string | null, label: look.label })),
  ];
  const done = await Promise.all(
    tiles.map((tile) =>
      stat(path.join(dir, `${tile.look ?? "none"}.jpg`)).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (done.some((ready) => !ready)) {
    await mkdir(dir, { recursive: true });
    const frame = path.join(dir, "none.jpg");
    await run(
      ffmpegPath(),
      [
        "-v",
        "error",
        "-y",
        ...(at === null ? [] : ["-ss", String(at)]),
        "-i",
        source,
        "-frames:v",
        "1",
        "-vf",
        "scale=-2:160",
        "-q:v",
        "4",
        frame,
      ],
      { timeout: 60_000 },
    );
    for (const tile of tiles) {
      if (!tile.look || !findLook(tile.look)) continue;
      const lut = await gradeLut([{ look: tile.look }], async (file) => readFile(await resolveProjectPath(root, file), "utf8"));
      // FFmpeg reads the LUT from its own folder by plain name, so its path needs no filter escaping.
      await run(
        ffmpegPath(),
        [
          "-v",
          "error",
          "-y",
          "-i",
          frame,
          "-vf",
          `lut3d=file=${path.basename(lut!.file)}:interp=tetrahedral`,
          "-q:v",
          "4",
          path.join(dir, `${tile.look}.jpg`),
        ],
        { cwd: path.dirname(lut!.file), timeout: 60_000 },
      );
    }
  }
  return {
    item_id: item.item_id,
    label: item.label,
    tiles: tiles.map((tile) => ({ ...tile, path: `${relative}/${tile.look ?? "none"}.jpg` })),
  };
}

/**
 * One frame of `itemId` (else the first picture), graded as the cut grades
 * it, plain and through each camera finish, as JPEGs in .valryn/previews/
 * (disposable). A finish is drawn on the whole frame at its own size, then
 * the tile is the frame's middle at 1:1, so grain and halation show as they
 * will in the film. Kept by what went into them, so choosing again is instant.
 */
export async function previewCameras(root: string, itemId?: string, timeline?: Timeline) {
  const cut = timeline ?? (await resolveCut(root));
  const pictures = cut.items.filter(isPicture);
  const item = (itemId && pictures.find((entry) => entry.item_id === itemId)) || pictures[0];
  if (!item) throw Object.assign(new Error("Nothing to preview yet: no shot has a take."), { status: 400 });
  const source = await resolveProjectPath(root, item.path);
  const info = await stat(source);
  const at = middleOf(item);
  const recipes = CAMERAS.map((camera) =>
    cameraGraph([{ from: 0, to: 1, finish: { preset: camera.id, strength: 1 } }], { width: 16, height: 16 }, 24),
  );
  const key = createHash("sha256")
    .update(JSON.stringify([item.path, info.size, info.mtimeMs, at, item.lut, recipes]))
    .digest("hex")
    .slice(0, 16);
  const relative = `.valryn/previews/cameras-${key}`;
  const dir = await resolveNewProjectPath(root, relative);
  const tiles = [
    { camera: null as string | null, label: "None" },
    ...CAMERAS.map((camera) => ({ camera: camera.id as string | null, label: camera.label })),
  ];
  const done = await Promise.all(
    tiles.map((tile) =>
      stat(path.join(dir, `${tile.camera ?? "none"}.jpg`)).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (done.some((ready) => !ready)) {
    await mkdir(dir, { recursive: true });
    const frame = path.join(dir, "frame.png");
    // The grade's LUT is read from its own folder by plain name, so its path needs no filter escaping.
    const lut = item.lut ? lutFile(item.lut) : null;
    await run(
      ffmpegPath(),
      [
        "-v",
        "error",
        "-y",
        ...(at === null ? [] : ["-ss", String(at)]),
        "-i",
        source,
        "-frames:v",
        "1",
        ...(lut ? ["-vf", `lut3d=file=${path.basename(lut)}:interp=tetrahedral`] : []),
        frame,
      ],
      { timeout: 60_000, ...(lut ? { cwd: path.dirname(lut) } : {}) },
    );
    const { stdout } = await run(
      ffprobePath(),
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", frame],
      { timeout: 30_000 },
    );
    const [width, height] = stdout.trim().split(",").map(Number);
    const middle = "crop=trunc(iw/4)*2:trunc(ih/4)*2";
    for (const tile of tiles) {
      const graph = tile.camera
        ? `${cameraGraph([{ from: 0, to: 1, finish: { preset: tile.camera, strength: 1 } }], { width, height }, 24)};[v]${middle}[t]`
        : `[0:v]${middle}[t]`;
      await run(
        ffmpegPath(),
        [
          "-v",
          "error",
          "-y",
          "-i",
          frame,
          "-filter_complex",
          graph,
          "-map",
          "[t]",
          "-frames:v",
          "1",
          "-q:v",
          "3",
          path.join(dir, `${tile.camera ?? "none"}.jpg`),
        ],
        { timeout: 120_000 },
      );
    }
  }
  return {
    item_id: item.item_id,
    label: item.label,
    tiles: tiles.map((tile) => ({ ...tile, path: `${relative}/${tile.camera ?? "none"}.jpg` })),
  };
}
