import { z } from "zod";
import { defineOp, opError } from "./define";
import { base, version } from "./cut";
import { heardIn, resolveCut } from "../project-fs/cut";
import { cutBase } from "../project-fs/cut-edit";
import { snapCuts, type CutSnap } from "../project-fs/cut-picture";
import { allMedia } from "../project-fs/model";
import { scanProject } from "../project-fs/scan";
import { beatSheet } from "../project-fs/sync";

/*
  Picture cut to the voice. get_beat_sheet reads each narration and dialogue
  cue's heard speech on the film's clock beside the picture items; snap_cuts
  moves picture cuts onto those beats in one edit, with the target read from
  the transcript rather than worked out by hand.
*/

export const getBeatSheet = defineOp({
  name: "get_beat_sheet",
  description:
    "The cut's beat sheet, to cut picture to the voice: each narration and dialogue cue (beats) with its start and end, the words it was spoken from (text), and the segments its transcript heard, each with its index, film start_s and end_s and text (words: true adds each segment's words with their own times, where the transcript has them); each picture item with its film start_s and end_s, cut_s (the hard cut after it, or null) and the segments heard over it; and sync, the A/V lint get_cut also reports (cuts: picture cuts inside a clause, each with the snap_cuts entry that fixes it; subtitles: lines that run over a cut, end on a function word or break mid-clause near a pause; untranscribed and without_word_times: cues to transcribe first). Read-only.",
  kind: "read",
  input: {
    words: z.boolean().default(false).describe("Add each segment's words with their film times."),
    language: version,
  },
  run: async ({ words, language }, { project }) => {
    const timeline = await resolveCut(project.root, undefined, { language });
    return { ...beatSheet(timeline, await scanProject(project.root), { words }), base: await cutBase(project.root) };
  },
});

const point = z
  .object({
    item_id: z.string().min(1).describe("The picture item whose end makes the cut (get_cut, or a sync flag's fix)."),
    cue_id: z.string().min(1).optional().describe("The narration or dialogue cue whose speech the cut goes to."),
    segment: z.number().int().min(0).optional().describe("The heard segment's index in get_beat_sheet."),
    word: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("A word's index in that segment (get_beat_sheet({words: true})), for a cut on a word rather than a segment's edge."),
    edge: z
      .enum(["start", "end"])
      .default("start")
      .describe("Where in the segment or word: where it starts (a cut on the new clause) or ends."),
    at_s: z.number().min(0).optional().describe("A film time instead of a cue, segment and edge."),
    offset_s: z.number().min(-2).max(2).optional().describe("Added to the target: -0.15 cuts a little before the word (a J-cut lead)."),
    fit: z.enum(["trim", "speed"]).optional().describe("This cut's own fit, in place of the call's."),
  })
  .strict();

export const snapCutsOp = defineOp({
  name: "snap_cuts",
  description:
    "Move picture cuts onto the voice in one edit: for each entry, the item's end moves so the cut after it lands on a heard segment's start or end (or a word's, with word), on a narration or dialogue cue as get_beat_sheet lists it, plus offset_s (-0.15 cuts just before the word), or on a film time (at_s). A sync flag's fix from get_cut or get_beat_sheet is such an entry: pass sync.cuts' fixes as cuts to clear them in one call. Targets are read before anything moves and the cues they name never move, so every cut lands on its own word wherever the cuts before it went. fit: \"trim\" (default; a cut's own fit overrides it for that item) moves a shot item's out_s (a still or title's duration_s), refused past its take's end; \"speed\" keeps in_s and out_s and plays the item faster or slower to fill the new length (0.25x to 4x). The film after each item moves with it, and with ripple (default) so do the cues after it, as trim moves them; ripple: false leaves the cues where they are, for narration laid once over a run of pictures. Subtitle lines follow. Returns each item's cut before and after, and held_cue_ids. One undo step.",
  kind: "write",
  input: {
    cuts: z.array(point).min(1).max(100),
    fit: z.enum(["trim", "speed"]).default("trim"),
    ripple: z.boolean().default(true).describe("Move the cues after each cut with the picture (except the cues targeted)."),
    base,
  },
  run: async ({ cuts, fit, ripple, base: given }, { project }) => {
    const timeline = await resolveCut(project.root, undefined, { all: true });
    const media = new Map(allMedia(await scanProject(project.root)).map((entry) => [entry.path, entry]));
    const snaps: CutSnap[] = cuts.map((entry) => {
      if (entry.at_s !== undefined) {
        if (entry.cue_id !== undefined) throw opError(400, `Give item ${entry.item_id} a cue_id and segment or an at_s, not both.`);
        return { item_id: entry.item_id, at_s: entry.at_s, offset_s: entry.offset_s, fit: entry.fit };
      }
      if (entry.cue_id === undefined || entry.segment === undefined)
        throw opError(400, `Give item ${entry.item_id} a cue_id and segment, or an at_s.`);
      const cue = timeline.cues.find((placed) => placed.id === entry.cue_id);
      if (!cue) throw opError(404, `Cue ${entry.cue_id} is not on the film.`);
      const heard = heardIn(media.get(cue.path));
      if (!heard.length) throw opError(400, `${cue.path} has no transcript with speech: transcribe it first.`);
      const segment = heard[entry.segment];
      if (!segment) throw opError(400, `${cue.path} has ${heard.length} heard segments; there is no segment ${entry.segment}.`);
      let file_s = entry.edge === "end" ? segment.end_s : segment.start_s;
      if (entry.word !== undefined) {
        const word = segment.words?.[entry.word];
        if (!word)
          throw opError(
            400,
            segment.words?.length
              ? `Segment ${entry.segment} has ${segment.words.length} words; there is no word ${entry.word}.`
              : `${cue.path}'s transcript has no word times: transcribe({media, word_times: true}) first, or snap to the segment.`,
          );
        file_s = entry.edge === "end" ? word.end_s : word.start_s;
      }
      return { item_id: entry.item_id, cue_id: entry.cue_id, file_s, offset_s: entry.offset_s, fit: entry.fit };
    });
    const { result, base: next } = await snapCuts(project.root, project.id, { snaps, fit, ripple }, given);
    return { ...result, base: next };
  },
});

export const BEAT_OPS = [getBeatSheet, snapCutsOp] as const;
