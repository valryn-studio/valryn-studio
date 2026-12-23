import { z } from "zod";
import { defineOp } from "./define";
import {
  DESCRIBE_COLLECTIONS,
  DESCRIBE_LIMITS,
  describeRegisteredProject,
  listMedia,
  renameFilmProject,
  unregisterFilmProject,
  validateRegisteredProject,
} from "./lib/projects";
import { importAsset } from "./lib/import";
import { touchProjectRoot } from "../project-fs/registry";
import { getBudget, setBudget } from "../queue/budget";

/* Reading a project, and renaming or forgetting it. */

export const describeProject = defineOp({
  name: "describe_project",
  description: `Project overview. Each collection (${DESCRIBE_COLLECTIONS.join(", ")}) is paged separately: ${DESCRIBE_LIMITS.summary} items by default, ${DESCRIBE_LIMITS.full} with detail 'full'. Pass offsets.<collection> = pagination.<collection>.next_offset for the next page. Select sections, shot_fields and asset_fields to omit prose.`,
  kind: "read",
  input: {
    scene: z.string().optional().describe("Scene id (the `id` in its scene.json)."),
    asset: z.string().optional().describe("Asset id (the `id` in its JSON file)."),
    detail: z.enum(["summary", "full"]).default("summary"),
    sections: z.array(z.enum(["project", "scenes", "shots", "assets", "media_counts", "issues"])).optional(),
    shot_fields: z.array(z.string()).optional(),
    asset_fields: z.array(z.string()).optional(),
    offsets: z
      .object({
        scenes: z.number().int().min(0),
        shots: z.number().int().min(0),
        assets: z.number().int().min(0),
        issues: z.number().int().min(0),
      })
      .partial()
      .optional(),
    limit: z.number().int().min(1).max(DESCRIBE_LIMITS.max).optional(),
  },
  run: async (options, { project, db }) => describeRegisteredProject(project.root, db, options),
});

export const validateProject = defineOp({
  name: "validate_project",
  description:
    "Check every JSON file against the folder format and report problems with file paths and JSON pointers. shared_ids lists the assets, scenes, shots and media whose id another registered project also has (a copied folder, or an asset brought in with import_asset); it is information, not a problem: each op reads only its own project.",
  kind: "read",
  input: {},
  run: async (_input, { project, db }) => validateRegisteredProject(project, db),
});

export const listMediaOp = defineOp({
  name: "list_media",
  description:
    "Media files with the ids other ops take: kind, path, role, owner, whether selected (favorite, current take or speech, or a voice a character speaks in), voice_of (the characters speaking in a designed voice), created_at, cost, and review (the score and blocker review_media recorded, and whether it passed). Filter by owner (asset, scene or shot id, where a character id also lists its voice, or unassigned, cut, voices, exports; cut is the film-wide audio in cut/audio/; a scene id includes the media of its shots) and kind. unused: true lists only files nothing uses: not selected, not in any conditioning, not in cut.json (takes, cues, subtitles), not a voice anyone speaks in, not a reference a file in use was made from (an edited storyboard keeps the board it edited); of exports/, only renders a newer render of the same film replaces (the whole film, one scene, or one language version keeps its newest), each with travels_with: its delivery copies and the .srt beside it, which delete_media trashes with it.",
  kind: "read",
  input: {
    owner: z.string().optional(),
    kind: z.enum(["image", "video", "audio"]).optional(),
    unused: z.boolean().optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(50),
  },
  run: async (options, { project, db }) => listMedia(project.root, db, options),
});

export const renameProject = defineOp({
  name: "rename_project",
  description:
    "Rename a project and its folder within the same parent folder; it stays registered. Refused while jobs are queued or running.",
  kind: "write",
  input: { name: z.string().min(1) },
  run: async ({ name }, { project, db }) => renameFilmProject(project.root, name, db),
});

export const unregisterProject = defineOp({
  name: "unregister_project",
  description:
    "Only when the user asks: Valryn forgets the project, its jobs, activity and budget. The folder and every file in it stay; open_project registers it again. Refused while jobs are queued or running, or a canceled job is still being stopped at its provider.",
  kind: "write",
  folderOptional: true,
  input: {},
  run: async (_input, { project, db }) => unregisterFilmProject(project, db),
});

export const setBudgetOp = defineOp({
  name: "set_budget",
  description:
    "Only when the user asks: set this project's spending cap, shown and changed in Settings. Every call that queues work for the project is refused when its known estimate would take the project's spend since the budget started, plus its queued work, past the cap. Changing the cap keeps that spend; restart: true counts from now; max_usd: null removes the budget. Other projects are not affected.",
  kind: "write",
  input: { max_usd: z.number().nonnegative().nullable(), restart: z.boolean().default(false) },
  run: async ({ max_usd, restart }, { project, db }) => setBudget(db, project.id, max_usd, { restart }),
});

export const getBudgetOp = defineOp({
  name: "get_budget",
  description:
    "Read this project's cap (null when it has none), its known spend since the budget started (started_at), and the estimates of its queued work, from SQLite.",
  kind: "read",
  input: {},
  run: async (_input, { project, db }) => getBudget(db, project.id),
});

export const markProjectOpened = defineOp({
  name: "mark_project_opened",
  description:
    "Record that the project was opened now; the Projects page lists recently opened projects first. The app calls it when its workspace opens. Nothing in the folder changes.",
  kind: "write",
  input: {},
  run: async (_input, { project, db }) => ({ last_opened_at: touchProjectRoot(project.id, db) }),
});

export const importAssetOp = defineOp({
  name: "import_asset",
  description:
    "Copy a character, location or object from another registered project into this one, for a series: its folder with every still, turnaround and sidecar, so each file keeps the record of how it was made, and a character's designed voice with it (into voices/, with qwen_voice pointing at the copy). Or copy one designed voice alone by its voices/ path. The asset keeps its id and records imported_from. The other project is only read; nothing here is replaced: an asset with that id or name, or its folder, already here refuses the copy. Nothing is generated.",
  kind: "write",
  input: {
    from_project: z.string().min(1).describe("The other project: its id or registered folder path (list_projects)."),
    asset: z
      .string()
      .min(1)
      .describe("The asset's id or exact name in that project, or a designed voice's path there (voices/voice-01.mp3)."),
  },
  run: async (input, { project, db }) => importAsset(project, input, db),
});

export const PROJECT_OPS = [
  describeProject,
  validateProject,
  listMediaOp,
  importAssetOp,
  renameProject,
  unregisterProject,
  markProjectOpened,
  setBudgetOp,
  getBudgetOp,
] as const;
