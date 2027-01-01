import { z } from "zod";
import { defineOp, opError } from "./define";
import { conditioningSchema } from "../project-fs/format";
import {
  assignCutAudioFiles,
  clearDeletedNotes,
  deleteAssetFolder,
  deleteMedia,
  deleteMediaBatch,
  deleteSceneFolder,
  deleteShotFolder,
  detachImage,
  labelVoice,
  MEDIA_NAME_MAX,
  pinTake,
  renameMedia,
  setConditioning,
  setFavorite,
  unassignMedia,
} from "./lib/selections";
import { REVIEW_CAPS, REVIEW_PASS, REVIEW_WEIGHTS } from "../../media/review";
import { listReviews, reviewMedia } from "./lib/reviews";

/*
  The user's choices (pinned takes, favorites, conditioning), the agent's
  reviews, filing audio into the cut, and moving media to the Trash. Each
  changes only what it names.
*/

/** A shot as generate calls name it. */
const shot_id = z.string().min(1).describe("The shot by id or folder path (scenes/01-roof/shots/01-rise, or 01-roof/01-rise).");

export const pinTakeOp = defineOp({
  name: "pin_take",
  description:
    "Explicitly pin a shot take, or clear its pin with null. Name the take as update_item does, by take or take_id: its media id, project path, path in the shot (takes/take-02.mp4) or file name (take-02). Preserves ownership and updates the app.",
  kind: "write",
  input: {
    shot_id,
    take: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe("The take: its media id, project path, path in the shot or file name; null clears the pin."),
    take_id: z.string().nullable().optional().describe("The same as take."),
  },
  run: async ({ shot_id, take, take_id }, { project, db }) => {
    if (take === undefined && take_id === undefined)
      throw opError(400, "Name the take with take (or take_id), or pass null to clear the pin.");
    if (take !== undefined && take_id !== undefined && take !== take_id) throw opError(400, "Pass take or take_id, not both.");
    return pinTake(project.root, shot_id, take !== undefined ? take : take_id!, db);
  },
});

export const setFavoriteOp = defineOp({
  name: "set_favorite",
  description:
    "Explicitly mark or clear a favorite: an asset's still or video becomes its favorite; any other still, video or audio file (a storyboard, a speech clip, an unassigned file) is marked in its sidecar, and a shot's favorite speech is its current one. A shot's take is chosen with pin_take.",
  kind: "write",
  input: { media_id: z.string(), favorite: z.boolean() },
  run: async ({ media_id, favorite }, { project, db }) => setFavorite(project.root, media_id, favorite, db),
});

export const setConditioningOp = defineOp({
  name: "set_conditioning",
  description:
    "Set what a shot renders from, as editing its shot.json conditioning would, after checking it: references names assets (their favorite still) and files (paths relative to the shot folder or the project, such as storyboards/opening-02.png); start and start_end name images. null clears it. Refused while the shot has queued or running takes or storyboards; speech, music and sound jobs do not hold it.",
  kind: "write",
  input: { shot_id, conditioning: conditioningSchema.nullable() },
  run: async ({ shot_id, conditioning }, { project, db }) => setConditioning(project.root, shot_id, conditioning, db),
});

export const labelVoiceOp = defineOp({
  name: "label_voice",
  description:
    "Rename a designed voice or change its sex and age labels for the picker. Its sample, transcript and description are untouched, so characters that name it keep working. Pass null to clear a label.",
  kind: "write",
  input: {
    voice: z.string().min(1).describe("The qwen_voice.reference_audio path from list_voices."),
    name: z.string().nullable().optional(),
    sex: z.enum(["male", "female"]).nullable().optional(),
    age: z.enum(["child", "teen", "20s-30s", "40s-50s", "60+"]).nullable().optional(),
  },
  run: async ({ voice, ...labels }, { project, db }) => labelVoice(project.root, voice, labels, db),
});

export const assignCutAudioOp = defineOp({
  name: "assign_cut_audio",
  description:
    "Add to cut, as the Audio view's menu does: move unassigned audio (score, narration, anything that runs across scenes) into the cut's own cut/audio/, or a sorting folder inside it such as score or narration; audio already in the cut may move between those folders. With remove: true, cut audio returns to unassigned/audio/. Files take the next <role>-NN name there, and every cut.json cue that plays a moved file is rewritten to its new path in the same step. Audio a scene, shot or character owns, and voices, are refused. Nothing is deleted or generated.",
  kind: "write",
  input: {
    media_ids: z.array(z.string()).min(1).max(100).describe("Audio media ids from list_media, or project-relative paths."),
    folder: z
      .string()
      .optional()
      .describe("A sorting folder inside cut/audio/, one plain name such as score or narration. Omit for cut/audio/ itself."),
    remove: z.boolean().default(false).describe("Return cut audio to unassigned/audio/ instead."),
  },
  run: async (input, { project, db }) => assignCutAudioFiles(project.root, input, db),
});

