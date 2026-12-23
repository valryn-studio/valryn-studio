import { z } from "zod";
import { defineOp, opError } from "./define";
import { allMedia, findMedia } from "../project-fs/model";
import {
  currentTake,
  effectiveFavorite,
  findScannedShot,
  scanProject,
  type ProjectMedia,
  type ScannedEntity,
  type ScannedProject,
} from "../project-fs/scan";
import type { CharacterFile } from "../project-fs/format";
import { findFolderAsset } from "../project-fs/folder-inputs";
import { resolveCut } from "../project-fs/cut";
import { assertHostPackInstalled } from "../models/host";
import { facesPython, FACES_PACK, FACES_PYTHON_MISSING } from "../media/face-tools";
import {
  STEADY,
  CODEFORMER_MIX,
  CODEFORMER_WEIGHT,
  GATE,
  IDENTIFY_MIN,
  LOW_LIKENESS,
  MELT_DROP,
  PROFILE_YAW,
  SMALL_FACE_PX,
  FACE_SIZE_AT,
} from "../media/faces";
import { enqueueFaceCheck, enqueueFaceFix, type FaceCast } from "../queue/intake";
import { getBackend } from "../db/accessors/backends";
import { resolveOperationRouting } from "../providers/routing";
import type Database from "better-sqlite3";

/*
  The finishing pass on faces: face_check measures, face_fix swaps. Both run
  on this computer and are free. Neither is meant while takes are still being
  replaced: the agent runs them when the user says the cut is final.
*/

/** A character's sheet face: their favorite still, else their newest sheet. */
export function sheetFace(character: ScannedEntity<CharacterFile>): ProjectMedia | null {
  const favorite = effectiveFavorite(character);
  if (favorite?.kind === "image") return favorite;
  const sheets = character.media.filter((item) => item.kind === "image" && item.sidecar?.role === "sheet");
  return sheets.sort((a, b) => Date.parse(b.sidecar?.created_at ?? "") - Date.parse(a.sidecar?.created_at ?? ""))[0] ?? null;
}

/** A character's chosen source image (`face_source` in their file), when it names a still in the project. */
function faceSource(scan: ScannedProject, character: ScannedEntity<CharacterFile>): ProjectMedia | null {
  const named = character.data.face_source;
  if (!named) return null;
  const found = findMedia(allMedia(scan), character.path, named);
  if (!found || found.kind !== "image")
    throw opError(
      400,
      `${character.data.name}'s face_source (${named}) is not a still in this project. Import the photo (import_media) and name its path.`,
    );
  return found;
}

function castOf(scan: ScannedProject, character: ScannedEntity<CharacterFile>): FaceCast | null {
  const sheet = sheetFace(character);
  if (!sheet) return null;
  const source = faceSource(scan, character);
  return { id: character.data.id, name: character.data.name, sheet: sheet.path, ...(source ? { source: source.path } : {}) };
}

function findCharacter(scan: ScannedProject, key: string): ScannedEntity<CharacterFile> {
  const found = findFolderAsset(scan, key);
  if (!found || found.kind !== "character") throw opError(404, `No character ${key}: name one by id, folder or name.`);
  return found.entity as ScannedEntity<CharacterFile>;
}

/** Refuse, with nothing queued, when this computer cannot run the face tools. */
async function requireFaceTools(db: Database.Database): Promise<void> {
  await assertHostPackInstalled(FACES_PACK);
  const routing = resolveOperationRouting("face_fix", undefined, db);
  const local = routing.connection_id ? getBackend(routing.connection_id, db) : null;
  if (!(await facesPython(local))) throw opError(409, FACES_PYTHON_MISSING);
}

const pct = (value: number) => Math.round(value * 100);

