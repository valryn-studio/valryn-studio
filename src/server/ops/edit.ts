import { z } from "zod";
import { ITEM_FITS, LAYER_FITS, LAYER_TRACKS, SPEED_RANGE } from "../project-fs/format";
import { defineOp, opError } from "./define";
import { pinTake } from "./lib/selections";
import { base } from "./cut";
import { cutItemInputSchema, type CutItem } from "../project-fs/format";
import { scanProject, shotIdOf } from "../project-fs/scan";
import { stepCut } from "../project-fs/cut-edit";
import {
  addLayerClip,
  insertItems,
  splitClips,
  moveItems,
  removeLayerClip,
  rippleDelete,
  separateAudio,
  splitItem,
  trimItem,
  updateItem,
  updateLayerClip,
} from "../project-fs/cut-picture";

/*
  The editor's picture edits of cut.json, in film time. Each changes only
  cut.json; no take, still or audio file is touched. The first one written to
  a cut without an edit list writes the default cut (every current take in
  story order) out as that list. Each returns the new `base`.
*/

const at_s = z.number().min(0).describe("Film time in seconds from 0:00.");
const itemId = z.string().min(1).describe("The item id from get_cut (timeline.items[].item_id).");

export const split = defineOp({
  name: "split",
  description:
    "Split at a film time, snapped to the frame, so either part can be trimmed, moved or deleted on its own. Without cue_ids or clip_ids, the picture item playing there becomes two items showing the same source (refused inside a dissolve or on an existing cut). With them, those sound clips (cues) and layer clips each become two back to back, the second playing on from where the first stopped in its file; the first keeps its fade in, the second its fade out. A named clip not playing there is refused.",
  kind: "write",
  input: {
    at_s,
    cue_ids: z.array(z.string().min(1)).optional().describe("Sound clips to split instead of the picture."),
    clip_ids: z.array(z.string().min(1)).optional().describe("Layer clips to split instead of the picture."),
    base,
  },
  run: async ({ at_s: at, cue_ids, clip_ids, base: given }, { project }) => {
    const { result, base: next } =
      cue_ids?.length || clip_ids?.length
        ? await splitClips(project.root, project.id, { at_s: at, cue_ids, clip_ids }, given)
        : await splitItem(project.root, project.id, at, given);
    return { ...result, base: next };
  },
});

