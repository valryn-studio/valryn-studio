import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildRtxVsrGraph } from "../../comfy/graphs/rtx_vsr";
import { ffmpegPath } from "../../media/ffmpeg";
import { faceModelsDir, facesPython, FACES_PYTHON_MISSING, runFaceTool } from "../../media/face-tools";
import {
  analyzeTake,
  compositePlan,
  CODEFORMER_MIX,
  CODEFORMER_WEIGHT,
  fixSummary,
  STEADY,
  isSmallFace,
  MEASURE_EVERY_FRAME_UP_TO,
  type Candidate,
  type CastInShot,
  type FixMeasure,
  type TakeMeasure,
} from "../../media/faces";
import { storedFolderMediaPath } from "../../media/paths";
import { probeVideoAsync } from "../../media/probe";
import { getBackend } from "../../db/accessors/backends";
import { landFolderMedia } from "../../project-fs/land";
import { resolveNewProjectPath, resolveProjectPath } from "../../project-fs/paths";
import { findScannedShot, scanProject } from "../../project-fs/scan";
import { resolveCut } from "../../project-fs/cut";
import { pinTake } from "../../ops/lib/selections";
import type { FaceCast } from "../intake";
import { inStaging, type MediaJobHandler, type MediaJobHooks } from "../media-job-kit";

/*
  The finishing pass on faces. face_check measures every face in the cut's
  takes on this machine's CPU and reports, per shot and cast member, size,
  likeness to the sheet face (and to a chosen source image), melting frames
  and frames to skip. face_fix swaps one cast member's face in one take from
  a source image, keeps each swapped frame only where it is at least as good
  as the original (the gate), pastes back only an ellipse around that face,
  and lands the result as a new take beside the original. The arithmetic is
  in media/faces.ts; the pixels in scripts/faces.py.
*/

/** Measurements of a take are kept here, keyed by the take and the references, so a check asked again reads them. */
const MEASURE_DIR = ".valryn/faces/measure";
const MEASURE_VERSION = 1;

async function python(hooks: MediaJobHooks): Promise<string> {
  const connection = hooks.params.routing.connection_id ? getBackend(hooks.params.routing.connection_id, hooks.db) : null;
  const local =
    connection ??
    (hooks.db.prepare("SELECT models_dir FROM backends WHERE kind = 'local' ORDER BY is_active DESC LIMIT 1").get() as
      { models_dir: string | null } | undefined) ??
    null;
  const found = await facesPython(local);
  if (!found) throw new Error(FACES_PYTHON_MISSING);
  return found;
}

async function stamp(file: string): Promise<string> {
  const stat = await fs.promises.stat(file);
  return `${stat.size}:${Math.round(stat.mtimeMs)}`;
}

/** The references a take is measured against, by key: `<character id>:sheet` and `<character id>:source`. */
async function references(root: string, cast: FaceCast[]): Promise<{ refs: Record<string, string>; candidates: Candidate[] }> {
  const refs: Record<string, string> = {};
  const candidates: Candidate[] = [];
  for (const member of cast) {
    refs[`${member.id}:sheet`] = await resolveProjectPath(root, member.sheet);
    if (member.source) refs[`${member.id}:source`] = await resolveProjectPath(root, member.source);
    candidates.push({
      id: member.id,
      name: member.name,
      sheet: `${member.id}:sheet`,
      ...(member.source ? { source: `${member.id}:source` } : {}),
    });
  }
  return { refs, candidates };
}

