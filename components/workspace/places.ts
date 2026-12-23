import type { MainNavTab } from "./NavigationRail";
import { matchesQuery } from "../ui/SearchField";
import type { MessageKey } from "@/src/i18n";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";

/*
  Somewhere in a project the workspace can open: a tab, a scene, a shot, or a
  reference. The command palette lists them, and a job, a notice or the film
  agent's activity names one to open what it wrote into.
*/
export type Place =
  { kind: "tab"; tab: MainNavTab } | { kind: "scene"; id: string } | { kind: "shot"; id: string } | { kind: "asset"; id: string };

export interface PlaceItem {
  place: Place;
  label: string;
  /** A second line: the scene a shot is in, a reference's kind. */
  detail?: string;
  group: "tabs" | "scenes" | "shots" | "references";
}

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

interface SceneRow {
  id: string;
  name?: string | null;
  order_index?: number | null;
}
interface ShotRow {
  id: string;
  scene_id?: string | null;
  order_index?: number | null;
  shot_number?: number | null;
  description?: string | null;
}
interface AssetRow {
  id: string;
  name?: string | null;
  kind?: string | null;
}

export const PLACE_TABS: Array<{ tab: MainNavTab; key: MessageKey }> = [
  { tab: "script", key: "nav.script" },
  { tab: "scenes", key: "nav.scenes" },
  { tab: "assembly", key: "nav.assembly" },
  { tab: "characters", key: "nav.characters" },
  { tab: "locations", key: "nav.locations" },
  { tab: "objects", key: "nav.objects" },
  { tab: "images", key: "nav.images" },
  { tab: "videos", key: "nav.videos" },
  { tab: "audio", key: "nav.audio" },
];

const REFERENCE_KINDS: Record<string, MessageKey> = { character: "nav.characters", location: "nav.locations", object: "nav.objects" };

const pad = (n: number) => String(n).padStart(2, "0");

/** Scenes numbered by their order, as their cards are. */
function sceneNumbers(scenes: SceneRow[]): Map<string, number> {
  return new Map(
    scenes
      .slice()
      .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0))
      .map((scene, index) => [scene.id, index + 1]),
  );
}

/** A scene as its folder names it: `Scene 02: Name`. */
export function sceneLabel(scene: SceneRow, number: number, t: Translate): string {
  const name = (scene.name || "").replace(/^\s*\d+\s*[-—–:]\s*/, "").trim();
  return name ? t("folder.sceneNamed", { number: pad(number), name }) : t("folder.scene", { number: pad(number) });
}

/** A shot by its place in the film: `S02 · Shot 03`. */
export function shotLabel(shot: ShotRow, sceneNumber: number | undefined, t: Translate): string {
  return t("folder.shotOfScene", { scene: pad(sceneNumber ?? 0), shot: pad(shot.shot_number ?? (shot.order_index ?? 0) + 1) });
}

/** Every place the palette offers: tabs, then scenes and their shots in film order, then references. */
export function workspacePlaces({
  scenes,
  shots,
  assets,
  t,
}: {
  scenes: SceneRow[];
  shots: ShotRow[];
  assets: AssetRow[];
  t: Translate;
}): PlaceItem[] {
  const numbers = sceneNumbers(scenes);
  const ordered = scenes.slice().sort((a, b) => numbers.get(a.id)! - numbers.get(b.id)!);
  const items: PlaceItem[] = PLACE_TABS.map(({ tab, key }) => ({ place: { kind: "tab", tab }, label: t(key), group: "tabs" }));
  for (const scene of ordered)
    items.push({ place: { kind: "scene", id: scene.id }, label: sceneLabel(scene, numbers.get(scene.id)!, t), group: "scenes" });
  for (const scene of ordered) {
    const sceneShots = shots.filter((shot) => shot.scene_id === scene.id).sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
    for (const shot of sceneShots) {
      // The scene's name rides along, so "briefcase 03" finds that scene's third shot.
      const where = sceneLabel(scene, numbers.get(scene.id)!, t);
      const description = shot.description?.trim();
      items.push({
        place: { kind: "shot", id: shot.id },
        label: shotLabel(shot, numbers.get(scene.id), t),
        detail: description ? `${description} · ${where}` : where,
        group: "shots",
      });
    }
  }
  for (const asset of assets) {
    const kind = asset.kind ? REFERENCE_KINDS[asset.kind] : undefined;
    if (kind) items.push({ place: { kind: "asset", id: asset.id }, label: asset.name || asset.id, detail: t(kind), group: "references" });
  }
  return items;
}

