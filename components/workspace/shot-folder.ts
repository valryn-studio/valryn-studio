import type { MessageKey } from "@/src/i18n";
import { mediaRequestUrl } from "@/src/media/media-url";
import type { ContextClip } from "../ui/ContextPlayer";

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/** Every shot in film order: scenes by their order, shots by theirs within each. */
export function filmOrder<T extends { id: string; scene_id?: string | null; order_index?: number | null }>(
  scenes: Array<{ id: string; order_index?: number | null }>,
  shots: T[],
): T[] {
  const sceneRank = new Map(scenes.map((scene) => [scene.id, scene.order_index ?? 0]));
  return shots
    .filter((shot) => shot.scene_id && sceneRank.has(shot.scene_id))
    .slice()
    .sort((a, b) => sceneRank.get(a.scene_id!)! - sceneRank.get(b.scene_id!)! || (a.order_index ?? 0) - (b.order_index ?? 0));
}

/** The shots before and after one in the film. */
export function shotNeighbours<T extends { id: string }>(
  ordered: T[],
  shotId: string | null | undefined,
): { before: T | null; after: T | null } {
  const at = shotId ? ordered.findIndex((shot) => shot.id === shotId) : -1;
  return { before: at > 0 ? ordered[at - 1] : null, after: at >= 0 && at < ordered.length - 1 ? ordered[at + 1] : null };
}

/** A shot's current take as a clip to play beside another shot's; null while it has none. */
export function contextClip(shot: any, t: Translate): ContextClip | null {
  if (!shot?.current_take?.file_path) return null;
  return {
    src: mediaRequestUrl(shot.current_take.file_path),
    duration_s: shot.current_take.duration_s,
    label: t("folder.shotOfScene", {
      scene: String(shot.scene_number ?? (shot.scene_order_index ?? 0) + 1).padStart(2, "0"),
      shot: String(shot.shot_number ?? (shot.order_index ?? 0) + 1).padStart(2, "0"),
    }),
  };
}

/** A shot folder's title, "Scene 01 · Name · Shot 02 · Description". */
export function shotFolderTitle(scenes: any[], scene: any, shot: any, t: Translate): string {
  if (!scene || !shot) return t("nav.videos");
  const ordered = scenes.slice().sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
  const sceneNum = String(ordered.findIndex((item) => item.id === scene.id) + 1).padStart(2, "0");
  const sceneName = scene.name.replace(/^\s*\d+\s*[-—–:]\s*/, "").trim();
  const shotNum = String(shot.shot_number || 1).padStart(2, "0");

  // Only use an explicit, short description — never fall back to full prompt action prose
  const desc = shot.description?.trim();
  const isProseAction = desc && desc === shot.intent?.action?.trim();
  const shortDesc = desc && !isProseAction ? (desc.length > 36 ? desc.slice(0, 34).trim() + "…" : desc) : null;

  const scenePart = sceneName ? t("folder.sceneNamed", { number: sceneNum, name: sceneName }) : t("folder.scene", { number: sceneNum });
  const shotPart = shortDesc ? t("folder.shotNamed", { number: shotNum, name: shortDesc }) : t("folder.shot", { number: shotNum });

  return `${scenePart} · ${shotPart}`;
}