/** Measure takes, reading what an earlier check kept and measuring the rest in one process. */
async function measureTakes(
  hooks: MediaJobHooks,
  takes: string[],
  refs: Record<string, string>,
  stride: number,
  span: [number, number],
  work: string,
): Promise<Map<string, TakeMeasure>> {
  const refStamps = await Promise.all(
    Object.entries(refs)
      .sort()
      .map(async ([key, file]) => `${key}=${file}@${await stamp(file)}`),
  );
  const dir = await resolveNewProjectPath(hooks.root, MEASURE_DIR);
  await fs.promises.mkdir(dir, { recursive: true });
  const found = new Map<string, TakeMeasure>();
  const todo: Array<{ take: string; path: string; out: string }> = [];
  for (const take of takes) {
    const file = await resolveProjectPath(hooks.root, take);
    const key = crypto
      .createHash("sha256")
      .update(JSON.stringify([MEASURE_VERSION, take, await stamp(file), refStamps, stride]))
      .digest("hex")
      .slice(0, 24);
    const out = path.join(dir, `${key}.json`);
    const kept = await fs.promises.readFile(out, "utf8").then(
      (text) => JSON.parse(text) as TakeMeasure,
      () => null,
    );
    if (kept) found.set(take, kept);
    else todo.push({ take, path: file, out });
  }
  if (todo.length) {
    await runFaceTool({
      python: await python(hooks),
      command: "measure",
      work,
      signal: hooks.signal,
      job: {
        models: faceModelsDir(),
        ffmpeg: ffmpegPath(),
        refs,
        stride,
        videos: todo.map(({ path: file, out }) => ({ path: file, out })),
      },
      onProgress: (fraction) => hooks.progress(span[0] + (span[1] - span[0]) * fraction),
    });
    for (const entry of todo) found.set(entry.take, JSON.parse(await fs.promises.readFile(entry.out, "utf8")) as TakeMeasure);
  }
  return found;
}

export interface CheckedShot {
  shot_id: string;
  take: string;
  cast: CastInShot[];
  unidentified_faces: number;
}

export const faceCheck: MediaJobHandler = {
  async run(hooks) {
    const request = hooks.params.request as {
      takes: Array<{ shot_id: string; take: string; cast?: string[] }>;
      cast: FaceCast[];
      stride: number;
      contact_sheets: boolean;
    };
    return inStaging(async (work) => {
      const { refs, candidates } = await references(hooks.root, request.cast);
      const measured = await measureTakes(
        hooks,
        request.takes.map((t) => t.take),
        refs,
        request.stride,
        [0.02, 0.9],
        work,
      );
      hooks.assertLive();
      // A shot whose cast names its characters is looked at for them alone: a crowd face is never taken for someone not in it.
      const shots: CheckedShot[] = request.takes.map(({ shot_id, take, cast: inShot }) => {
        const { cast, unidentified } = analyzeTake(
          measured.get(take)!,
          inShot ? candidates.filter((c) => inShot.includes(c.id)) : candidates,
        );
        return { shot_id, take, cast, unidentified_faces: unidentified };
      });
      const folder = `.valryn/faces/check-${hooks.job.id.slice(0, 8)}`;
      const dir = await resolveNewProjectPath(hooks.root, folder);
      await fs.promises.mkdir(dir, { recursive: true });
      // A contact sheet per character with low or melting shots: the sheet face, then worst, median and best frames of each.
      const contact: Record<string, string> = {};
      if (request.contact_sheets) {
        for (const member of request.cast) {
          const flagged = shots.flatMap((shot) =>
            shot.cast.filter((c) => c.character === member.id && (c.low || c.melting.length)).map((c) => ({ shot, c })),
          );
          if (!flagged.length) continue;
          const sheet = await resolveProjectPath(hooks.root, member.sheet);
          const out = `${folder}/${member.id}.jpg`;
          await runFaceTool({
            python: await python(hooks),
            command: "contact",
            work,
            signal: hooks.signal,
            job: {
              models: faceModelsDir(),
              out: await resolveNewProjectPath(hooks.root, out),
              rows: await Promise.all(
                flagged.map(async ({ shot, c }) => ({
                  title: `${member.name} · ${shot.take} · likeness ${c.likeness.mean} (worst ${c.likeness.worst})${c.melting.length ? ` · melting ${c.melting.length}` : ""} · ${c.face_px.median} px`,
                  tiles: [
                    { image: sheet, label: "sheet face" },
                    ...(await Promise.all(
                      c.frames.map(async (f) => ({
                        video: await resolveProjectPath(hooks.root, shot.take),
                        frame: f.frame,
                        box: f.box,
                        label: `frame ${f.frame} · ${f.likeness}`,
                      })),
                    )),
                  ],
                })),
              ),
            },
          });
          contact[member.id] = out;
        }
      }
      const report = {
        checked_at: new Date().toISOString(),
        stride: request.stride,
        shots,
        small: shots.flatMap((s) =>
          s.cast
            .filter((c) => c.small)
            .map((c) => ({ shot_id: s.shot_id, take: s.take, character: c.character, face_px: c.face_px.median })),
        ),
        low: shots.flatMap((s) =>
          s.cast.filter((c) => c.low).map((c) => ({ shot_id: s.shot_id, take: s.take, character: c.character, likeness: c.likeness.mean })),
        ),
        melting: shots.flatMap((s) =>
          s.cast
            .filter((c) => c.melting.length)
            .map((c) => ({ shot_id: s.shot_id, take: s.take, character: c.character, frames: c.melting })),
        ),
        contact_sheets: contact,
      };
      const out = `${folder}/report.json`;
      await fs.promises.writeFile(await resolveNewProjectPath(hooks.root, out), JSON.stringify(report, null, 1));
      hooks.progress(1);
      return { output_path: out, result: { report: out, ...report } };
    });
  },
  async recover() {
    throw new Error("A face check runs on this computer and is not recovered after a restart; queue it again (measured takes are kept).");
  },
};

