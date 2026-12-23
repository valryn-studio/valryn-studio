import { z } from "zod";
import { defineOp } from "./define";
import {
  addReviewNote,
  draftSubtitles,
  exportMoment,
  listDrafts,
  listReviewNotes,
  removeReviewNote,
  updateReviewNote,
} from "../project-fs/drafts";

const exportPath = z.string().regex(/^exports\/[^/]+\.(mp4|mov|webm)$/i, "A film in exports/, as list_exports names it.");
const at_s = z.number().min(0).describe("Seconds into that film.");

export const DRAFT_OPS = [
  defineOp({
    name: "list_exports",
    description:
      "Every film in exports/, newest first: its path and media_id, when it was made, length, frame and size, the scene or languages it is of, share_copy_of for a copy made to fit an upload limit, its subtitles (burned into the picture, and the .srt files beside it), whether the cut changed after it (cut_changed), and how many review notes it has.",
    kind: "read",
    input: {},
    run: async (_input, { project }) => listDrafts(project.root),
  }),
  defineOp({
    name: "get_export_subtitles",
    description: "The lines of an .srt beside a film in exports/ (list_exports subtitles.files), on that film's clock.",
    kind: "read",
    input: { path: z.string().min(1) },
    run: async ({ path }, { project }) => draftSubtitles(project.root, path),
  }),
  defineOp({
    name: "export_moment",
    description:
      "What of the cut plays at a time in an exported film: item (the cut item and the second of its file, as the film was rendered) and cut, where that plays in the cut as it is now (item_id, label, shot_id, at_s, and same_take: whether the item still shows that file), or null when the cut no longer has it. approximate means the film records no placements, so its time was read on the cut as it is now.",
    kind: "read",
    input: { export: exportPath, at_s },
    run: async (input, { project }) => exportMoment(project.root, input),
  }),
  defineOp({
    name: "list_review_notes",
    description:
      "Notes left on exported films, each pinned to a time: text, export and at_s, done, reply, and cut, where that moment plays in the cut as it is now (item_id, label, shot_id, at_s, same_take), or null when the cut no longer has it. The user's notes are what they want changed.",
    kind: "read",
    input: {
      export: exportPath.optional().describe("Only notes on this film."),
      open: z.boolean().default(false).describe("Only notes not yet done."),
    },
    run: async (input, { project }) => listReviewNotes(project.root, input),
  }),
  defineOp({
    name: "add_review_note",
    description:
      "Pin a note to a time in an exported film. It keeps the cut item playing there, so it still points at that shot after the cut changes.",
    kind: "write",
    input: { export: exportPath, at_s, text: z.string().trim().min(1).max(4000) },
    run: async (input, { project }) => addReviewNote(project.root, project.id, input),
  }),
  defineOp({
    name: "update_review_note",
    description:
      "Change a review note: mark it done (or open again) once what it asks is in the cut, with a reply saying what was changed, or why not. reply: null takes the reply off. Only its author changes a note's text.",
    kind: "write",
    input: {
      note_id: z.string().min(1),
      done: z.boolean().optional(),
      reply: z.string().trim().min(1).max(4000).nullable().optional(),
      text: z.string().trim().min(1).max(4000).optional(),
    },
    run: async (input, { project }) => updateReviewNote(project.root, project.id, input),
  }),
  defineOp({
    name: "remove_review_note",
    description: "Remove a review note for good, when the user asks. The agent answers the user's notes with update_review_note instead.",
    kind: "write",
    input: { note_id: z.string().min(1) },
    run: async ({ note_id }, { project }) => removeReviewNote(project.root, project.id, note_id),
  }),
] as const;
