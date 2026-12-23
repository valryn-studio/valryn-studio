import Database from "better-sqlite3";
import { getDb } from "../connection";
import {
  coerceAspectRatio,
  coerceImageQuality,
  coerceVideoQuality,
  type AspectRatio,
  type ImageQuality,
  type VideoQuality,
} from "../../../media/dims";
import { projectModel } from "../../project-fs/model";
import { editProject } from "../../project-fs/edit";
import { qwenVoiceSchema, type QwenVoice } from "../../project-fs/format";
import { resolveVoice } from "../../voices/resolve";
import {
  IMAGE_ENGINES,
  MUSIC_ENGINES,
  VIDEO_ENGINES,
  type ImageEngine,
  type MusicEngine,
  type VideoEngine,
} from "../../../providers/fixtures";

/*
  A project is its folder: settings in valryn.json, the script in script.md.
  These read and write those files; nothing about a project is kept anywhere
  else except the registration that says where its folder is.
*/

export interface Project {
  id: string;
  name: string;
  aspect_ratio: AspectRatio;
  /** Named tier; the pixel frame comes from resolveVideoDimensions. */
  video_quality: VideoQuality;
  image_quality: ImageQuality;
  /** Derived from the frame settings — display and export only. */
  resolution: string;
  style_preset: string;
  audio_dialogue: "native" | "post";
  audio_music: "native" | "post";
  audio_sfx: "native" | "post";
  /** The voice for lines no character speaks, such as narration. */
  narrator: QwenVoice | null;
  /** The built-in music, stills and video models a call uses when it names none (valryn.json). */
  music_engine: MusicEngine;
  image_engine: ImageEngine;
  video_engine: VideoEngine;
  script_text?: string | null;
  created_at: string;
  updated_at: string;
}

export function getProject(id: string, db?: Database.Database): Project | null {
  const model = projectModel(id, db || getDb());
  return model ? { ...model.project } : null;
}

/**
 * Frame settings live on the project because a film has one frame shape and
 * one delivery quality; they are written to valryn.json, the script to
 * script.md.
 */
export function updateProject(
  id: string,
  input: {
    name?: string;
    aspect_ratio?: string;
    video_quality?: string;
    image_quality?: string;
    style_preset?: string;
    audio_dialogue?: "native" | "post";
    audio_music?: "native" | "post";
    audio_sfx?: "native" | "post";
    narrator?: unknown;
    music_engine?: string;
    image_engine?: string;
    video_engine?: string;
    script_text?: string | null;
  },
  db?: Database.Database,
): Project | null {
  const targetDb = db || getDb();
  const current = getProject(id, targetDb);
  if (!current) return null;
  const editor = editProject(id, targetDb);

  const fields: Record<string, unknown> = {};
  if (input.name !== undefined) fields.name = input.name;
  if (input.aspect_ratio !== undefined) fields.aspect_ratio = coerceAspectRatio(input.aspect_ratio);
  if (input.video_quality !== undefined) fields.video_quality = coerceVideoQuality(input.video_quality);
  if (input.image_quality !== undefined) fields.image_quality = coerceImageQuality(input.image_quality);
  if (input.style_preset !== undefined) fields.style_preset = input.style_preset;
  for (const key of ["audio_dialogue", "audio_music", "audio_sfx"] as const) {
    if (input[key] === "native" || input[key] === "post") fields[key] = input[key];
  }
  /*
    The default engine is written as no key at all, so a project that never
    chose one keeps FAL's own music and models; a chosen one is written, and
    FAL refuses it rather than dropping it (ops/generation/engines.ts).
  */
  for (const [key, engines] of [
    ["music_engine", MUSIC_ENGINES],
    ["image_engine", IMAGE_ENGINES],
    ["video_engine", VIDEO_ENGINES],
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!(engines as readonly string[]).includes(value))
      throw Object.assign(new Error(`${key} must be one of ${engines.join(", ")}.`), { status: 400 });
    fields[key] = value === engines[0] ? undefined : value;
  }
  if (input.narrator !== undefined) {
    const parsed = input.narrator === null ? null : qwenVoiceSchema.safeParse(input.narrator);
    if (parsed && !parsed.success)
      throw Object.assign(new Error("A voice is a stock voice id, or a sample in this project and its exact transcript."), { status: 400 });
    if (parsed) {
      const resolved = resolveVoice(id, parsed.data);
      if (typeof resolved === "string") throw Object.assign(new Error(resolved), { status: 400 });
    }
    fields.narrator = parsed ? parsed.data : null;
  }
  if (Object.keys(fields).length) {
    editor.patch("valryn.json", fields);
    if (typeof fields.name === "string") {
      targetDb.prepare("UPDATE project_roots SET name = ? WHERE project_id = ?").run(fields.name, id);
    }
  }
  if (input.script_text !== undefined) editor.writeScript(input.script_text ?? "");

  return getProject(id, targetDb);
}
