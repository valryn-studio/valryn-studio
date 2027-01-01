import { planShare, SHARE_PRESETS, type SharePreset } from "../project-fs/fit-size";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { defineOp, opError } from "./define";
import {
  cutLanguage,
  cutOffVoices,
  exportCutSrt,
  exportLanguages,
  filmFrame,
  listSubtitleFiles,
  NARRATION_CLEARANCE_S,
  planCut,
  readCut,
  resolveCut,
  subtitlesOf,
  versionSubtitles,
} from "../project-fs/cut";
import { scanProject, shotIdOf } from "../project-fs/scan";
import {
  addCue,
  cutBase,
  cutHistory,
  placeNarration,
  removeCue,
  setCamera,
  setGrade,
  setLanguages,
  setMix,
  setSceneSkipped,
  setSubtitles,
  updateCue,
  updateCues,
} from "../project-fs/cut-edit";
import { CAMERAS } from "../media/cameras";
import { cameraSchema, gradeSchema, languageTag, subtitleStyleSchema } from "../project-fs/format";
import {
  BUS_TARGETS_LUFS,
  DEFAULT_DELIVERY,
  DELIVERY_TARGETS,
  estimatedDuckDb,
  LUFS_RANGE,
  TRUE_PEAK_CEILING_DBTP,
} from "../media/loudness";
import { exportProjectSrt } from "../project-fs/media-helpers";
import { matchClips, measureCut, previewCameras, previewLooks } from "../project-fs/cut-match";
import { BEAT_TOLERANCE_S, syncReport } from "../project-fs/sync";
import { layerSlivers } from "../project-fs/qa";
import { CUT_CROSS_S } from "../project-fs/subtitle-lines";
import { resolveNewProjectPath } from "../project-fs/paths";
import { projectModel } from "../project-fs/model";
import { assignCutAudio } from "../project/filing";
import { enqueueAssemble, enqueueUpscale } from "../queue/intake";
import { EXPORT_TARGETS, resolveExportDimensions } from "../../media/dims";
import { FILM_FPS } from "../project-fs/film-fps";
import { planExport } from "../project-fs/export-plan";
import { chooseUpscale, detailInput, requireUpscale, upscalerInput } from "./lib/upscale";

/**
 * The newest film in exports/, which the Assembly view plays and names as its
 * last render. Newest by modification time, so a film copied in by hand counts too.
 */
async function latestRender(root: string) {
  const dir = await resolveNewProjectPath(root, "exports");
  const names = await readdir(dir).catch(() => [] as string[]);
  const films = (
    await Promise.all(
      names
        .filter((name) => /\.mp4$/i.test(name))
        .map(async (name) => {
          const info = await stat(path.join(dir, name)).catch(() => null);
          return info?.isFile() ? { path: `exports/${name}`, modified: info.mtimeMs } : null;
        }),
    )
  )
    .filter((film): film is { path: string; modified: number } => !!film)
    .sort((x, y) => y.modified - x.modified);
  return films[0] ? { path: films[0].path, created_at: new Date(films[0].modified).toISOString() } : null;
}

const start_s = z.number().min(0).describe("Film time in seconds from 0:00.");

/** Add assigns unowned media: an unassigned file the cut now plays is filed into cut/audio/. Owned audio stays where it is. */
function filedInCut(projectId: string, relative: string, db: Database.Database): string {
  const unassigned = relative.startsWith("unassigned/audio/")
    ? projectModel(projectId, db)?.generations.find((item) => item.path === relative && item.media_kind === "audio")
    : undefined;
  return unassigned ? assignCutAudio(projectId, [unassigned.id], db)[0].to : relative;
}
/** Which of the film's versions an op reads or edits. */
export const version = languageTag
  .optional()
  .describe("The version, by language, in a film with more than one (set_languages). Omit for the main one.");
export const exportLanguage = languageTag
  .optional()
  .describe("The one version to export, in a film with more than one (set_languages). Omit for the main one.");
export const exportVersions = z
  .enum(["separate", "tracks"])
  .optional()
  .describe(
    "Every version, over one render of the picture: separate writes a film per language, each named for it, with its own subtitles burned or soft as they are set; tracks writes one MP4 with a sound track and a subtitle stream per language (nothing burned in), the main language first, and film.<language>.srt beside it.",
  );
/** The `base` get_cut returned; an edit sent with it is refused when cut.json has changed since. */
export const base = z
  .string()
  .optional()
  .describe("The base get_cut returned. The edit is refused (409) if cut.json changed since, instead of overwriting that change.");

