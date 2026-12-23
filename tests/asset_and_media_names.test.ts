import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanProject } from "../src/server/project-fs/scan";
import { findFolderAsset } from "../src/server/project-fs/folder-inputs";

/*
  Naming an asset the way an agent writes it: by id, its folder path, its
  name, or its folder alone when that is unambiguous.
*/

const connection = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/server/db/connection", () => ({ getDb: () => connection.db }));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "valryn-asset-names-"));
  roots.push(root);
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Names",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const write = async (folder: string, file: string, name: string) => {
    await mkdir(join(root, ...folder.split("/")), { recursive: true });
    const id = crypto.randomUUID();
    await writeFile(join(root, ...folder.split("/"), file), JSON.stringify({ id, name }));
    return id;
  };
  const archer = await write("characters/c01-lan-archer", "character.json", "Lan");
  await write("characters/harbor", "character.json", "Harbor Master");
  await write("locations/harbor", "location.json", "The Harbor");
  return { root, archer };
}

test("an asset is found by its bare folder name when only one has it", async () => {
  const { root, archer } = await fixture();
  const scan = await scanProject(root);
  expect(findFolderAsset(scan, "c01-lan-archer")?.entity.data.id).toBe(archer);
  expect(findFolderAsset(scan, "characters/c01-lan-archer")?.entity.data.id).toBe(archer);
  expect(findFolderAsset(scan, "Lan")?.entity.data.id).toBe(archer);
});

test("a bare folder two kinds share names neither", async () => {
  const { root } = await fixture();
  const scan = await scanProject(root);
  expect(findFolderAsset(scan, "harbor")).toBeNull();
  expect(findFolderAsset(scan, "locations/harbor")?.kind).toBe("location");
});

test("probe_media takes a media id as delete_media does, or a path", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { getSchemaSql } = await import("../src/server/db/migrate");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { root } = await fixture();
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  connection.db = db;
  try {
    const { registerProjectRoot } = await import("../src/server/project-fs/registry");
    const { projectOp } = await import("./helpers/api");
    const project = await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
    await mkdir(join(root, "unassigned", "videos"), { recursive: true });
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x180:r=24",
      "-t",
      "0.5",
      "-c:v",
      "libx264",
      join(root, "unassigned", "videos", "clip.mp4"),
    ]);
    const id = crypto.randomUUID();
    await writeFile(
      join(root, "unassigned", "videos", "clip.json"),
      JSON.stringify({ id, kind: "video", role: "take", created_at: new Date().toISOString(), origin: "valryn" }),
    );
    const byId = await projectOp(project.project_id, "probe_media", { media_id: id });
    expect(byId.ok, JSON.stringify(byId.error)).toBe(true);
    expect(byId.result.width).toBe(320);
    const byPath = await projectOp(project.project_id, "probe_media", { media_path: "unassigned/videos/clip.mp4" });
    expect(byPath.result.width).toBe(320);
    expect((await projectOp(project.project_id, "probe_media", {})).status).toBe(400);
  } finally {
    db.close();
  }
});
