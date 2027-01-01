import { stat } from "node:fs/promises";
import { z } from "zod";
import { defineOp, opError } from "./define";
import { revealInFolder } from "../media/reveal";
import { resolveProjectPath } from "../project-fs/paths";
import {
  acceptReviewNotes,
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
      "Every film in exports/, newest first: its path and media_id, when it was made, length, frame and size, scenes (id, number and name of the scene a render of one scene holds, null for a whole film), its languages, share_copy_of for a copy made to fit an upload limit, its subtitles (burned into the picture, and the .srt files beside it), whether the cut changed after it (cut_changed), whether it is the newest render of its film (newest), how many review notes it shows, are open, and are fixed but not accepted, and how many written on it are not accepted yet (unfinished_notes).",
    kind: "read",
    input: {},
    run: async (_input, { project, scan }) => listDrafts(project.root, scan),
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
    run: async (input, { project, scan }) => exportMoment(project.root, input, scan),
  }),
  defineOp({
    name: "list_review_notes",
    description:
      "Notes left on exported films, each pinned to a time: text, export and at_s, state (open; fixed: done, waiting for the user to check; accepted: the user agreed), reply, follow_ups (what the user sent back, oldest first, each with the reply it answered; the last one is what they want now), and cut, where that moment plays in the cut as it is now (item_id, label, shot_id, at_s, same_take), or null when the cut no longer has it. The user's notes are what they want changed.",
    kind: "read",
    input: {
      export: exportPath
        .optional()
        .describe(
          "Only notes this film shows: its own and, on the newest render of a film, those not yet accepted from older ones (carried); an accepted one stays on the films that showed it then. Each with at, where it plays in this film (null when its shot is gone).",
        ),
      open: z.boolean().default(false).describe("Only notes not yet done."),
    },
    run: async (input, { project, scan }) => listReviewNotes(project.root, input, scan),
  }),
  defineOp({
    name: "add_review_note",
    description:
      "Pin a note to a time in an exported film. It keeps the cut item playing there, so it still points at that shot after the cut changes. Refused when the film already has the same words at that moment, not yet accepted.",
    kind: "write",
    input: { export: exportPath, at_s, text: z.string().trim().min(1).max(4000) },
    run: async (input, { project }) => addReviewNote(project.root, project.id, input),
  }),
  defineOp({
    name: "update_review_note",
    description:
      "Change a review note: mark it done (or open again) once what it asks is in the cut, with a reply saying what was changed, or why not. reply: null takes the reply off. accepted and follow_up are the user's answer to a fix: the agent sends them only when the user says so. Only its author changes the words of a note (text) or of a follow-up already sent (follow_ups). note_ids takes accepted alone, for several fixed notes at once: all are changed, or none.",
    kind: "write",
    input: {
      note_id: z.string().min(1).optional(),
      note_ids: z.array(z.string().min(1)).min(1).max(1000).optional().describe("Several fixed notes, with accepted and nothing else."),
      done: z.boolean().optional(),
      accepted: z.boolean().optional().describe("The user checked the fix and agrees. Sets done too."),
      follow_up: z
        .string()
        .trim()
        .min(1)
        .max(4000)
        .optional()
        .describe("What still needs work: opens the note again and keeps the reply it answers in follow_ups."),
      reply: z.string().trim().min(1).max(4000).nullable().optional(),
      text: z.string().trim().min(1).max(4000).optional(),
      follow_ups: z
        .array(z.object({ at: z.string().min(1), text: z.string().trim().min(1).max(4000) }))
        .min(1)
        .optional()
        .describe("New words for follow-ups already sent, each named by its at. The note's state stays as it is."),
    },
    run: async ({ note_id, note_ids, ...change }, { project }) => {
      if (!note_id === !note_ids) throw opError(400, "Name note_id or note_ids, not both.");
      if (note_id) return updateReviewNote(project.root, project.id, { note_id, ...change });
      const { accepted, ...rest } = change;
      if (accepted === undefined || Object.values(rest).some((value) => value !== undefined))
        throw opError(400, "note_ids takes accepted and nothing else.");
      return acceptReviewNotes(project.root, project.id, note_ids!, accepted);
    },
  }),
  defineOp({
    name: "remove_review_note",
    description: "Remove a review note for good, when the user asks. The agent answers the user's notes with update_review_note instead.",
    kind: "write",
    input: { note_id: z.string().min(1) },
    run: async ({ note_id }, { project }) => removeReviewNote(project.root, project.id, note_id),
  }),
  defineOp({
    name: "show_in_folder",
    description: "Open the system file manager (Explorer on Windows, Finder on macOS) with a file inside this project selected.",
    kind: "read",
    input: { path: z.string().min(1).describe("Project-relative path of the file to reveal, such as exports/Film-20261231-120000.mp4.") },
    run: async ({ path: relative }, { project }) => {
      let absolute: string;
      try {
        absolute = await resolveProjectPath(project.root, relative);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw opError(404, `${relative} is not a file in this project.`);
        throw opError(400, `${relative} is outside this project.`);
      }
      const info = await stat(absolute).catch(() => null);
      if (!info?.isFile()) throw opError(404, `${relative} is not a file in this project.`);
      revealInFolder(absolute);
      return { shown: true, path: relative };
    },
  }),
] as const;