export const getCut = defineOp({
  name: "get_cut",
  description: `Read cut.json as the Assembly view shows it: the resolved timeline (every picture item with its id, film time, length and take length; scene blocks; layers and their clips; cues; issues: what cannot be placed, and each narration or dialogue cue whose voice is cut off (its sound at the end is still speech or its decay, whatever its fade), with fix, the update_cue duration_s that ends it in a pause; shots without a take; takes_not_passed, each take in the cut with no review_media score or one under the pass mark; the subtitle layer with its lines), the newest film in exports/, \`base\` (pass it to an edit so it is refused if the cut changed since), how many steps undo and redo can take, and sync, the A/V lint from the transcripts: cuts (picture cuts that land inside a clause of narration or a dialogue cue, mid_sentence, and off_beat when over ${BEAT_TOLERANCE_S} s from the nearest pause, each with fix, the snap_cuts entry that moves it onto the pause), subtitles (lines that run over a cut by more than ${CUT_CROSS_S} s, end on a function word such as "For" or "the" (dangling_word), or break mid-clause with a pause close by), untranscribed and without_word_times (cues whose beats are unknown or only timed by segment), and clean when nothing is flagged. A mark in a cue's script (update_cue text, or its speech's prompt) counts where the transcript dropped it, so a cut at a written comma sits on a clause; a flag on a cue without word times says so, since its sentence is one clause until it is transcribed with word_times. layer_slivers: layer clips that stop 1 to 6 film frames short of a picture cut, the next clip on their track or the film's end, or start that late after a cut (kind gap: the picture under them flashes), or run that far past a cut or start that early before one (kind spill: they lie over the wrong item), counted in film frames (an item's start_s and duration_s are whole frames, as the export cuts it, and a clip covers frames ceil(start x 24) up to ceil(end x 24)), each with fix, the update_layer_clip start_s and duration_s that put both ends of the clip on their cuts' frames in one edit (every entry of a clip carries the same fix; with in_s: 0 where the clip's file, less its in_s, is shorter than that; null, with file_too_short giving file_s and needs_s, where the whole file is). For a compact plan with narration overlaps, use assemble({cut: true, plan: true}); for the beats themselves, get_beat_sheet.`,
  kind: "read",
  input: { language: version },
  run: async ({ language }, { project, scan: read }) => {
    const scan = read ?? (await scanProject(project.root));
    const timeline = await resolveCut(project.root, undefined, { language, scan });
    return {
      timeline,
      render: await latestRender(project.root),
      base: await cutBase(project.root),
      history: await cutHistory(project.root),
      sync: syncReport(timeline, scan),
      layer_slivers: layerSlivers(timeline),
    };
  },
});

export const setLanguagesOp = defineOp({
  name: "set_languages",
  description:
    "Name the languages the film comes out in, the main one first, as short tags (en, zh): one picture, and for each language its own narration, dialogue cues and subtitles. A cue that names a language (add_cue, place_narration, update_cue) plays in that version alone; a cue without one (music, effects) plays in all, and so does the takes' own sound: for a line spoken on camera, mute the item and lay each language's line as a dialogue cue. Subtitles already set become the main language's. get_cut, the subtitle ops, set_subtitles, export_srt and assemble take language; assemble and upscale_film export every version with versions. Text inside the picture and motion graphics is shared. A language whose cues or subtitles are still in the cut is refused, never dropped; [] goes back to a film without languages.",
  kind: "write",
  input: { languages: z.array(languageTag).max(8), base },
  run: async ({ languages, base: given }, { project }) => {
    const { result, base: next } = await setLanguages(project.root, project.id, languages, given);
    return { ...result, base: next };
  },
});

/** `warnings` for an edit's answer: the cues whose voice it left cut off, or nothing. The edit stands whatever this finds. */
async function voiceWarnings(root: string, cueIds: string[]) {
  if (!cueIds.length) return {};
  const warnings = await cutOffVoices(root, cueIds).catch(() => []);
  return warnings.length ? { warnings } : {};
}

export const addCueOp = defineOp({
  name: "add_cue",
  description:
    "Lay a project audio file (or a take, for its sound) over the cut as a music, narration, dialogue or effects cue at a film time, in cut.json. Cues of a kind may overlap. An unassigned file is filed into cut/audio/ first, as Add to cut does; audio another folder owns stays where it is. warnings names a voice the film's end cuts off, with the length it needs (fix); the cue is laid all the same. Nothing is generated or copied.",
  kind: "write",
  input: {
    kind: z.enum(["music", "narration", "dialogue", "effects"]),
    path: z.string().min(1).describe("Project-relative audio file, such as cut/audio/music-01.mp3."),
    start_s,
    note: z.string().optional().describe("A label for the cue in the Assembly view."),
    language: languageTag.optional().describe("The one language whose version plays it (set_languages). Omit for every version."),
    base,
  },
  run: async ({ base: given, ...input }, { project, db }) => {
    const cue = await addCue(project.root, project.id, { ...input, path: filedInCut(project.id, input.path, db) }, given);
    return { cue, base: await cutBase(project.root), ...(await voiceWarnings(project.root, [cue.id])) };
  },
});