export const detachImageOp = defineOp({
  name: "detach_image",
  description: "Move a character, location or object still to unassigned/images. Nothing is deleted; shots that attached it let it go.",
  kind: "write",
  input: { image_id: z.string().describe("Image id, or its project-relative path.") },
  run: async ({ image_id }, { project, db }) => detachImage(project.root, image_id, db),
});

export const unassignMediaOp = defineOp({
  name: "unassign_media",
  description:
    "Move videos and audio out of their shot, asset or scene into unassigned/, all of them or none. Nothing is deleted, and cues and layer clips follow the file. Refused with 409 while an edit item plays one of the takes. A still moves with detach_image.",
  kind: "write",
  input: { media_ids: z.array(z.string().min(1)).min(1).max(100).describe("Media ids from list_media, or project-relative paths.") },
  run: async ({ media_ids }, { project, db }) => unassignMedia(project.root, media_ids, db),
});

export const renameMediaOp = defineOp({
  name: "rename_media",
  description:
    "Change the name a still, video or audio file is shown under. The file keeps its path, so nothing that uses it changes. A designed voice is renamed with label_voice.",
  kind: "write",
  input: {
    media_id: z.string().min(1).describe("Media id from list_media, or its project-relative path."),
    name: z.string().min(1).max(MEDIA_NAME_MAX),
  },
  run: async ({ media_id, name }, { project, db }) => renameMedia(project.root, media_id, name, db),
});

export const deleteMediaOp = defineOp({
  name: "delete_media",
  description:
    "Only when the user asks: move media files (a take, storyboard, still, video, speech, music, SFX, voice or export) and their sidecars to OS Trash. Name one with media_id, or the files the user confirmed with media_ids (up to 100); each is refused on its own while it is a pinned take, while the cut plays it (409 with blocked_by cut.json), while the conditioning of a shot names it, while its shot, scene or asset has queued or running jobs or such a job uses the file, while any file made from it remains (409 with blocked_by naming them; delete those first, or name them in the same call, which orders itself), or for a voice a character or narrator speaks in, and the result lists each. dry_run: true runs the same checks and moves nothing, answering what a real call would delete and refuse. Accepted review notes go with the last film that showed them (notes_deleted); the others stay unless with_notes. Folders have delete_shot, delete_scene and delete_asset.",
  kind: "write",
  input: {
    media_id: z.string().optional().describe("Media id from list_media, or its project-relative path."),
    media_ids: z.array(z.string()).min(1).max(100).optional().describe("Several media ids or paths, each deleted or refused on its own."),
    dry_run: z
      .boolean()
      .optional()
      .describe("true: check each file as a delete would and report would_delete or the refusal per file; nothing moves."),
    with_notes: z
      .boolean()
      .default(false)
      .describe(
        "true: also delete, for good, the review notes written on these exports that are not accepted yet. Only when the user asks.",
      ),
  },
  run: async ({ media_id, media_ids, dry_run, with_notes }, { project, db }) => {
    if (!media_id === !media_ids) throw opError(400, "Name media_id or media_ids, not both.");
    if (dry_run) return deleteMediaBatch(project.root, media_id ? [media_id] : media_ids!, db, { dryRun: true });
    if (media_id) {
      const result = await deleteMedia(project.root, media_id, db);
      return { ...result, ...(await clearDeletedNotes(project.root, [result], with_notes, db)) };
    }
    const batch = await deleteMediaBatch(project.root, media_ids!, db);
    return { ...batch, ...(await clearDeletedNotes(project.root, batch.results, with_notes, db)) };
  },
});

export const deleteShotOp = defineOp({
  name: "delete_shot",
  description:
    "Only when the user asks: move one shot folder (shot.json, storyboards, audio, takes, sidecars) to OS Trash. Refused while the shot has queued or running jobs, and while another shot or cut.json uses the shot or a file in it (409 with blocked_by).",
  kind: "write",
  input: { shot_id },
  run: async ({ shot_id }, { project, db }) => deleteShotFolder(project.root, shot_id, db),
});

export const deleteSceneOp = defineOp({
  name: "delete_scene",
  description:
    "Only when the user asks: move one scene folder with all its shots and media to OS Trash. Refused while any of its shots has queued or running jobs, and while a shot in another scene or cut.json uses the scene or a file in it (409 with blocked_by).",
  kind: "write",
  input: { scene_id: z.string() },
  run: async ({ scene_id }, { project, db }) => deleteSceneFolder(project.root, scene_id, db),
});

