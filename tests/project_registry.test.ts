import { afterEach, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import {
  assertProjectLocation,
  createProjectFolder,
  getProjectRoot,
  listProjectRoots,
  registerProjectRoot,
  unregisterProjectRoot,
} from "../src/server/project-fs/registry";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("new project creates a distinct folder and core files", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-new-parent-"));
  roots.push(parent);
  const db = new Database(":memory:");
  try {
    db.exec(getSchemaSql());
    const project = await createProjectFolder(
      {
        parent,
        name: "First Film",
        aspect_ratio: "16:9",
        video_quality: "768p",
        image_quality: "1080p",
        style_preset: "cinematic",
      },
      db,
    );
    const file = JSON.parse(await readFile(join(project.absolute_path, "valryn.json"), "utf8"));
    expect(file.id).toBe(project.project_id);
    // The audio policy is written out, so the agent and the schema see it.
    expect(file).toMatchObject({ audio_dialogue: "post", audio_music: "post", audio_sfx: "native" });
    const native = await createProjectFolder(
      {
        parent,
        name: "Native Film",
        aspect_ratio: "9:16",
        video_quality: "768p",
        image_quality: "1080p",
        style_preset: "cinematic",
        audio_dialogue: "native",
      },
      db,
    );
    expect(JSON.parse(await readFile(join(native.absolute_path, "valryn.json"), "utf8")).audio_dialogue).toBe("native");
    expect(await stat(join(project.absolute_path, "scenes"))).toBeTruthy();
    await expect(
      createProjectFolder(
        {
          parent,
          name: "First Film",
          aspect_ratio: "16:9",
          video_quality: "768p",
          image_quality: "1080p",
          style_preset: "cinematic",
        },
        db,
      ),
    ).rejects.toThrow();
    expect(JSON.parse(await readFile(join(project.absolute_path, "valryn.json"), "utf8")).id).toBe(project.project_id);
    await expect(
      createProjectFolder(
        {
          parent,
          name: "../escape",
          aspect_ratio: "16:9",
          video_quality: "768p",
          image_quality: "1080p",
          style_preset: "cinematic",
        },
        db,
      ),
    ).rejects.toThrow("Choose a folder name");
  } finally {
    db.close();
  }
});

test("registry refuses the install, data, drive, profile, and containing folders", () => {
  const install = process.cwd();
  const drive = parse(install).root;
  const options = { installRoot: install, profileRoot: join(drive, "Users", "test-user"), systemRoots: [join(drive, "Windows")] };
  for (const candidate of [install, join(install, "data"), drive, options.profileRoot, join(drive, "Windows"), parse(install).root]) {
    expect(() => assertProjectLocation(candidate, options)).toThrow("not allowed");
  }
});

test("a project folder registers in an in-memory app database", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-register-"));
  roots.push(root);
  const id = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const db = new Database(":memory:");
  try {
    db.exec(getSchemaSql());
    const registered = await registerProjectRoot(root, db);
    expect(registered.project_id).toBe(id);
    expect(listProjectRoots(db)).toEqual([registered]);
  } finally {
    db.close();
  }
});

test("project JSON written with a UTF-8 byte-order mark registers and scans", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-register-bom-"));
  roots.push(root);
  const id = crypto.randomUUID();
  const bom = (value: object) => `﻿${JSON.stringify(value)}`;
  await writeFile(
    join(root, "valryn.json"),
    bom({
      format: 1,
      id,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "characters", "hero"), { recursive: true });
  await writeFile(join(root, "characters", "hero", "character.json"), bom({ id: crypto.randomUUID(), name: "Hero" }));
  const db = new Database(":memory:");
  try {
    db.exec(getSchemaSql());
    expect((await registerProjectRoot(root, db)).project_id).toBe(id);
    const { scanProject } = await import("../src/server/project-fs/scan");
    const scan = await scanProject(root);
    expect(scan.issues).toEqual([]);
    expect(scan.characters.map((asset) => asset.data.name)).toEqual(["Hero"]);
  } finally {
    db.close();
  }
});

test("removing a folder project drops its jobs and events and leaves its folder and media untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-remove-registration-"));
  roots.push(root);
  const id = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const media = join(root, "unassigned", "videos", "take.mp4");
  await mkdir(join(root, "unassigned", "videos"), { recursive: true });
  await writeFile(media, "keep me");
  const db = new Database(":memory:");
  try {
    db.exec(getSchemaSql());
    await registerProjectRoot(root, db);
    db.prepare(
      "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('j', ?, 'image_generate', 'done', '{}', 'now')",
    ).run(id);
    db.prepare("INSERT INTO activity_events (at, level, source, message, project_id) VALUES ('now', 'info', 'queue', 'm', ?)").run(id);
    expect(await unregisterProjectRoot(id, db)).toBe(true);
    expect(listProjectRoots(db)).toEqual([]);
    expect(db.prepare("SELECT (SELECT count(*) FROM jobs) + (SELECT count(*) FROM activity_events) AS n").get()).toEqual({ n: 0 });
    expect(await readFile(media, "utf8")).toBe("keep me");
    expect(JSON.parse(await readFile(join(root, "valryn.json"), "utf8")).id).toBe(id);
  } finally {
    db.close();
  }
});

test("registered roots refuse a junction swapped into their path", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-root-swap-"));
  roots.push(parent);
  const original = join(parent, "original");
  const outside = join(parent, "outside");
  await mkdir(original);
  await mkdir(outside);
  const id = crypto.randomUUID();
  await writeFile(
    join(original, "valryn.json"),
    JSON.stringify({
      format: 1,
      id,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const db = new Database(":memory:");
  try {
    db.exec(getSchemaSql());
    await registerProjectRoot(original, db);
    expect(getProjectRoot(id, db)?.absolute_path).toBe(original);
    await rm(original, { recursive: true });
    await symlink(outside, original, "junction");
    expect(() => getProjectRoot(id, db)).toThrow("moved or changed");
  } finally {
    db.close();
  }
});