export const placeNarrationOp = defineOp({
  name: "place_narration",
  description: `Give narration cues their start times, so none plays over a shot with a spoken line or over other narration. Each cue goes at the first place at or after where it belongs that keeps ${NARRATION_CLEARANCE_S} s clear of both: name where with shot_id (the start of that shot's first item), item_id or from_s; a cue already in the cut with none of them starts from where it is. cue_id moves a narration cue; path lays a project audio file as a new one (an unassigned file is filed into cut/audio/ first, as add_cue does). Cues are placed in the order given, each clear of the ones before. Without cues, every narration cue is settled again from where it is, in film order: call that after the picture changed. Each answer gives start_s, end_s, moved_s (how far past where it belonged), for a cue that moved clear_before_s (the latest clear start before where it belonged, null if none: a near miss is often better nudged there with from_s), and the items it plays over; a cue with no room before the film ends, or (with max_move_s) one that would move further than that, is listed in unplaced, with clear_after_s and clear_before_s, and left as it was. One undo step. Nothing is generated.`,
  kind: "write",
  input: {
    cues: z
      .array(
        z
          .object({
            cue_id: z.string().min(1).optional().describe("A narration cue in the cut, to move."),
            path: z.string().min(1).optional().describe("Or a project-relative audio file, to lay as a new narration cue."),
            shot_id: z
              .string()
              .min(1)
              .optional()
              .describe("The shot it belongs to, by id or folder path: it goes at that shot's start, or the first clear place after."),
            item_id: z.string().min(1).optional().describe("Or the picture item (timeline.items[].item_id)."),
            from_s: start_s.optional(),
            note: z.string().optional().describe("A label for the cue in the Assembly view."),
            language: languageTag
              .optional()
              .describe(
                "For a new cue, the one language whose version plays it (set_languages); it is only kept clear of narration heard with it.",
              ),
          })
          .strict(),
      )
      .min(1)
      .max(200)
      .optional()
      .describe("Omit to settle every narration cue again from where it is."),
    max_move_s: z
      .number()
      .min(0)
      .max(3600)
      .optional()
      .describe(
        "Refuse to move a cue further than this past where it belongs; it is listed in unplaced instead, with where it would fit before and after.",
      ),
    base,
  },
  run: async ({ cues, max_move_s, base: given }, { project, db }) => {
    const scan = cues?.some((cue) => cue.shot_id) ? await scanProject(project.root) : null;
    const filed = cues?.map((cue) => ({
      ...cue,
      ...(cue.path ? { path: filedInCut(project.id, cue.path, db) } : {}),
      ...(cue.shot_id ? { shot_id: shotIdOf(scan!, cue.shot_id) } : {}),
    }));
    const { result, base: next } = await placeNarration(project.root, project.id, { cues: filed, max_move_s }, given);
    return { ...result, base: next };
  },
});

const cueFields = {
  start_s: start_s.optional(),
  in_s: z.number().min(0).nullable().optional(),
  duration_s: z.number().positive().nullable().optional(),
  gain_db: z.number().min(-40).max(12).nullable().optional(),
  fade_in_s: z.number().min(0).max(10).nullable().optional(),
  fade_out_s: z.number().min(0).max(10).nullable().optional(),
  note: z.string().nullable().optional(),
  voice: z.enum(["original", "clean", "effects"]).nullable().optional(),
  text: z.string().nullable().optional(),
  language: languageTag.nullable().optional().describe("The one language whose version plays it; null plays it in every version."),
};

/** Whether an update_cue entry can change where its voice stops. */
const setsLength = (fields: { start_s?: number; duration_s?: number | null; in_s?: number | null; voice?: string | null }) =>
  fields.start_s !== undefined || fields.duration_s !== undefined || fields.in_s !== undefined || fields.voice !== undefined;