export const deleteAssetOp = defineOp({
  name: "delete_asset",
  description:
    "Only when the user asks: move one character, location or object folder with all its stills and videos to OS Trash. Refused while the asset has queued or running jobs, and while any scene, shot (cast or conditioning) or media file outside the folder depends on it (409 with blocked_by): nothing lets go of it by itself, so change those first.",
  kind: "write",
  input: { asset_id: z.string() },
  run: async ({ asset_id }, { project, db }) => deleteAssetFolder(project.root, asset_id, db),
});

const part = z.number().min(0).max(100);

export const reviewMediaOp = defineOp({
  name: "review_media",
  description: `Record your review of a still or video (an asset still or view, a storyboard, a take) in its sidecar, as the shot-design guide's Scoring teaches: each part 0 to 100 against the file's own prompt, references and script passage, the blocker if any, and a note saying what you saw and why. A video takes faithfulness, look and motion; a still faithfulness and look. Valryn weighs the parts (video ${REVIEW_WEIGHTS.video.faithfulness * 100}/${REVIEW_WEIGHTS.video.look * 100}/${REVIEW_WEIGHTS.video.motion * 100}, still ${REVIEW_WEIGHTS.image.faithfulness * 100}/${REVIEW_WEIGHTS.image.look * 100}), caps the score by the blocker (fixable ${REVIEW_CAPS.fixable}, unusable ${REVIEW_CAPS.unusable}) and answers score and passed (${REVIEW_PASS} or more); it judges nothing itself. A new review replaces the last. select: true also makes the file its owner's selection, as pin_take (a take) or set_favorite (a still, an asset's video) would, and is refused, with nothing written, when the score is under ${REVIEW_PASS}; select: false clears its pin or favorite if it holds one (an unpinned shot plays its newest take). Without select nothing is selected or unselected; nothing is ever regenerated or refused because of a score. The answer's selection says whether the file is selected now and whether that changed. The app shows the review in the file's inspector and its score on the file's card; list_reviews reports reviews back ranked, list_media shows each file's score, and get_cut and assemble's plan list every take in the cut that is unreviewed or under ${REVIEW_PASS} as takes_not_passed.`,
  kind: "write",
  input: {
    media_id: z.string().min(1).describe("Media id from list_media, or its project-relative path."),
    faithfulness: part.describe(
      "Does what the prompt asks without adding or dropping anything obvious; faces match their references; framing, style and speech as asked.",
    ),
    look: part.describe("Texture, lighting, skin, detail and style."),
    motion: part.optional().describe("Videos only: camera and body movement, physics, emotion and lip sync."),
    blocker: z
      .enum(["fixable", "unusable"])
      .nullable()
      .optional()
      .describe(
        "fixable: a trim, crop or small inpaint saves it. unusable: an identity swap, melted anatomy, changed or garbled speech, the wrong shot, broken frames.",
      ),
    note: z.string().min(1).max(4000).describe("What you saw and heard, and why it scored so."),
    select: z
      .boolean()
      .optional()
      .describe(
        `true: also pin this take or favorite this still (refused under ${REVIEW_PASS}). false: clear its pin or favorite. Omit to leave the selection alone.`,
      ),
  },
  run: async ({ media_id, ...review }, { project, db }) => reviewMedia(project.root, media_id, review, db),
});

export const listReviewsOp = defineOp({
  name: "list_reviews",
  description: `Report back the reviews review_media recorded: every still and take grouped by what owns it (an asset's stills or videos, a shot's takes or storyboards), each group ranked best score first with unreviewed files after. Each file has its score, passed (${REVIEW_PASS} or more; null before a review), parts, blocker, note and whether it is selected (a shot's current take, an asset's favorite, a favorite storyboard). Each group gives selected, selected_score, best (the highest-scoring file that passed, or null), unreviewed, and flag: selected_unreviewed or selected_under_pass when what is selected has no review or did not pass. owner narrows to an asset, scene or shot id; kind to image or video; passed: true lists only files that passed, false only those that did not or have no review (selected, best and flag still count every file). totals counts files, reviewed, passed and flagged_groups. Free; reads the sidecars only.`,
  kind: "read",
  input: {
    owner: z.string().optional().describe("An asset, scene or shot id (a shot also by its folder). Omit for the whole project."),
    kind: z.enum(["image", "video"]).optional(),
    passed: z.boolean().optional(),
  },
  run: async (options, { project, db }) => listReviews(project.root, db, options),
});

export const SELECTION_OPS = [
  listReviewsOp,
  reviewMediaOp,
  pinTakeOp,
  setFavoriteOp,
  setConditioningOp,
  labelVoiceOp,
  assignCutAudioOp,
  detachImageOp,
  unassignMediaOp,
  renameMediaOp,
  deleteMediaOp,
  deleteShotOp,
  deleteSceneOp,
  deleteAssetOp,
] as const;
