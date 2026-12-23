import { readFile } from "node:fs/promises";
import type { ShotFile } from "./format";
import { projectRecord, shotMode } from "./model";
import { countTakeStacks, currentTake, effectiveFavorite, type ScannedProject, type ProjectMedia } from "./scan";
import { resolveProjectPath } from "./paths";

/** A project file as a media URL path, for op results. */
export function folderMediaPath(projectId: string, relative: string): string {
  return `/project-media/${projectId}/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

function castCount(shot: ShotFile): number {
  return (shot.cast?.characters?.length ?? 0) + (shot.cast?.locations?.length ?? 0) + (shot.cast?.objects?.length ?? 0);
}

function mediaPath(projectId: string, media: ProjectMedia | null): string | null {
  return media ? folderMediaPath(projectId, media.path) : null;
}

export async function projectView(scan: ScannedProject) {
  if (!scan.project) return null;
  let script: string | null = null;
  try {
    script = await readFile(await resolveProjectPath(scan.root, "script.md"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { ...scan.project, ...projectRecord(scan.project, script) };
}

export function sceneViews(scan: ScannedProject) {
  const id = scan.project?.id;
  return scan.scenes.map((scene, index) => ({
    ...scene.data,
    project_id: id,
    order_index: index,
    location_asset_id: scene.data.location ?? null,
    created_at: scene.data.created_at ?? null,
    file_path: `${scene.path}/scene.json`,
  }));
}

export function shotViews(scan: ScannedProject, sceneId?: string) {
  const id = scan.project?.id;
  return scan.scenes.flatMap((scene, sceneIndex) =>
    scene.data.id !== sceneId && sceneId
      ? []
      : scene.shots.map((shot, shotIndex) => {
          const take = currentTake(shot);
          const intent = {
            action: shot.data.action ?? "",
            shot_size: shot.data.shot_size,
            camera: shot.data.camera,
            dialogue: shot.data.dialogue,
            soundscape: shot.data.soundscape,
            music: shot.data.music,
            avoid: shot.data.avoid,
          };
          return {
            id: shot.data.id,
            project_id: id,
            scene_id: scene.data.id,
            scene_name: scene.data.name,
            scene_order_index: sceneIndex,
            scene_number: sceneIndex + 1,
            shot_number: shotIndex + 1,
            order_index: shotIndex,
            mode: shotMode(shot.data, castCount(shot.data) > 0),
            duration_s: shot.data.duration_s,
            description: shot.data.description ?? null,
            intent,
            intent_json: JSON.stringify(intent),
            prompt_override: shot.data.video_prompt ?? null,
            status: take ? "done" : "ready",
            current_take: take
              ? {
                  id: take.sidecar?.id ?? take.path,
                  file_path: mediaPath(id!, take),
                  thumb_path: `${mediaPath(id!, take)}?thumbnail=1`,
                  media_kind: "video",
                  fps: 24,
                  duration_s: shot.data.duration_s,
                }
              : null,
            take_count: countTakeStacks(
              shot.media
                .filter((item) => item.kind === "video" && item.path.includes("/takes/"))
                .map((item) => ({ key: item.path, parent: item.sidecar?.parent })),
            ),
            attached_assets: [],
            attached_references: [],
            action: shot.data.action ?? null,
            camera: shot.data.camera ?? null,
            dialogue: shot.data.dialogue ?? [],
            pinned_take: shot.data.pinned_take ?? null,
            conditioning: shot.data.conditioning ?? null,
            created_at: shot.data.created_at ?? null,
            updated_at: shot.data.updated_at ?? null,
            file_path: `${shot.path}/shot.json`,
          };
        }),
  );
}

export function assetViews(scan: ScannedProject, kind?: string) {
  const id = scan.project?.id;
  return (
    [
      ...scan.characters.map((entry) => ({ entry, kind: "character" })),
      ...scan.locations.map((entry) => ({ entry, kind: "location" })),
      ...scan.objects.map((entry) => ({ entry, kind: "object" })),
    ] as const
  )
    .filter((item) => !kind || item.kind === kind)
    .map(({ entry, kind }) => {
      const castKind = `${kind}s` as "characters" | "locations" | "objects";
      const used_in_shots_count = scan.scenes.reduce(
        (count, scene) => count + scene.shots.filter((shot) => shot.data.cast?.[castKind]?.includes(entry.data.name)).length,
        0,
      );
      const media = entry.media;
      const image_count = media.filter((item) => item.kind === "image").length;
      const video_count = media.filter((item) => item.kind === "video").length;
      const favorite = effectiveFavorite(entry);
      return {
        ...entry.data,
        project_id: id,
        kind,
        image_count,
        video_count,
        used_in_shots_count,
        primary_thumb_path: mediaPath(id!, favorite),
        primary_reference_images: favorite ? [mediaPath(id!, favorite)] : [],
        tier: entry.data.is_voice_only
          ? "voice-only"
          : image_count === 0 && video_count === 0
            ? "stub"
            : image_count >= 3 || video_count >= 2
              ? "lead"
              : "minor",
        is_voice_only: entry.data.is_voice_only ? 1 : 0,
        appearance_notes: entry.data.appearance_notes ?? null,
        performance_notes: entry.data.performance_notes ?? null,
        qwen_voice: kind === "character" && "qwen_voice" in entry.data ? (entry.data.qwen_voice ?? null) : null,
        camera_framing: "medium",
        created_at: entry.data.created_at ?? null,
        file_path: `${entry.path}/${kind}.json`,
      };
    });
}

export async function projectSummary(scan: ScannedProject) {
  const project = await projectView(scan);
  if (!project) return null;
  const shots = shotViews(scan);
  const firstTake = scan.scenes.flatMap((scene) => scene.shots.map(currentTake)).find(Boolean) ?? null;
  return {
    ...project,
    scene_count: scan.scenes.length,
    shot_count: shots.length,
    done_count: shots.filter((shot) => shot.status === "done").length,
    first_shot_video_path: mediaPath(project.id, firstTake),
    first_shot_thumb_path: firstTake ? `${mediaPath(project.id, firstTake)}?thumbnail=1` : null,
  };
}

export function mediaCounts(scan: ScannedProject) {
  const media = [
    ...scan.unassigned,
    ...scan.cut,
    ...scan.voices,
    ...scan.exports,
    ...scan.characters.flatMap((entry) => entry.media),
    ...scan.locations.flatMap((entry) => entry.media),
    ...scan.objects.flatMap((entry) => entry.media),
    ...scan.scenes.flatMap((scene) => [...scene.media, ...scene.shots.flatMap((shot) => shot.media)]),
  ];
  return {
    images: media.filter((item) => item.kind === "image").length,
    videos: media.filter((item) => item.kind === "video").length,
    audio: media.filter((item) => item.kind === "audio").length,
  };
}

export function mediaViews(scan: ScannedProject) {
  const id = scan.project?.id;
  if (!id) return [];
  const all = [
    ...scan.scenes.flatMap((scene) =>
      scene.media.map((media) => ({ media, owner_id: scene.data.id, owner_name: scene.data.name, owner_path: scene.path })),
    ),
    ...scan.unassigned.map((media) => ({ media, owner_id: null, owner_name: "Unassigned", owner_path: null })),
    ...scan.cut.map((media) => ({ media, owner_id: null, owner_name: "Cut", owner_path: "cut" })),
    ...scan.voices.map((media) => ({ media, owner_id: null, owner_name: "Voices", owner_path: null })),
    ...scan.exports.map((media) => ({ media, owner_id: null, owner_name: "Exports", owner_path: null })),
    ...[...scan.characters, ...scan.locations, ...scan.objects].flatMap((entry) =>
      entry.media.map((media) => ({
        media,
        owner_id: entry.data.id,
        owner_name: entry.data.name,
        owner_path: entry.path,
      })),
    ),
    ...scan.scenes.flatMap((scene) =>
      scene.shots.flatMap((shot) =>
        shot.media.map((media) => ({
          media,
          owner_id: shot.data.id,
          owner_name: shot.data.description ?? scene.data.name,
          owner_path: shot.path,
        })),
      ),
    ),
  ];
  return all.map(({ media, ...owner }) => ({
    ...owner,
    id: media.sidecar?.id ?? media.path,
    kind: media.kind,
    path: media.path,
    url: mediaPath(id, media),
    thumbnail_url: media.kind === "video" ? `${mediaPath(id, media)}?thumbnail=1` : mediaPath(id, media),
    sidecar: media.sidecar,
  }));
}