export const faceFix: MediaJobHandler = {
  async run(hooks) {
    const request = hooks.params.request as {
      shot_id: string;
      take: string;
      character: FaceCast;
      source_kind: "sheet" | "face_source";
      pin: boolean;
      min_kept_pct?: number;
      max_toggles?: number;
      codeformer_mix?: number;
    };
    const member = request.character;
    const mix = request.codeformer_mix ?? CODEFORMER_MIX;
    const sourceImage = request.source_kind === "face_source" && member.source ? member.source : member.sheet;
    const original = await resolveProjectPath(hooks.root, hooks.params.source);
    const probe = await probeVideoAsync(original);
    if (!probe.width || !probe.height) throw new Error(`${hooks.params.source} is not a video.`);
    const size = { width: probe.width, height: probe.height };
    const py = await python(hooks);
    return inStaging(async (work) => {
      // Who and how big: the take measured every frame, as face_check measures it (so its measurement is reused,
      // and a small face it found is found again: sparser samples break a moving face's track), the target
      // found by likeness to their sheet face.
      const { refs, candidates } = await references(hooks.root, [member]);
      const measured = (await measureTakes(hooks, [hooks.params.source], refs, 1, [0.02, 0.08], work)).get(hooks.params.source)!;
      const seen = analyzeTake(measured, candidates).cast[0];
      if (!seen)
        throw new Error(
          `${member.name} was not found in ${hooks.params.source}: no face there is like their sheet face. Nothing was changed.`,
        );
      const small = isSmallFace(seen.face_px.median, Math.min(size.width, size.height));
      hooks.assertLive();
      // A small face is swapped on the take upscaled 2x by RTX VSR in Local ComfyUI, then brought back to the take's size.
      let workVideo = original;
      if (small) {
        hooks.progress(0.1);
        const grid = (value: number) => Math.ceil(value / 8) * 8;
        const files = await hooks.comfy(
          buildRtxVsrGraph({
            video: storedFolderMediaPath(hooks.job.project_id, hooks.params.source),
            width: grid(size.width * 2),
            height: grid(size.height * 2),
            prefix: `valryn/faces_${hooks.job.id.slice(0, 8)}`,
          }),
          work,
        );
        const video = files.find((file) => /\.(mp4|webm|mov)$/i.test(file));
        if (!video) throw new Error("ComfyUI saved no video for the 2x upscale.");
        workVideo = video;
      }
      hooks.assertLive();
      const frames = Math.round((probe.duration_s ?? 0) * (probe.fps ?? 24)) || 0;
      const swapped = path.join(work, "swapped.mkv");
      const measureOut = path.join(work, "fix.json");
      await runFaceTool({
        python: py,
        command: "fix",
        work,
        signal: hooks.signal,
        job: {
          models: faceModelsDir(),
          ffmpeg: ffmpegPath(),
          original,
          work: workVideo,
          swapped,
          measure_out: measureOut,
          ...(probe.fps ? { fps: probe.fps } : {}),
          target_refs: [refs[`${member.id}:sheet`], ...(refs[`${member.id}:source`] ? [refs[`${member.id}:source`]] : [])],
          source: await resolveProjectPath(hooks.root, sourceImage),
          codeformer_weight: CODEFORMER_WEIGHT,
          codeformer_mix: mix,
          steady: STEADY,
          measure_stride: frames > MEASURE_EVERY_FRAME_UP_TO ? 2 : 1,
        },
        onProgress: (fraction) => hooks.progress(0.15 + 0.65 * fraction),
      });
      hooks.assertLive();
      const measure = JSON.parse(await fs.promises.readFile(measureOut, "utf8")) as FixMeasure;
      // The never-worse gate and the paste-back ellipse, decided here, painted by the script.
      const plan = compositePlan(measure);
      const output = path.join(work, `${crypto.randomUUID()}.mp4`);
      await runFaceTool({
        python: py,
        command: "composite",
        work,
        signal: hooks.signal,
        job: { ffmpeg: ffmpegPath(), original, swapped, out: output, frames: plan, ...(probe.fps ? { fps: probe.fps } : {}) },
        onProgress: (fraction) => hooks.progress(0.8 + 0.15 * fraction),
      });
      hooks.assertLive();
      const summary = fixSummary(measure, plan);
      const scan = await scanProject(hooks.root);
      const found = findScannedShot(scan, request.shot_id);
      if (!found) throw new Error("The shot is no longer in this project.");
      const landed = landFolderMedia(
        hooks.root,
        { target_id: found.shot.data.id, target_kind: "shot", subfolder: "takes", role: "take" },
        output,
        {
          kind: "video",
          job_id: hooks.job.id,
          provider: "local",
          model: hooks.params.routing.model_id,
          parent: hooks.params.source,
          prompt_mode: "face_fix",
          has_audio: probe.has_audio,
          prompt: `Face fix: ${member.name}'s face in ${hooks.params.source} from ${sourceImage}`,
          settings: {
            character: member.id,
            source_image: sourceImage,
            source_kind: request.source_kind,
            small,
            upscaled_2x: small,
            codeformer_weight: CODEFORMER_WEIGHT,
            codeformer_mix: mix,
            steady: STEADY,
            face_px: seen.face_px.median,
            ...summary,
          },
          cost: { usd: 0, basis: "measured" as const },
        },
      );
      // The fix was asked for: it is pinned unless pin was false or a caller-requested kept_pct/toggles guard tripped.
      const unpinnedReasons: string[] = [];
      if (request.pin) {
        if (request.min_kept_pct !== undefined && summary.kept_pct < request.min_kept_pct) {
          unpinnedReasons.push(`kept_pct ${summary.kept_pct}% is under min_kept_pct ${request.min_kept_pct}%`);
        }
        if (request.max_toggles !== undefined && summary.toggles > request.max_toggles) {
          unpinnedReasons.push(`toggles ${summary.toggles} exceeds max_toggles ${request.max_toggles}`);
        }
      }
      const pinned = request.pin && unpinnedReasons.length === 0;
      if (pinned) await pinTake(hooks.job.project_id, found.shot.data.id, landed.path, hooks.db);
      // Cut items that name the original take by path keep playing it; they are reported, not rewritten.
      const timeline = await resolveCut(hooks.root).catch(() => null);
      const naming = (timeline?.items ?? [])
        .filter((item) => item.kind === "shot" && item.path === hooks.params.source && item.edit && "take" in item.edit && item.edit.take)
        .map((item) => item.item_id);
      return {
        output_path: landed.path,
        result: {
          path: landed.path,
          parent: hooks.params.source,
          character: member.id,
          source_image: sourceImage,
          small,
          pinned,
          ...summary,
          ...(unpinnedReasons.length ? { unpinned_reason: unpinnedReasons.join("; ") } : {}),
          ...(naming.length ? { cut_items_naming_original: naming } : {}),
        },
      };
    });
  },
  async recover() {
    throw new Error("A face fix runs on this computer and is not recovered after a restart; queue it again.");
  },
};