/** Places whose label or second line holds every word of the query, in any order. */
export function filterPlaces(items: PlaceItem[], query: string): PlaceItem[] {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((item) => words.every((word) => matchesQuery(word, item.label, item.detail)));
}

/** A place's name, from the workspace's rows; null when it is no longer there. */
export function placeName(
  place: Place,
  { scenes, shots, assets, t }: { scenes: SceneRow[]; shots: ShotRow[]; assets: AssetRow[]; t: Translate },
): string | null {
  if (place.kind === "tab") return t(PLACE_TABS.find((entry) => entry.tab === place.tab)?.key ?? "nav.scenes");
  const numbers = sceneNumbers(scenes);
  if (place.kind === "scene") {
    const scene = scenes.find((row) => row.id === place.id);
    return scene ? sceneLabel(scene, numbers.get(scene.id)!, t) : null;
  }
  if (place.kind === "shot") {
    const shot = shots.find((row) => row.id === place.id);
    return shot ? shotLabel(shot, shot.scene_id ? numbers.get(shot.scene_id) : undefined, t) : null;
  }
  const asset = assets.find((row) => row.id === place.id);
  return asset ? asset.name || asset.id : null;
}

const LIBRARY_OF_JOB: Record<string, MainNavTab> = {
  video_generate: "videos",
  video_upscale: "videos",
  video_matte: "videos",
  motion_render: "videos",
  image_generate: "images",
  audio_tts: "audio",
  audio_generate: "audio",
  audio_enhance: "audio",
  audio_transcribe: "audio",
  assemble: "assembly",
};

/**
 * What a job writes into, from the folder its params name: its shot, scene or
 * reference, else the library its kind of output lands in. Null for upkeep
 * (warm-up, idle) and anything else that writes nowhere to open.
 */
export function jobPlace(job: { type: string; params_json?: string | null }): Place | null {
  let folder: { target_id?: string | null; target_kind?: string | null } | undefined;
  try {
    folder = JSON.parse(job.params_json || "{}").folder;
  } catch {
    /* A job without readable params has no folder. */
  }
  if (folder?.target_id) {
    if (folder.target_kind === "shot") return { kind: "shot", id: folder.target_id };
    if (folder.target_kind === "scene") return { kind: "scene", id: folder.target_id };
    if (folder.target_kind && REFERENCE_KINDS[folder.target_kind]) return { kind: "asset", id: folder.target_id };
  }
  const library = LIBRARY_OF_JOB[job.type];
  return library ? { kind: "tab", tab: library } : null;
}

/** A place's picture: a shot's current take or storyboard, a scene's first one, a reference's still. Null for a tab. */
export function placeThumb(place: Place, { shots, assets }: { shots: any[]; assets: any[] }): string | null {
  const ofShot = (shot: any): string | null => {
    const take = shot?.current_take;
    if (take?.file_path) return take.thumb_path ? mediaRequestUrl(take.thumb_path) : mediaThumbRequestUrl(take.file_path);
    return shot?.opening_storyboard?.file_path ? stillPreviewUrl(shot.opening_storyboard.file_path) : null;
  };
  if (place.kind === "shot") return ofShot(shots.find((shot) => shot.id === place.id));
  if (place.kind === "scene") {
    for (const shot of shots) {
      const picture = shot.scene_id === place.id ? ofShot(shot) : null;
      if (picture) return picture;
    }
    return null;
  }
  const still = place.kind === "asset" ? assets.find((asset) => asset.id === place.id)?.primary_thumb_path : null;
  return still ? stillPreviewUrl(still) : null;
}
