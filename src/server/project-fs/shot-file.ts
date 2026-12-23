import { folderRelativePath } from "../media/paths";
import type { ProjectModel, ShotRecord } from "./model";

/*
  How a shot's references are kept in shot.json.

  The app speaks of a shot's attached assets (whole, or one still), its extra
  media references, its generator, and its Start and End frame slots. The file
  keeps the same facts as `cast` names plus one `conditioning`: frames for
  Frames, an ordered reference list for References. These two functions are
  the translation, in each direction, so a UI edit writes what an agent would.
*/

export interface ShotConditioningState {
  mode: ShotRecord["mode"];
  attachments: Array<{ asset_id: string; asset_image_id: string | null }>;
  /** Stored media paths (`/project-media/...`). */
  references: string[];
  frame_anchors: { start: string | null; end: string | null };
}

export function shotState(model: ProjectModel, shotId: string): ShotConditioningState {
  const shot = model.shots.find((item) => item.id === shotId);
  if (!shot) throw Object.assign(new Error("Shot not found."), { status: 404 });
  const intent = JSON.parse(shot.intent_json);
  return {
    mode: shot.mode,
    attachments: model.attachments
      .filter((item) => item.shot_id === shotId)
      .sort((a, b) => a.slot_index - b.slot_index)
      .map((item) => ({ asset_id: item.asset_id, asset_image_id: item.asset_image_id })),
    references: model.references.filter((item) => item.shot_id === shotId).map((item) => item.file_path),
    frame_anchors: { start: intent.frame_anchors?.start ?? null, end: intent.frame_anchors?.end ?? null },
  };
}

/** The part of a folder path a shot file names: relative to the shot when inside it. */
function relativeTo(model: ProjectModel, folder: string, stored: string | null | undefined): string | null {
  if (!stored) return null;
  const relative = folderRelativePath(stored, model.projectId);
  if (!relative) throw Object.assign(new Error("That media is not in this project folder."), { status: 400 });
  return relative.startsWith(`${folder}/`) ? relative.slice(folder.length + 1) : relative;
}

/** shot.json fields for a state: `cast`, `conditioning`, and `generator` when nothing else says it. */
export function shotFileFields(model: ProjectModel, shotId: string, state: ShotConditioningState): Record<string, unknown> {
  const shot = model.shots.find((item) => item.id === shotId)!;
  const cast: Record<"characters" | "locations" | "objects", string[]> = { characters: [], locations: [], objects: [] };
  const refs: string[] = [];
  for (const item of state.attachments) {
    const asset = model.assets.find((candidate) => candidate.id === item.asset_id);
    if (!asset || asset.kind === "storyboard") continue;
    const list = cast[`${asset.kind}s` as keyof typeof cast];
    if (!list.includes(asset.name)) list.push(asset.name);
    const still = item.asset_image_id ? model.images.find((image) => image.id === item.asset_image_id) : undefined;
    refs.push(still ? relativeTo(model, shot.folder, still.file_path)! : asset.name);
  }
  for (const stored of state.references) {
    refs.push(relativeTo(model, shot.folder, stored)!);
    // A still of an asset puts that asset in the shot, even when it is named by its file.
    const owner = model.images.find((image) => image.file_path === stored)?.asset_id;
    const asset = owner ? model.assets.find((candidate) => candidate.id === owner && candidate.kind !== "storyboard") : undefined;
    const list = asset ? cast[`${asset.kind}s` as keyof typeof cast] : undefined;
    if (asset && list && !list.includes(asset.name)) list.push(asset.name);
  }
  const start = relativeTo(model, shot.folder, state.frame_anchors.start);
  const end = relativeTo(model, shot.folder, state.frame_anchors.end);
  // A References shot has no frame slots: a frame given to one is sent as a reference image, ahead of the rest.
  const frames = [start, end].filter((frame): frame is string => !!frame && !refs.includes(frame));
  // A Frames shot renders from whichever frames it has, as `resolveBaseMode` reads them; the format has no end-only frame.
  const conditioning =
    state.mode === "Ref2VA"
      ? refs.length || frames.length
        ? { mode: "references", references: [...frames, ...refs] }
        : null
      : !start
        ? null
        : end
          ? { mode: "start_end", start, end }
          : { mode: "start", start };
  return {
    cast,
    conditioning,
    // With nothing to render from, the chosen generator is all that says Frames or References.
    generator: conditioning ? undefined : state.mode === "Ref2VA" ? "references" : "frames",
  };
}