export const faceCheck = defineOp({
  name: "face_check",
  description: `Measure every cast member's face in the cut's takes, for the finishing pass (run it only when the user says the cut is final: takes replaced later waste it). Free, on this computer (its NVIDIA GPU with the Face finishing pack's GPU runtime, else its CPU; the Face finishing pack, which a refusal names when it is not installed: install_model_packs({packs: ["faces"]})), never a language model: people are identified by face-embedding likeness (ArcFace) to each character's sheet face (their favorite still), never by position or size; a shot whose cast lists characters is looked at for them alone (unless characters names others), so a crowd face is never taken for someone not in the shot. A queued job; wait_for_jobs returns its report, also written to the project's .valryn/faces/. Per shot and cast member: face_px (median and smallest box height), small (under ${SMALL_FACE_PX} px at ${FACE_SIZE_AT}p), likeness to the sheet face x100 (mean and worst frame, skipped frames left out), source_likeness to their face_source image when they have one, melting (frames ${pct(MELT_DROP)} points under their neighbours), skipped frames (profile: head turned past ${PROFILE_YAW}; covered: the detector unsure, a heuristic for a hand, phone or hair; absent: not found between their first and last frame, such as a back turned), low (mean under ${pct(LOW_LIKENESS)}), and match (how like the sheet the identified face is; under about ${pct(IDENTIFY_MIN) + 10} the identification itself is doubtful). Scores only flag shots for review: laughs, profiles, glasses and hats lower them without anything being wrong. contact_sheets (default true) writes one JPG per character with low or melting shots: the sheet face, then the worst, median and best frames of each. Measurements are kept, so a check asked again with nothing changed answers fast.`,
  kind: "job",
  input: {
    shots: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe(
        "Only these shots (by id or folder); by default every shot item in the cut. A shot not in the cut is checked on its current take.",
      ),
    characters: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe(
        "Only these characters (by id, folder or name), in every shot; by default every character with a sheet face who is not voice-only, and in a shot whose cast lists characters, only those.",
      ),
    exclude_characters: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Skip these characters (by id, folder or name), such as masked, armored or CGI characters."),
    stride: z
      .number()
      .int()
      .min(1)
      .max(6)
      .default(1)
      .describe("Measure every nth frame. 1 (the default) catches single-frame melting; 2 is twice as fast."),
    contact_sheets: z.boolean().default(true).describe("Write a contact sheet per character with low or melting shots."),
  },
  run: async ({ shots, characters, exclude_characters, stride, contact_sheets }, { project, db }) => {
    const scan = await scanProject(project.root);
    const excluded = new Set((exclude_characters ?? []).map((key) => findCharacter(scan, key).data.id));
    const wanted = (
      characters ? characters.map((key) => findCharacter(scan, key)) : scan.characters.filter((c) => !c.data.is_voice_only)
    ).filter((c) => !excluded.has(c.data.id));
    const cast: FaceCast[] = [];
    const noSheet: string[] = [];
    for (const character of wanted) {
      const member = castOf(scan, character);
      if (member) cast.push(member);
      else noSheet.push(character.data.name);
    }
    if (!cast.length) throw opError(400, "No character has a sheet face (a favorite still) to compare with.");
    let takes: Array<{ shot_id: string; take: string }>;
    if (shots) {
      const timeline = await resolveCut(project.root).catch(() => null);
      takes = shots.map((key) => {
        const found = findScannedShot(scan, key);
        if (!found) throw opError(404, `No shot ${key}.`);
        const inCut = timeline?.items.find((item) => item.kind === "shot" && item.shot_id === found.shot.data.id && item.path);
        const take = inCut?.path ?? currentTake(found.shot)?.path;
        if (!take) throw opError(400, `${found.shot.path} has no take.`);
        return { shot_id: found.shot.data.id, take };
      });
    } else {
      const timeline = await resolveCut(project.root);
      takes = timeline.items
        .filter((item) => item.kind === "shot" && item.shot_id && item.path)
        .map((item) => ({ shot_id: item.shot_id!, take: item.path! }));
      if (!takes.length) throw opError(400, "The cut has no shots with a take.");
    }
    takes = takes.filter((t, i) => takes.findIndex((u) => u.take === t.take) === i);
    // Unless characters were named, a shot whose cast lists characters is checked for them alone.
    const checked = takes.map((t) => {
      if (characters) return t;
      const listed = findScannedShot(scan, t.shot_id)?.shot.data.cast?.characters ?? [];
      const ids = listed.flatMap((name) => {
        const found = findFolderAsset(scan, name);
        if (found?.kind !== "character") return [];
        const id = (found.entity as ScannedEntity<CharacterFile>).data.id;
        return excluded.has(id) ? [] : [id];
      });
      return ids.length ? { ...t, cast: [...new Set(ids)] } : t;
    });
    await requireFaceTools(db);
    const queued = enqueueFaceCheck({ projectId: project.id, takes: checked, cast, stride, contactSheets: contact_sheets, db });
    return {
      status: queued.reused ? "already_queued" : "queued",
      job_id: queued.jobId,
      takes: takes.length,
      cast: cast.map((c) => c.name),
      ...(noSheet.length ? { no_sheet_face: noSheet } : {}),
      estimate_usd: 0,
      provider: "local",
      next: "Call wait_for_jobs with job_id; its result is the report.",
    };
  },
});