export const updateCueOp = defineOp({
  name: "update_cue",
  description:
    "Change a cue in cut.json: its start time, where it starts in its file (in_s), how long it plays (duration_s; null plays to its file's end), its level (gain_db, on top of the level its bus measures it to), its fades, its note, its voice (\"clean\" plays its clean voice from enhance_voice, \"effects\" its sound without the voice), or a narration cue's text (the words it plays, which export_srt({cut: true}) uses before its speech file's own text; set it on a trimmed or split copy). null returns a field to its kind's rule. The audio file is unchanged. warnings names each narration or dialogue cue whose new start, length, in_s or voice leaves its voice cut off (judged by its sound, whatever its fade), with fix, the duration_s that ends it in a pause; the edit is made all the same. Name one cue with cue_id and its fields, or change many in one edit and one undo step with cues (up to 500, each a cue_id with its own fields); a cues entry that is refused refuses them all, naming its cue, and nothing is written.",
  kind: "write",
  input: {
    cue_id: z.string().min(1).optional(),
    ...cueFields,
    cues: z
      .array(z.object({ cue_id: z.string().min(1), ...cueFields }).strict())
      .min(1)
      .max(500)
      .optional()
      .describe("Several cues, each with its own fields, changed in one edit, in place of cue_id and fields."),
    base,
  },
  run: async ({ cue_id, cues, base: given, ...fields }, { project }) => {
    if (!cue_id === !cues) throw opError(400, "Name cue_id with its fields, or cues, not both.");
    if (cues) {
      if (Object.values(fields).some((value) => value !== undefined))
        throw opError(400, "With cues, give each cue's fields in its own entry.");
      const { result, base: next } = await updateCues(
        project.root,
        project.id,
        cues.map(({ cue_id: id, ...own }) => ({ cue_id: id, fields: own })),
        given,
      );
      const resized = cues.filter(setsLength).map((cue) => cue.cue_id);
      return { cues: result, base: next, ...(await voiceWarnings(project.root, resized)) };
    }
    const { result, base: next } = await updateCue(project.root, project.id, cue_id!, fields, given);
    return { cue: result, base: next, ...(await voiceWarnings(project.root, setsLength(fields) ? [cue_id!] : [])) };
  },
});