export const trim = defineOp({
  name: "trim",
  description:
    "Set where a shot item starts and ends in its take (in_s, out_s; out_s null plays to the take's end), or how long a still or title lasts (duration_s). Snapped to the frame. Everything after it on the film (items, cues, layer clips) moves with it.",
  kind: "write",
  input: {
    item_id: itemId,
    in_s: z.number().min(0).nullable().optional(),
    out_s: z.number().positive().nullable().optional(),
    duration_s: z.number().positive().max(60).optional(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await trimItem(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const rippleDeleteOp = defineOp({
  name: "ripple_delete",
  description:
    "Remove picture items by id, or the stretch of film from from_s to to_s (split at both ends), and close the gap. Cues and layer clips after it move up; those that started inside it move to where it began. cue_ids and clip_ids are taken out in the same step (one undo for a selection of several kinds) and leave no gap. Takes and files stay where they are.",
  kind: "write",
  input: {
    item_ids: z.array(itemId).min(1).optional(),
    from_s: at_s.optional(),
    to_s: at_s.optional(),
    cue_ids: z.array(z.string().min(1)).optional(),
    clip_ids: z.array(z.string().min(1)).optional(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await rippleDelete(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const insertItemsOp = defineOp({
  name: "insert_items",
  description:
    "Put picture items into the cut (a shot's current take, a take by id or path, trimmed with in_s/out_s; a still; a title card) before at_index, or at the film time at_s (splitting what plays there), else at the end. Everything after moves later by their length.",
  kind: "write",
  input: {
    items: z
      .array(cutItemInputSchema)
      .min(1)
      .describe("A take item names its shot by id or folder path (scenes/01-roof/shots/01-rise); cut.json keeps the shot's id."),
    at_index: z.number().int().min(0).optional(),
    at_s: at_s.optional(),
    base,
  },
  run: async ({ base: given, items, ...input }, { project }) => {
    const named = items.some((item) => "shot" in item && item.shot) ? await scanProject(project.root) : null;
    const resolved = items.map((item) => ("shot" in item && item.shot ? { ...item, shot: shotIdOf(named!, item.shot) } : item) as CutItem);
    const { result, base: next } = await insertItems(project.root, project.id, { ...input, items: resolved }, given);
    return { ...result, base: next };
  },
});

export const moveItemsOp = defineOp({
  name: "move_items",
  description:
    "Reorder the picture: the named items, in the order given, take position to_index in the new order (0 is the start). Cues and layer clips keep their film times.",
  kind: "write",
  input: { item_ids: z.array(itemId).min(1), to_index: z.number().int().min(0), base },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await moveItems(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const updateItemOp = defineOp({
  name: "update_item",
  description:
    'Change a picture item, or several the same way in one edit (item_ids; one undo takes them all back, and one that cannot take the change refuses it all): a shot item\'s own sound in the cut (gain_db on top of the level it is measured to, mute, voice: "clean" to play the take\'s clean voice from enhance_voice, "effects" its sound without the voice, "original" its own track), its dissolve from the item before (dissolve_s; 0 or null removes it, and the film after it, cues and layer clips included, moves by the change), or a title\'s words (title, subtitle). null clears a field. A mute is kept with the take it was set on; get_cut reports it once the item plays another take. speed and freeze_s retime a shot item; the film after it moves by the change. take swaps a shot item onto another take of its own shot in place (a media id, its project path, its path in the shot, or its file name such as take-02; null follows the shot\'s current take again): in_s, out_s, speed, freeze, sound, mute and grade stay, so with an out_s set nothing else on the film moves; without one the film after it moves by the new take\'s length, and swapped names how far (film_after_moved_s). Refused when the new take is shorter than out_s. Where an item starts and ends in its take is set with trim, not here.',
  kind: "write",
  input: {
    item_id: itemId.optional(),
    item_ids: z.array(z.string().min(1)).min(1).max(500).optional().describe("Several item ids from get_cut, in place of item_id."),
    gain_db: z.number().min(-60).max(12).nullable().optional(),
    mute: z.boolean().nullable().optional(),
    voice: z.enum(["original", "clean", "effects"]).nullable().optional(),
    backdrop: z
      .union([z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).strict(), z.object({ image: z.string().min(1) }).strict()])
      .nullable()
      .optional()
      .describe(
        "A colour or still shown in place of the take's picture while its sound plays (use_cutout sets it); null shows the take again.",
      ),
    fit: z
      .enum(ITEM_FITS)
      .nullable()
      .optional()
      .describe(
        "How a take or still of another aspect fills the frame: cover (default) scales to fill and centre-crops any overhang with no black bars; letterbox fits inside with black bars. null returns to cover.",
      ),
    dissolve_s: z.number().min(0).max(5).nullable().optional(),
    title: z.string().min(1).optional(),
    subtitle: z.string().nullable().optional(),
    speed: z
      .number()
      .min(SPEED_RANGE.min)
      .max(SPEED_RANGE.max)
      .nullable()
      .optional()
      .describe("A shot item's playback speed, picture and sound together (0.5 is half speed); null or 1 plays it as shot."),
    freeze_s: z
      .number()
      .min(0)
      .max(10)
      .nullable()
      .optional()
      .describe("Seconds a shot item holds its last frame after it plays, over silence; 0 or null removes the hold."),
    take: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        "Another take of the item's own shot to play in place: its media id, project path, path in the shot (takes/take-02.mp4) or file name (take-02); null follows the shot's current take.",
      ),
    base,
    pin: z
      .boolean()
      .default(false)
      .describe(
        "With take: also pin that take as its shot's current take (pin_take), so the shot plays it everywhere and qa_bundle no longer lists the item under not_current_take. Without it the shot's current take is unchanged.",
      ),
  },
  elsewhere: { in_s: "trim", out_s: "trim", duration_s: "trim" },
  run: async ({ base: given, item_id, item_ids, pin, ...input }, { project, db }) => {
    if (!item_id === !item_ids) throw opError(400, "Pass item_id, or item_ids for several items.");
    if (pin && !input.take) throw opError(400, "pin pins the take named with take; name one (pin_take pins a take without a swap).");
    const { result, base: next } = await updateItem(project.root, project.id, { ...input, item_ids: item_ids ?? [item_id!] }, given);
    const swapped = (result as { swapped?: Array<{ shot_id: string; take: string; current_take: boolean }> }).swapped;
    if (pin && swapped) {
      // The swap is written first; the pin is the shot's own choice, apart from the cut's undo.
      for (const swap of swapped.filter(
        (entry, index, all) => !entry.current_take && all.findIndex((other) => other.shot_id === entry.shot_id) === index,
      )) {
        await pinTake(project.root, swap.shot_id, swap.take, db);
      }
      for (const swap of swapped) swap.current_take = true;
    }
    return { ...result, base: next };
  },
});

export const separateAudioOp = defineOp({
  name: "separate_audio",
  description:
    "Separate shot items' sound from their picture, as CapCut's Separate audio does: each item is muted and its take's sound over the same stretch is laid on the film as a cue (kind dialogue for a shot with a spoken line, else effects) that then moves, trims (duration_s) and levels on its own with update_cue. With stems: true the sound is split instead, into the take's clean voice (a dialogue cue) and everything else (an effects cue); both come from enhance_voice, so run that on the take first. One undo step; undo puts the sound back on the picture.",
  kind: "write",
  input: { item_ids: z.array(itemId).min(1), stems: z.boolean().optional(), base },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await separateAudio(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

const placement = {
  in_s: z.number().min(0).describe("Where a video starts playing in its file."),
  duration_s: z.number().positive().describe("How long it plays; required for an image, else to the end of the video."),
  x: z.number().min(0).max(1).describe("Centre across the frame, 0 left to 1 right (default 0.5)."),
  y: z.number().min(0).max(1).describe("Centre down the frame, 0 top to 1 bottom (default 0.5)."),
  scale: z.number().positive().max(4).describe("Size relative to the frame after fit (default 1)."),
  fit: z
    .enum(LAYER_FITS)
    .describe(
      "contain (default) fits it inside the frame; cover fills the frame and crops what is over, so a full-frame overlay of another shape (1920x1080 on a 1344x768 film) leaves no strips.",
    ),
  opacity: z.number().min(0).max(1),
  fade_in_s: z.number().min(0).max(10),
  fade_out_s: z.number().min(0).max(10),
  note: z.string(),
};

export const addLayerClipOp = defineOp({
  name: "add_layer_clip",
  description:
    "Lay a project video or image over the picture from a film time, on one of two tracks: overlay (pictures over the film: a cutout, picture-in-picture, a still) or graphics, drawn on top (a motion graphic, a title, a logo). Omitted, a motion render from cut/overlays/ goes on graphics and anything else on overlay. One track shows one clip at a time: a clip that would overlap another on its track is refused. A transparent WebM, MOV or PNG keeps its transparency. It is fitted inside the frame (fit contain), or fills it with its edges cropped (fit cover, for a full-frame overlay), then placed by x, y and scale. Picture only: its sound is not mixed.",
  kind: "write",
  input: {
    track: z.enum(LAYER_TRACKS).optional(),
    path: z.string().min(1).describe("Project-relative video or image."),
    start_s: at_s,
    in_s: placement.in_s.optional(),
    duration_s: placement.duration_s.optional(),
    x: placement.x.optional(),
    y: placement.y.optional(),
    scale: placement.scale.optional(),
    fit: placement.fit.optional(),
    opacity: placement.opacity.optional(),
    fade_in_s: placement.fade_in_s.optional(),
    fade_out_s: placement.fade_out_s.optional(),
    note: placement.note.optional(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await addLayerClip(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const updateLayerClipOp = defineOp({
  name: "update_layer_clip",
  description:
    "Change a layer clip's file, start, in_s, duration, place (x, y), scale, fit, opacity or fades, or move it to the other track. null clears an optional field. Refused if it would overlap another clip on its track.",
  kind: "write",
  input: {
    clip_id: z.string().min(1),
    track: z.enum(LAYER_TRACKS).optional(),
    path: z.string().min(1).optional(),
    start_s: at_s.optional(),
    in_s: placement.in_s.nullable().optional(),
    duration_s: placement.duration_s.nullable().optional(),
    x: placement.x.nullable().optional(),
    y: placement.y.nullable().optional(),
    scale: placement.scale.nullable().optional(),
    fit: placement.fit.nullable().optional(),
    opacity: placement.opacity.nullable().optional(),
    fade_in_s: placement.fade_in_s.nullable().optional(),
    fade_out_s: placement.fade_out_s.nullable().optional(),
    note: placement.note.nullable().optional(),
    base,
  },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await updateLayerClip(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const removeLayerClipOp = defineOp({
  name: "remove_layer_clip",
  description: "Take a clip off its track. Its file stays where it is.",
  kind: "write",
  input: { clip_id: z.string().min(1), base },
  run: async ({ base: given, ...input }, { project }) => {
    const { result, base: next } = await removeLayerClip(project.root, project.id, input, given);
    return { ...result, base: next };
  },
});

export const undo = defineOp({
  name: "undo",
  description:
    "Put cut.json back as it was before the last edit made through these tools (snapshots in .valryn/history/cut, the last 200). Refused when there is nothing to undo.",
  kind: "write",
  input: { base },
  run: async ({ base: given }, { project }) => stepCut(project.root, project.id, "undo", given),
});

export const redo = defineOp({
  name: "redo",
  description: "Make again the edit the last undo took back. A new edit clears what redo can make.",
  kind: "write",
  input: { base },
  run: async ({ base: given }, { project }) => stepCut(project.root, project.id, "redo", given),
});
