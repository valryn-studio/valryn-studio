import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../src/server/db/migrate";

let db: Database.Database;
const roots: string[] = [];
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { projectOp, studioOp } = await import("./helpers/api");

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
});
afterEach(async () => {
  db.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// The Projects page's Open and New Project, which call these ops.
const open = (path: string) => studioOp("open_project", { path });
const create = (body: object) => studioOp("create_project", body);

it.each(["{broken", JSON.stringify({ format: 1, id: "invalid", name: "Film" })])(
  "rejects corrupt or invalid valryn.json without registering the folder",
  async (content) => {
    const root = await mkdtemp(join(tmpdir(), "valryn-invalid-open-"));
    roots.push(root);
    await writeFile(join(root, "valryn.json"), content);
    const response = await open(root);
    expect(response.result).toMatchObject({ opened: false });
    expect(JSON.stringify(response.result.issues)).toContain("valryn.json");
    expect(db.prepare("SELECT count(*) AS n FROM project_roots").get()).toEqual({ n: 0 });
    expect(await readFile(join(root, "valryn.json"), "utf8")).toBe(content);
  },
);

it("creates a folder with the selected project settings", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-create-options-"));
  roots.push(parent);
  const response = await create({
    parent,
    name: "我的电影01",
    aspect_ratio: "9:16",
    video_quality: "480p",
    image_quality: "2K",
    style_preset: "anime",
  });
  expect(response.result).toMatchObject({ created: true });
  const projectPath = join(parent, "我的电影01");
  const manifest = JSON.parse(await readFile(join(projectPath, "valryn.json"), "utf8"));
  const opened = await open(projectPath);
  expect(opened.result).toMatchObject({ opened: true, project_id: response.result.project_id });
  const listed = (await studioOp("list_projects")).result.projects;
  expect(listed).toContainEqual(expect.objectContaining({ id: response.result.project_id, absolute_path: projectPath }));
  expect(manifest).toMatchObject({
    name: "我的电影01",
    aspect_ratio: "9:16",
    video_quality: "480p",
    image_quality: "2K",
    style_preset: "anime",
  });
});

async function createIn(name: string) {
  const parent = await mkdtemp(join(tmpdir(), "valryn-list-"));
  roots.push(parent);
  const response = await create({ parent, name });
  return { id: response.result.project_id as string, root: join(parent, name) };
}

it("lists projects from valryn.json alone, most recently opened first", async () => {
  const first = await createIn("First");
  const second = await createIn("Second");
  db.prepare("UPDATE project_roots SET last_opened_at = ? WHERE project_id = ?").run("2026-01-01T00:00:00.000Z", first.id);
  db.prepare("UPDATE project_roots SET last_opened_at = ? WHERE project_id = ?").run("2026-01-02T00:00:00.000Z", second.id);
  let listed = (await studioOp("list_projects")).result.projects;
  expect(listed.map((p: { id: string }) => p.id)).toEqual([second.id, first.id]);
  expect(listed[0]).toMatchObject({ name: "Second", absolute_path: second.root, last_opened_at: "2026-01-02T00:00:00.000Z" });
  // Shot counts and the first take need every scene and shot; the list reads only folder listings.
  expect(listed[0]).not.toHaveProperty("shot_count");
  expect(listed[0]).not.toHaveProperty("first_shot_video_path");

  // Opening the workspace records the open, which moves the project to the front.
  expect((await projectOp(first.id, "mark_project_opened")).ok).toBe(true);
  listed = (await studioOp("list_projects")).result.projects;
  expect(listed.map((p: { id: string }) => p.id)).toEqual([first.id, second.id]);
});

it("glances at each project from folder listings: the newest film as its cover, else a character still", async () => {
  const project = await createIn("Glance");
  const glance = async () => (await studioOp("list_projects")).result.projects[0];
  expect(await glance()).toMatchObject({ cover: null, scene_count: 0, character_count: 0, last_export_at: null });

  for (const folder of ["01-dawn", "02-dusk"]) await mkdir(join(project.root, "scenes", folder), { recursive: true });
  for (const name of ["b-hero", "a-guard"]) await mkdir(join(project.root, "characters", name, "images"), { recursive: true });
  await writeFile(join(project.root, "characters", "a-guard", "images", "sheet-02.png"), "still");
  await writeFile(join(project.root, "characters", "a-guard", "images", "sheet-01.png"), "still");
  expect(await glance()).toMatchObject({
    cover: `/project-media/${project.id}/characters/a-guard/images/sheet-01.png`,
    scene_count: 2,
    character_count: 2,
  });
  // The character's favorite comes before its first still.
  await writeFile(join(project.root, "characters", "a-guard", "character.json"), JSON.stringify({ favorite: "images/sheet-02.png" }));
  expect((await glance()).cover).toBe(`/project-media/${project.id}/characters/a-guard/images/sheet-02.png`);

  await mkdir(join(project.root, "exports"), { recursive: true });
  await writeFile(join(project.root, "exports", "old.mp4"), "film");
  await writeFile(join(project.root, "exports", "new.mp4"), "film");
  await writeFile(join(project.root, "exports", "new.srt"), "subtitles");
  await utimes(join(project.root, "exports", "old.mp4"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
  await utimes(join(project.root, "exports", "new.mp4"), new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
  expect(await glance()).toMatchObject({
    cover: `/project-media/${project.id}/exports/new.mp4`,
    last_export_at: "2026-01-02T00:00:00.000Z",
  });
});

it("lists a project whose valryn.json no longer reads or names another project as unavailable", async () => {
  const project = await createIn("Moved");
  const manifest = join(project.root, "valryn.json");
  const original = await readFile(manifest, "utf8");
  await writeFile(manifest, original.replace(project.id, "someone-else"));
  expect((await studioOp("list_projects")).result.projects).toEqual([
    expect.objectContaining({ id: project.id, name: "Moved", unavailable: true }),
  ]);
  await writeFile(manifest, "{broken");
  expect((await studioOp("list_projects")).result.projects).toEqual([expect.objectContaining({ id: project.id, unavailable: true })]);
});

it("opens a project with warnings instead of blocking when cut.json names a missing subtitle file", async () => {
  const project = await createIn("MissingSrt");
  await writeFile(join(project.root, "cut.json"), JSON.stringify({ subtitles: "exports/missing.srt" }));
  db.prepare("DELETE FROM project_roots WHERE project_id = ?").run(project.id);
  const opened = await open(project.root);
  expect(opened.result).toMatchObject({ opened: true, project_id: project.id, issues: [] });
  expect(opened.result.warnings).toEqual(
    expect.arrayContaining([expect.objectContaining({ path: "cut.json", pointer: "/subtitles", severity: "warning" })]),
  );
});
