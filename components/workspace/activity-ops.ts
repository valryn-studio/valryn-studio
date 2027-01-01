import type { Icon } from "../ui/icons";
import type { MainNavTab } from "./NavigationRail";
import type { Place } from "./places";
import type { CallSubject } from "@/src/server/logs";

/*
  How Activity shows each op the film agent can change something with: its
  icon, the filter it answers to and, for work on the cut and its films,
  Assembly as the place its row opens. Its words are `activity.op.<op>`.
  `tests/activity_panel.test.tsx` holds this table to the ops themselves.
*/

/** A render makes or improves media (or queues it); a check only looks, or tells Valryn's makers; an edit is the rest. */
export type ActivityGroup = "edit" | "render" | "check";

interface ActivityOp {
  icon: keyof typeof Icon;
  group: ActivityGroup;
  opens?: "assembly";
}

const edit = (icon: ActivityOp["icon"]): ActivityOp => ({ icon, group: "edit" });
const cut = (icon: ActivityOp["icon"]): ActivityOp => ({ icon, group: "edit", opens: "assembly" });
const render = (icon: ActivityOp["icon"]): ActivityOp => ({ icon, group: "render" });
const check = (icon: ActivityOp["icon"]): ActivityOp => ({ icon, group: "check" });

export const ACTIVITY_OPS = {
  import_asset: edit("assets"),
  rename_project: edit("edit"),
  unregister_project: edit("remove"),
  mark_project_opened: edit("film"),
  set_budget: edit("settings"),
  cancel_jobs: edit("remove"),
  generate_images: render("image"),
  generate_storyboards: render("storyboard"),
  generate_speech: render("volume"),
  generate_voice: render("user"),
  generate_music: render("audio"),
  generate_sfx: render("volume"),
  generate_videos: render("video"),
  review_media: edit("star"),
  pin_take: edit("heart"),
  set_favorite: edit("heart"),
  set_conditioning: edit("attach"),
  label_voice: edit("user"),
  assign_cut_audio: edit("audio"),
  detach_image: edit("image"),
  unassign_media: edit("remove"),
  rename_media: edit("edit"),
  delete_media: edit("delete"),
  delete_shot: edit("delete"),
  delete_scene: edit("delete"),
  delete_asset: edit("delete"),
  preview_scene: check("play"),
  preview_speech_on_take: check("play"),
  extract_frame: check("image"),
  extract_audio: edit("audio"),
  contact_sheet: check("cardsSmall"),
  qa_bundle: check("check"),
  snap_corners: check("crop"),
  snap_cuts: cut("snap"),
  split: cut("scissors"),
  trim: cut("scissors"),
  ripple_delete: cut("delete"),
  insert_items: cut("add"),
  move_items: cut("swap"),
  update_item: cut("edit"),
  separate_audio: cut("volume"),
  add_layer_clip: cut("layers"),
  update_layer_clip: cut("layers"),
  remove_layer_clip: cut("layers"),
  add_cue: cut("audio"),
  update_cue: cut("audio"),
  remove_cue: cut("audio"),
  place_narration: cut("audio"),
  set_mix: cut("volume"),
  set_grade: cut("compare"),
  set_camera: cut("compare"),
  match_clips: cut("compare"),
  skip_scene: cut("scenes"),
  set_languages: cut("subtitles"),
  set_subtitles: cut("subtitles"),
  update_subtitle_line: cut("subtitles"),
  split_subtitle: cut("subtitles"),
  merge_subtitles: cut("subtitles"),
  add_subtitle_line: cut("subtitles"),
  remove_subtitle_line: cut("subtitles"),
  retime_subtitles: cut("subtitles"),
  undo: cut("undo"),
  redo: cut("redo"),
  export_srt: cut("subtitles"),
  assemble: { icon: "film", group: "render", opens: "assembly" },
  add_review_note: cut("notes"),
  update_review_note: cut("notes"),
  remove_review_note: cut("notes"),
  enhance_voice: render("sparkles"),
  excerpt_audio: edit("audio"),
  repair_click: edit("audio"),
  transcribe: render("notes"),
  remove_background: render("cutout"),
  use_cutout: cut("cutout"),
  continue_shot: edit("shots"),
  upscale: render("zoom"),
  upscale_film: { icon: "zoom", group: "render", opens: "assembly" },
  face_check: render("user"),
  face_fix: render("user"),
  preview_motion_catalog: check("cardsSmall"),
  add_motion_item: edit("sparkles"),
  snapshot_motion: check("image"),
  render_motion: render("sparkles"),
  delete_motion: edit("delete"),
  import_media: edit("download"),
  import_clip: edit("download"),
  send_feedback: check("share"),
} satisfies Record<string, ActivityOp>;

export type ActivityOpName = keyof typeof ACTIVITY_OPS;

/** An op's row, or undefined for one this version does not know; its row then shows the op's own name. */
export function activityOp(op: string): ActivityOp | undefined {
  return Object.hasOwn(ACTIVITY_OPS, op) ? ACTIVITY_OPS[op as ActivityOpName] : undefined;
}

export const ACTIVITY_FILTERS = ["changes", "edit", "render", "check", "refused"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];

/** Changes, what the feed opens on, is everything that was not only a look. A dry run or plan changes nothing, so it is a check whatever its op is. */
export function matchesFilter(call: { op: string; ok: boolean; check?: boolean }, filter: ActivityFilter): boolean {
  if (filter === "refused") return !call.ok;
  const group = call.check ? "check" : (activityOp(call.op)?.group ?? "edit");
  return filter === "changes" ? group !== "check" : group === filter;
}

/** What a call was about, for grouping: the shot, scene or reference it named or whose file it named. */
export function subjectPlace(subject: CallSubject | undefined, isHere: (place: Place) => boolean): Place | null {
  for (const named of [subject, subject?.owner]) {
    if (named?.id && (named.kind === "shot" || named.kind === "scene" || named.kind === "asset")) {
      const place: Place = { kind: named.kind, id: named.id };
      if (isHere(place)) return place;
    }
  }
  return null;
}

const LIBRARY_OF_FILE: Array<[RegExp, MainNavTab]> = [
  [/^(exports|cut\/overlays|cut\/motion)\//, "assembly"],
  [/\.(png|jpe?g|webp)$/i, "images"],
  [/\.(mp4|mov|webm)$/i, "videos"],
  [/\.(mp3|wav|m4a|flac)$/i, "audio"],
];

/**
 * What a row opens: Assembly for work on the cut, else the shot, scene or
 * reference it names or that holds its file, else the library a file is in.
 * Valryn's own working files (`.valryn/`) are in none.
 */
export function rowPlace(call: { op: string; subject?: CallSubject }, isHere: (place: Place) => boolean): Place | null {
  if (activityOp(call.op)?.opens) return { kind: "tab", tab: "assembly" };
  const subject = call.subject;
  if (!subject) return null;
  const named = subjectPlace(subject, isHere);
  if (named) return named;
  if (subject.kind !== "file" || !subject.path || subject.path.startsWith(".valryn/")) return null;
  const library = LIBRARY_OF_FILE.find(([pattern]) => pattern.test(subject.path!))?.[1];
  return library ? { kind: "tab", tab: library } : null;
}
