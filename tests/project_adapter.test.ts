import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetViews,
  folderMediaPath,
  mediaCounts,
  mediaViews,
  projectSummary,
  projectView,
  sceneViews,
  shotViews,
} from "../src/server/project-fs/adapter";
import { scanProject } from "../src/server/project-fs/scan";
import { mediaRequestUrl, mediaThumbRequestUrl } from "../src/media/media-url";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("folder projection keeps project, scene, shot, asset and media identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-adapter-"));
  roots.push(root);
  const projectId = crypto.randomUUID();
  const sceneId = crypto.randomUUID();
  const shotId = crypto.randomUUID();
  const assetId = crypto.randomUUID();
  const scene = "scenes/01-opening";
  const shot = `${scene}/shots/01-face`;
  const character = "characters/hero";
  for (const folder of [shot, `${shot}/takes`, character, `${character}/images`]) {
    await mkdir(join(root, folder), { recursive: true });
  }
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Folder Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "script.md"), "# Opening");
  await writeFile(join(root, scene, "scene.json"), JSON.stringify({ id: sceneId, name: "Opening" }));
  await writeFile(join(root, shot, "shot.json"), JSON.stringify({ id: shotId, duration_s: 5, action: "Wave" }));
  await writeFile(join(root, character, "character.json"), JSON.stringify({ id: assetId, name: "Hero" }));
  await writeFile(join(root, character, "images", "face.png"), "image");
  await writeFile(join(root, shot, "takes", "take-01.mp4"), "video");
  const scan = await scanProject(root);
  expect(scan.issues).toEqual([]);
  expect((await projectView(scan))?.script_text).toBe("# Opening");
  expect(sceneViews(scan)[0]).toMatchObject({ id: sceneId, project_id: projectId, order_index: 0 });
  expect(shotViews(scan)[0]).toMatchObject({
    id: shotId,
    scene_id: sceneId,
    intent: { action: "Wave" },
    status: "done",
    take_count: 1,
  });
  expect(assetViews(scan)[0]).toMatchObject({ id: assetId, image_count: 1 });
  expect(mediaCounts(scan)).toEqual({ images: 1, videos: 1, audio: 0 });
  expect(mediaViews(scan)).toHaveLength(2);
  expect(mediaViews(scan).find((media) => media.kind === "video")).toMatchObject({ owner_id: shotId });
  expect(await projectSummary(scan)).toMatchObject({ scene_count: 1, shot_count: 1, done_count: 1 });
  expect(mediaRequestUrl(folderMediaPath(projectId, `${character}/images/face.png`))).toBe(
    `/api/project-media/${projectId}/characters/hero/images/face.png`,
  );
  expect(mediaThumbRequestUrl(folderMediaPath(projectId, `${shot}/takes/take-01.mp4`))).toBe(
    `/api/project-media/${projectId}/scenes/01-opening/shots/01-face/takes/take-01.mp4?thumbnail=1`,
  );

  // A face fix and an upscale of that take are versions of it: the shot still has one take.
  const sidecar = (name: string, parent: string, mode: string) =>
    writeFile(
      join(root, shot, "takes", `${name}.json`),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "video",
        role: "take",
        origin: "valryn",
        created_at: new Date().toISOString(),
        prompt_mode: mode,
        parent: `${shot}/takes/${parent}.mp4`,
      }),
    );
  for (const name of ["take-02", "take-03"]) await writeFile(join(root, shot, "takes", `${name}.mp4`), "video");
  await sidecar("take-02", "take-01", "face_fix");
  await sidecar("take-03", "take-02", "upscale");
  expect(shotViews(await scanProject(root))[0].take_count).toBe(1);
});