/** The face fix in a take's chain of fixes (it, its parent fix, and so on) made for this character, if any. */
function fixFor(scan: ScannedProject, take: ProjectMedia, character: string): ProjectMedia | null {
  const media = allMedia(scan);
  let at: ProjectMedia | null = take;
  for (let hops = 0; at && hops < 50; hops++) {
    const sidecar = at.sidecar as { prompt_mode?: string; parent?: string; settings?: { character?: string } } | null;
    if (sidecar?.prompt_mode !== "face_fix") return null;
    if (sidecar.settings?.character === character) return at;
    at = media.find((item) => item.path === sidecar.parent) ?? null;
  }
  return null;
}

export const faceFix = defineOp({
  name: "face_fix",
  description: `Fix one cast member's face in the current take of each named shot, for the finishing pass: their face is swapped from a source image (inswapper_128, with ${pct(CODEFORMER_MIX)}% of CodeFormer at ${CODEFORMER_WEIGHT} mixed over the swapped face only, or the call's codeformer_mix), the person found by likeness to their sheet face, never by position or size. The swap is steadied over time (its placement smoothed but held within ${STEADY.points.max_drift} px of the detected face, its colour matched to the original's, its detail blended with its neighbours' by optical flow). A face under ${SMALL_FACE_PX} px at ${FACE_SIZE_AT}p is swapped on the take upscaled 2x by RTX VSR in Local ComfyUI first. The never-worse gate keeps the original frame (cross-faded over ${GATE.erode} frames either side, and a kept stretch under ${GATE.min_run} frames between dropped ones dropped too, so the face does not flick) wherever the swap makes them less like the source (by more than ${pct(GATE.likeness.keep)} point), loses the face, changes the expression (mouth landmarks), turns the head, or makes anyone else less like themselves (under ${pct(GATE.bystander)}). Only a feathered ellipse around their face is taken from the fix; every other pixel and the sound are the original's. The result reports kept_pct (how much of the swap was kept) and toggles (how often it switches between the fix and the original): a low kept_pct or several toggles is a fix to look at before keeping. Each fix lands as a new take in the shot's takes/ (prompt_mode face_fix, parent the original), never replacing it, and is pinned (pin: false leaves it unpinned); pin_take with the original undoes it. Free and on this computer (a 4 s take in about 30 s on an NVIDIA GPU with the pack's GPU runtime, 3 to 5 minutes on the CPU), one queued job per shot on Local. source: sheet (the sheet face) or face_source (the image named by face_source in the character's file, such as their photo); by default face_source when they have one, else sheet. Use one source for all of a character's shots so they stay alike. A shot already fixed for this character answers exists; rerender: true fixes again from the take before that fix (only when that fix is the shot's current take).`,
  kind: "job",
  input: {
    character: z.string().min(1).describe("The cast member: id, folder or name."),
    shots: z.array(z.string().min(1)).min(1).max(100).describe("The shots to fix, by id or folder: their current takes."),
    source: z
      .enum(["sheet", "face_source"])
      .optional()
      .describe("The image to swap from: their sheet face, or the face_source image in their character file."),
    pin: z.boolean().default(true).describe("Pin each fix as its shot's current take."),
    min_kept_pct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe("With pin: leave the new take unpinned when the gate keeps less than this percentage of frames."),
    max_toggles: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("With pin: leave the new take unpinned when the gate switches between fix and original more than this many times."),
    rerender: z
      .boolean()
      .default(false)
      .describe("Fix again a shot already fixed for this character (a second call, after the first answered exists)."),
    codeformer_mix: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        `How much of CodeFormer's face is mixed over the swap, 0 to 1 (default ${CODEFORMER_MIX}): lower for a beard or hair that shimmers, higher for an extreme close-up.`,
      ),
  },
  run: async ({ character: key, shots, source, pin, min_kept_pct, max_toggles, rerender, codeformer_mix }, { project, db }) => {
    const scan = await scanProject(project.root);
    const character = findCharacter(scan, key);
    const member = castOf(scan, character);
    if (!member) throw opError(400, `${character.data.name} has no sheet face (a favorite still) to find them by.`);
    const kind = source ?? (member.source ? "face_source" : "sheet");
    if (kind === "face_source" && !member.source)
      throw opError(
        400,
        `${character.data.name} has no face_source in their character file. Import their photo (import_media), set face_source to its path, or use source: sheet.`,
      );
    await requireFaceTools(db);
    const results = shots.map((shotKey) => {
      const found = findScannedShot(scan, shotKey);
      if (!found) return { shot: shotKey, status: "not_found" as const };
      const shotId = found.shot.data.id;
      let take = currentTake(found.shot);
      if (!take) return { shot: found.shot.path, status: "no_take" as const };
      const earlier = fixFor(scan, take, member.id);
      // A fix of this take for them that is not current (unpinned, or made with pin: false) is there too.
      const beside = earlier
        ? null
        : allMedia(scan).find((item) => {
            const sidecar = item.sidecar as { prompt_mode?: string; parent?: string; settings?: { character?: string } } | null;
            return sidecar?.prompt_mode === "face_fix" && sidecar.parent === take!.path && sidecar.settings?.character === member.id;
          });
      if ((earlier || beside) && !rerender) return { shot: found.shot.path, status: "exists" as const, path: (earlier ?? beside)!.path };
      if (earlier) {
        if (earlier.path !== take.path)
          return {
            shot: found.shot.path,
            status: "refused" as const,
            reason: `${earlier.path} has other fixes made on top of it; pin it first to fix it again.`,
          };
        const parent = allMedia(scan).find((item) => item.path === (earlier.sidecar as { parent?: string } | null)?.parent);
        if (!parent) return { shot: found.shot.path, status: "refused" as const, reason: "The take this fix was made from is gone." };
        take = parent;
      }
      const queued = enqueueFaceFix({
        projectId: project.id,
        shotId,
        take: take.path,
        character: member,
        sourceKind: kind,
        pin,
        minKeptPct: min_kept_pct,
        maxToggles: max_toggles,
        codeformerMix: codeformer_mix,
        db,
      });
      return {
        shot: found.shot.path,
        status: queued.reused ? ("already_queued" as const) : ("queued" as const),
        take: take.path,
        job_id: queued.jobId,
      };
    });
    const jobIds = results.flatMap((r) => ("job_id" in r && r.job_id ? [r.job_id] : []));
    return {
      character: member.name,
      source: kind,
      source_image: kind === "face_source" ? member.source : member.sheet,
      shots: results,
      job_ids: jobIds,
      estimate_usd: 0,
      provider: "local",
      ...(jobIds.length
        ? { next: "Call wait_for_jobs with job_ids; each result has the new take's path and its likeness before and after (x100)." }
        : {}),
    };
  },
});

export const FACE_OPS = [faceCheck, faceFix] as const;