export const setGradeOp = defineOp({
  name: "set_grade",
  description:
    "Grade the film, or picture items on top of the film's grade. `grade` is {look?, look_strength?, lut?, exposure?, contrast?, highlights?, shadows?, saturation?, temperature?, tint?, lift?, gamma?, gain?}: look a built-in look by id (get_cut lists them in timeline.looks) at look_strength 0 to 1 (default 1), applied first; lut a .cube in the project after it; exposure in stops (-4 to 4), contrast, highlights, shadows, saturation, temperature (+ warmer) and tint (+ magenta) from -1 to 1, lift/gamma/gain as [r, g, b] from -0.5 to 0.5. It replaces the whole grade; null removes it. Without item_ids it is the film's grade (every still and take); with them, those items' own grade (copy a grade by sending the same one to several items). Title cards are never graded. Valryn compiles it to one LUT the preview and the render both apply; check it on a preview render with contact_sheet.",
  kind: "write",
  input: {
    item_ids: z.array(z.string().min(1)).optional().describe("Picture items to grade; omit for the film."),
    grade: gradeSchema.nullable(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await setGrade(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const setCameraOp = defineOp({
  name: "set_camera",
  description: `Give the film, or picture items in its place, a camera finish: what a real camera, lens or filter adds that a grade cannot (grain, halation, bloom, diffusion, lens falloff, fringing, sharpening). \`camera\` is {preset, strength?}: preset a finish by id (get_cut lists them in timeline.cameras: ${CAMERAS.map((camera) => `${camera.id}, ${camera.about}`).join("; ")}) at strength 0 to 1 (default 1). Without item_ids it is the film's finish, on every still and take, and null removes it. With item_ids those items' own finish replaces the film's, preset null turns it off for them, and camera null returns them to the film's. Title cards never get one. The export draws it after the grade and any upscale, before layers and subtitles; the editor's player does not show it, so look at preview_cameras tiles or an export. Free and local.`,
  kind: "write",
  input: {
    item_ids: z.array(z.string().min(1)).optional().describe("Picture items whose own finish this is; omit for the film's."),
    camera: cameraSchema.nullable(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await setCamera(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const previewCamerasOp = defineOp({
  name: "preview_cameras",
  description:
    "One frame of a picture item (the first one when item_id is omitted), graded as the cut grades it, plain and through each camera finish, as JPEG paths under .valryn/previews/ (disposable): the middle of the frame at 1:1, so grain shows as it will in the film. The Inspector shows them as the camera tiles; look at them to choose a finish for set_camera.",
  kind: "read",
  input: { item_id: z.string().min(1).optional() },
  run: async ({ item_id }, { project }) => previewCameras(project.root, item_id),
});

export const matchClipsOp = defineOp({
  name: "match_clips",
  description:
    "Make each scene's clips look shot together: a frame of every picture item is measured (brightness, contrast, warmth, tint, saturation) and each item's own grade is set to the exposure, contrast, saturation, temperature and tint that bring it to its scene's median, so the most typical clip barely moves. Scenes are matched separately, so a night scene stays night. Items whose grade was set by hand or set_grade are skipped and listed; grades from an earlier match are redone. One edit, so one undo takes it back. Free and local. Match first, then choose the film's look with set_grade.",
  kind: "write",
  input: {
    scene_ids: z.array(z.string().min(1)).optional().describe("Only these scenes; omit for every scene."),
    base,
  },
  run: async ({ scene_ids, base: given }, { project }) => matchClips(project.root, project.id, scene_ids, given),
});

export const measureCutOp = defineOp({
  name: "measure_cut",
  description:
    "The cut's colour, measured: every picture item's middle frame as shot and as the cut renders it (brightness, contrast, saturation, warmth, tint, and black and white points, 0 to 1; warmth and tint read from the frame's most neutral pixels, + warmer and + greener), with its scene, the shot's locations, its own grade, its storyboard measured the same way and drift (as shot minus storyboard: how far the video model moved from the approved frame). `jumps` lists every cut between two neighbouring pictures with its score (a weighted distance where brightness and casts count most) and change per measure, largest first. Whole-frame measures move with what a shot shows as well as with its light, so read them as pointers, not verdicts: a large jump within one setup (same place, same time of day), a cast where the light is neutral, or a take far from its storyboard is worth a look at the frames; a large jump between two different setups may be only the subject. If most takes drift the same way from their storyboards, fix it once in the film's grade. Use it before grading, to find what to fix, and after, to check. Reads only; free and local.",
  kind: "read",
  input: {},
  run: async (_input, { project }) => measureCut(project.root),
});

export const previewLooksOp = defineOp({
  name: "preview_looks",
  description:
    "One small frame of a picture item (the first one when item_id is omitted) as it is and through each built-in look, as JPEG paths under .valryn/previews/ (disposable). The Inspector shows them as the look tiles; look at them to choose a look for set_grade.",
  kind: "read",
  input: { item_id: z.string().min(1).optional() },
  run: async ({ item_id }, { project }) => previewLooks(project.root, item_id),
});

const busTrim = z.number().min(-24).max(12).nullable().optional();
export const setMixOp = defineOp({
  name: "set_mix",
  description: `Set how the cut's sound is mixed. Every clip is measured (EBU R128) and levelled to its bus: dialogue (takes with a spoken line) ${BUS_TARGETS_LUFS.dialogue} LUFS, narration ${BUS_TARGETS_LUFS.narration}, effects (other takes' sound) ${BUS_TARGETS_LUFS.effects}, music ${BUS_TARGETS_LUFS.music} and ducked about ${estimatedDuckDb()} dB further under a line at the dialogue target (an estimate; the depth is fixed). \`lufs\` is the integrated loudness the finished mix is brought to, ${LUFS_RANGE.min} to ${LUFS_RANGE.max} (profiles: ${Object.values(
    DELIVERY_TARGETS,
  )
    .map((entry) => `${entry.label} ${entry.lufs}`)
    .join(
      ", ",
    )}; default ${DELIVERY_TARGETS[DEFAULT_DELIVERY].lufs}), always limited under ${TRUE_PEAK_CEILING_DBTP} dBTP. \`buses\` trims a whole bus in dB. null returns a field to its default. get_cut shows each clip's measured level and gain.`,
  kind: "write",
  input: {
    lufs: z.number().min(LUFS_RANGE.min).max(LUFS_RANGE.max).nullable().optional(),
    buses: z.object({ dialogue: busTrim, narration: busTrim, effects: busTrim, music: busTrim }).optional(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await setMix(project.root, project.id, input, given);
    return { mix: result, base: next };
  },
});

export const removeCueOp = defineOp({
  name: "remove_cue",
  description: "Take a cue out of cut.json. Its audio file stays where it is.",
  kind: "write",
  input: { cue_id: z.string().min(1), base },
  run: async ({ cue_id, base: given }, { project }) => ({
    ...(await removeCue(project.root, project.id, cue_id, given)),
    base: await cutBase(project.root),
  }),
});

export const skipScene = defineOp({
  name: "skip_scene",
  description:
    "Leave a whole scene out of the cut (skipped: true), or bring it back, in cut.json's skip_scenes. The scene, its shots and takes stay as they are.",
  kind: "write",
  input: { scene_id: z.string().min(1).describe("The `id` in its scene.json."), skipped: z.boolean(), base },
  run: async ({ scene_id, skipped, base: given }, { project }) => ({
    ...(await setSceneSkipped(project.root, project.id, scene_id, skipped, given)),
    base: await cutBase(project.root),
  }),
});

export const setSubtitlesOp = defineOp({
  name: "set_subtitles",
  description:
    "Lay an .srt from the project over the cut as its subtitles (cut.json subtitles), or take them off with path null; and set how they look and ship. style: {font?, size? (libass units, 16 by default), color? #RRGGBB, outline?, position? bottom|top, margin_v?, max_chars? (lines longer are reported, never rewrapped)}; get_cut also reports a burned line wider than the picture (subtitles.line_fits). burn (default true) draws them into the picture; soft adds them as a subtitle stream in the MP4. Either way the .srt is written beside the export. Omitted fields are kept; null returns one to its default. The file is named, never copied.",
  kind: "write",
  input: {
    path: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe("Project-relative .srt, or null to clear. Omit to keep the current file and change only style, burn or soft."),
    style: subtitleStyleSchema.nullable().optional(),
    burn: z.boolean().nullable().optional(),
    soft: z.boolean().nullable().optional(),
    language: version,
    base,
  },
  run: async ({ path: relative, base: given, ...options }, { project }) => ({
    ...(await setSubtitles(project.root, project.id, relative, given, options)),
    base: await cutBase(project.root),
  }),
});

export const listSubtitles = defineOp({
  name: "list_subtitle_files",
  description: "The project's .srt files, newest first, as candidates for the cut's subtitles. Dot-folders are skipped.",
  kind: "read",
  input: {},
  run: async (_input, { project }) => ({ files: await listSubtitleFiles(project.root) }),
});

export const exportSrt = defineOp({
  name: "export_srt",
  description:
    "Write subtitles into exports/ as .srt, named for the project. With cut: true, on cut.json's own timeline (exports/<project>-subtitles-cut.srt): each shot's dialogue cut with its trim, and each narration cue's spoken text (from its speech sidecar) over the time it plays, a line per sentence; narration without known text is listed. A subtitle longer than a line becomes cards of up to two lines, broken between words (Chinese by its words), at a sentence's or clause's end where one falls, never before a closing mark and never leaving a word or two alone; a line is at most max_chars wide in Chinese characters (a Latin letter or space counts half), by default what fits on a burned line at the film's frame and subtitle size (the result's max_chars). Otherwise shot.json dialogue on the timeline assemble builds (current takes in story order, optionally one scene). Dialogue in a transcribed take is timed from what was heard in it (measured_dialogue_lines, or measured_cues without cut); narration whose voice file was transcribed is timed from it too (measured_narration_lines); the rest is placed by rule. Name the file in cut.json subtitles to lay it over the cut (use_in_cut): until then get_cut, assemble and retime_subtitles keep using the file the cut names, which the result gives as cut_subtitles, with in_cut false and a note when it is not the new file.",
  kind: "write",
  input: {
    allow_partial: z.boolean().default(false),
    scene_id: z.string().optional(),
    cut: z
      .boolean()
      .default(false)
      .describe("Use cut.json: its dialogue and narration on its own clock. scene_id and allow_partial are then ignored."),
    max_chars: z
      .number()
      .int()
      .min(4)
      .max(80)
      .optional()
      .describe(
        "With cut: a line's width in Chinese characters (a Latin letter or space counts half), two lines to a subtitle. Omit for what fits on a burned line at the film frame and the cut's subtitle size.",
      ),
    language: version,
    use_in_cut: z
      .boolean()
      .default(false)
      .describe("With cut: also set the new file as cut.json subtitles, as the Assembly view's From cut does."),
  },
  run: async ({ allow_partial, scene_id, cut, max_chars, use_in_cut, language }, { project }) => {
    if ((max_chars || use_in_cut || language) && !cut) throw opError(400, "max_chars, use_in_cut and language need cut: true.");
    if (!cut) return exportProjectSrt(project.root, { allow_partial, scene_id });
    const made = await exportCutSrt(project.root, { max_chars, language });
    if (!use_in_cut) {
      // get_cut, assemble and retime_subtitles all use the file cut.json names; a new file is not it until it is set.
      const { cut: current } = await readCut(project.root);
      const inCut = subtitlesOf(versionSubtitles(current, cutLanguage(current, language)))?.path ?? null;
      return {
        ...made,
        cut_subtitles: inCut,
        in_cut: inCut === made.path,
        ...(inCut !== made.path
          ? {
              note: inCut
                ? `The cut still lays ${inCut} over the film, and get_cut, assemble and retime_subtitles use that file, not this one. To use this one, call export_srt again with use_in_cut: true (or set_subtitles).`
                : "The cut has no subtitles; this file is not laid over it. Pass use_in_cut: true to lay it.",
            }
          : {}),
      };
    }
    // Each heard shot item's take as these lines were timed on it, so a retake is reported by get_cut; a muted item's sound is in no line.
    const timed_on = Object.fromEntries(
      (await resolveCut(project.root)).items
        .filter((item) => item.kind === "shot" && item.path && !(item.edit as { mute?: boolean }).mute)
        .map((item) => [item.item_id!, item.path!]),
    );
    await setSubtitles(project.root, project.id, made.path, undefined, { timed_on, language });
    return { ...made, cut_subtitles: made.path };
  },
});

const dissolve_s = z.number().min(0).max(5).optional().describe("Cross-fade from the item before; 0 is a plain cut.");

export const assemble = defineOp({
  name: "assemble",
  description:
    "Cut a film into exports/ from files already in the project. With cut: true, render cut.json at `target`: `preview` (the default: fast 720p in the project's aspect, scales plainly and never upscales) or `1080p`, `1440p`, `2160p` (final delivery: clips at or above target are used as-is or scaled down; clips below target are upscaled with the chosen upscaler — default auto: Topaz Proteus when Topaz is installed, else RTX VSR — and saved beside their source as reusable upscale takes; never upscales a take that is already an upscale or already has a matching upscale). Non-16:9 clips fill the frame by scaling and centre-cropping by default (use update_item({fit: 'letterbox'}) per shot for black bars), and every clip is normalized to 24 fps yuv420p. Add plan: true for a dry run that lists every clip's source size, aspect, fps, action (pass_through, scale_down, scale_up, upscale, reuse_upscale), crop/letterbox pixels, fps conversions, estimated upscale time, and <720p low-quality warnings alongside the timeline and share presets, without rendering. Add zip: true for the Tracks zip (picture, WAV stems, subtitles). Without cut or edit: current takes in story order. Never generates anything. Every render runs as a free local job: the call returns job_id at once; wait_for_jobs gives the export as output_path and result (missing_shots, cue_issues, fps_conversions, upscaled_takes, reused_upscales). plan answers at once.",
  kind: "job",
  input: {
    allow_partial: z.boolean().default(false),
    scene_id: z.string().optional(),
    edit: z
      .array(
        z.union([
          z
            .object({
              shot: z.string().optional(),
              take: z.string().optional(),
              in_s: z.number().min(0).optional(),
              out_s: z.number().positive().optional(),
              dissolve_s,
              gain_db: z.number().min(-60).max(12).optional().describe("Raise or lower the take's own sound in this cut."),
              mute: z.boolean().optional().describe("Silence the take's own sound in this cut."),
            })
            .strict(),
          z
            .object({
              image: z.string().min(1).describe("Project-relative still, e.g. a real photograph."),
              duration_s: z.number().positive().max(60),
              dissolve_s,
            })
            .strict(),
          z
            .object({ title: z.string().min(1), subtitle: z.string().optional(), duration_s: z.number().positive().max(60), dissolve_s })
            .strict(),
        ]),
      )
      .min(1)
      .optional(),
    speech: z.boolean().default(false),
    music: z
      .object({
        path: z.string().min(1),
        gain_db: z.number().min(-40).max(12).optional(),
        start_s: z.number().min(0).optional(),
        duck: z.boolean().optional(),
      })
      .optional(),
    subtitles: z.boolean().default(false).describe("Burn in shot dialogue, timed as export_srt times it."),
    cut: z.boolean().default(false).describe("Use cut.json; the other options are then ignored."),
    target: z
      .enum(EXPORT_TARGETS)
      .default("preview")
      .describe(
        "With cut: export size — preview (default: fast 720p, plain scaling, never upscales), or 1080p, 1440p, 2160p (final delivery: upscales clips below target and saves reusable upscale takes, never re-upscaling upscales).",
      ),
    upscaler: upscalerInput,
    detail: detailInput,
    plan: z
      .boolean()
      .default(false)
      .describe(
        "With cut: dry run returning the timeline and per-clip export_plan (sizes, aspect, fps, actions, crop pixels, estimated upscale time, <720p warnings) without rendering.",
      ),
    delivery: z
      .object({
        preset: z
          .enum(Object.keys(SHARE_PRESETS) as [SharePreset, ...SharePreset[]])
          .optional()
          .describe(
            `A platform's upload limit: ${Object.entries(SHARE_PRESETS)
              .map(([name, mb]) => `${name} ${mb} MB`)
              .join(", ")}.`,
          ),
        target_mb: z
          .number()
          .positive()
          .max(4000)
          .optional()
          .describe("Or any file size to fit, in MB of 1,000,000 bytes, as upload limits count."),
        max_height: z
          .number()
          .int()
          .min(240)
          .max(2160)
          .optional()
          .describe("Scale down to at most this many lines tall, such as 720 or 1080."),
      })
      .strict()
      .refine((value) => !!value.preset !== (value.target_mb !== undefined), "Give delivery a preset or a target_mb, not both.")
      .optional()
      .describe(
        "With cut: also write a share copy that fits an upload limit, beside the export as <name>-<preset>.mp4 (or <name>-<target>MB.mp4); the result's delivery names it. Two-pass H.264 High/AAC MP4 (what WeChat and WhatsApp accept); the frame is chosen from the bitrate the size leaves (about 5 Mb/s or more keeps 1080p, then 720p, 540p, 480p), never larger than the film, and the file is measured and encoded again if over. Refused, with the longest film that fits, when even 480p cannot. plan: true lists every preset's frame and bitrate for this cut.",
      ),
    language: exportLanguage,
    versions: exportVersions,
    zip: z.boolean().default(false).describe("With cut: write the Export zip (picture, stems, subtitles) instead of the mixed film."),
  },
  run: async (
    { cut, target, upscaler: askedUpscaler, detail: askedDetail, plan, zip, delivery, language, versions, ...options },
    { project, db },
  ) => {
    if ((language || versions) && !cut) throw opError(400, "language and versions need cut: true.");
    if ((target !== "preview" || askedUpscaler !== undefined || askedDetail !== undefined) && !cut)
      throw opError(400, "target, upscaler and detail need cut: true.");
    if (versions && (plan || zip)) throw opError(400, "A plan and the Export zip are of one version: name its language.");
    if (versions === "tracks" && delivery)
      throw opError(400, "A share copy holds one sound track: export versions separate, or name one language.");
    if ((plan || zip) && !cut) throw opError(400, "plan and zip need cut: true.");
    if (delivery && (!cut || zip || plan)) throw opError(400, "delivery needs cut: true, without zip or plan.");
    if (plan && zip) throw opError(400, "Choose plan or zip, not both.");
    if (plan) {
      const made = await planCut(project.root, language, { target, upscaler: askedUpscaler, detail: askedDetail });
      return { ...made, sync: syncReport(await resolveCut(project.root, undefined, { language }), await scanProject(project.root)) };
    }
    // A cut that cannot render is refused here rather than queued.
    if (cut) {
      const given = await readCut(project.root);
      const timelines = [];
      for (const tag of exportLanguages(given.cut, { language, versions }))
        timelines.push(await resolveCut(project.root, given, { language: tag }));
      const [timeline] = timelines;
      if (!timeline.items.length) throw opError(400, "Nothing to assemble yet: no shot has a take.");
      // Subtitles cut.json names but cannot read would otherwise export silently without them.
      const bad = timelines.find((entry) => entry.subtitle_issue);
      if (bad)
        throw opError(
          400,
          `The cut's ${bad.language ? `${bad.language} ` : ""}subtitles cannot be burned in: ${bad.subtitle_issue} Fix or set them with set_subtitles, or take them off with set_subtitles({path: null}).`,
        );
      const scan = await scanProject(project.root);
      // A share copy too long for its size is refused now, not after the whole film has rendered.
      if (delivery) {
        try {
          planShare(delivery, timeline.total_s, filmFrame(scan, target));
        } catch (error) {
          throw opError(400, (error as Error).message);
        }
      }
      if (target !== "preview") {
        const exportPlan = await planExport(project.root, timeline, scan, { target, upscaler: askedUpscaler, detail: askedDetail });
        if (exportPlan.needs_upscaling) {
          const { upscaler, detail } = chooseUpscale(askedUpscaler, askedDetail);
          await requireUpscale(db, upscaler, detail);
          const frame = resolveExportDimensions(scan.project!.aspect_ratio, target);
          const frames = Math.round(timeline.total_s * FILM_FPS);
          const queued = enqueueUpscale({
            projectId: project.id,
            mode: "film",
            zip,
            language,
            versions,
            delivery,
            target,
            upscaler,
            detail,
            explicitUpscaler: askedUpscaler !== undefined && askedUpscaler !== "auto",
            explicitDetail: askedDetail !== undefined,
            outputFrames: frames,
            frame,
            db,
          });
          return {
            job_id: queued.jobId,
            status: queued.reused ? "already queued" : "queued",
            target,
            upscaler,
            detail,
            next: "Call wait_for_jobs with this job_id; when done, output_path is the export and result lists anything left out or upscaled.",
          };
        }
      }
    }
    const { jobId, reused } = enqueueAssemble({
      projectId: project.id,
      request: cut
        ? {
            mode: "cut",
            zip,
            ...(target !== "preview" ? { target } : {}),
            ...(delivery ? { delivery } : {}),
            ...(language ? { language } : {}),
            ...(versions ? { versions } : {}),
          }
        : { mode: "edit", options },
      db,
    });
    return {
      job_id: jobId,
      status: reused ? "already queued" : "queued",
      ...(cut ? { target } : {}),
      next: "Call wait_for_jobs with this job_id; when done, output_path is the export and result lists anything left out.",
    };
  },
});
