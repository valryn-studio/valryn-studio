import { afterEach, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import {
  describeRegisteredProject,
  openFilmProject,
  registeredRoot,
  unregisterFilmProject,
  validateRegisteredProject,
} from "../src/server/ops/lib/projects";
import { DEFAULT_PROJECT_BUDGET_USD, getBudget, setBudget } from "../src/server/queue/budget";
import { importAsset } from "../src/server/ops/lib/import";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "valryn-project-ops-"));
  roots.push(parent);
  const root = join(parent, "film");
  const outside = join(parent, "outside");
  await mkdir(root);
  await mkdir(outside);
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
  db.exec(getSchemaSql());
  db.prepare(`INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, ?, ?)`).run(
    id,
    root,
    "Film",
    new Date().toISOString(),
  );
  return { parent, root, outside, id, db };
}

test("ops resolve only the registered project root and read its content", async () => {
  const { root, id, db } = await fixture();
  try {
    expect(await registeredRoot(id, db)).toBe(root);
    expect(await registeredRoot(root, db)).toBe(root);
    expect((await describeRegisteredProject(id, db)).project?.name).toBe("Film");
    expect(await validateRegisteredProject({ root, id }, db)).toEqual({ valid: true, issues: [], shared_ids: [] });
  } finally {
    db.close();
  }
});

test("project summary stays compact and scoped reads reject unknown entities", async () => {
  const { root, id, db } = await fixture();
  try {
    const scene = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const [index, sceneId] of [scene, other].entries()) {
      const folder = join(root, "scenes", `0${index + 1}-scene`);
      await mkdir(join(folder, "shots"), { recursive: true });
      await writeFile(
        join(folder, "scene.json"),
        JSON.stringify({ id: sceneId, name: `Scene ${index}`, description: "Long prose ".repeat(2000) }),
      );
      for (let n = 0; n < 20; n++) {
        const shot = join(folder, "shots", `${String(n + 1).padStart(2, "0")}-shot`);
        await mkdir(shot);
        await writeFile(
          join(shot, "shot.json"),
          JSON.stringify({ id: crypto.randomUUID(), duration_s: 5, video_prompt: "Long prose ".repeat(2000) }),
        );
      }
    }
    const summary = await describeRegisteredProject(id, db);
    expect(JSON.stringify(summary).length).toBeLessThan(4000);
    const scoped = await describeRegisteredProject(id, db, { scene });
    expect(scoped.scenes!.map((entry: any) => entry.id)).toEqual([scene]);
    // No shot has a storyboard, conditioning or take yet; every one has a prompt.
    expect(summary.scenes![0].missing).toEqual({ storyboard: 20, conditioning: 20, take: 20 });
    expect(scoped.scenes![0].missing.take).toHaveLength(20);
    expect(scoped.scenes![0].missing.take[0]).toMatchObject({ folder: "01-shot" });
    expect(scoped.scenes![0].missing).not.toHaveProperty("video_prompt");
    expect(scoped.shots!.length).toBe(20);
    const first = await describeRegisteredProject(id, db, { detail: "full", sections: ["shots"], shot_fields: ["duration_s"], limit: 3 });
    expect(first.shots).toHaveLength(3);
    expect(first.pagination.shots).toEqual({ total: 40, offset: 0, limit: 3, next_offset: 3 });
    expect(JSON.stringify(first).length).toBeLessThan(1000);
    expect(first.shots![0]).not.toHaveProperty("video_prompt");
    // Shots asked for in the summary are every shot, paged, not an empty answer.
    const brief = await describeRegisteredProject(id, db, { sections: ["shots"], shot_fields: ["duration_s"], limit: 5 });
    expect(brief.shots).toHaveLength(5);
    expect(brief.pagination.shots).toMatchObject({ total: 40, next_offset: 5 });
    const second = await describeRegisteredProject(id, db, { detail: "full", sections: ["shots"], offsets: { shots: 3 }, limit: 3 });
    expect(second.shots![0].id).not.toBe(first.shots![0].id);
    expect(second.scenes).toBeUndefined();
    // Paging one collection leaves the others on their first page.
    const mixed = await describeRegisteredProject(id, db, {
      detail: "full",
      sections: ["scenes", "shots"],
      offsets: { shots: 20 },
      limit: 3,
    });
    expect(mixed.pagination).toMatchObject({ scenes: { offset: 0 }, shots: { offset: 20, next_offset: 23 } });
    expect(mixed.scenes).toHaveLength(2);
    // Full detail defaults to a smaller page and never repeats the project id or the JSON copy of intent.
    const full = await describeRegisteredProject(id, db, { detail: "full" });
    expect(full.pagination.shots).toMatchObject({ limit: 10, next_offset: 10 });
    expect(JSON.stringify(full)).not.toMatch(/"project_id"|"intent_json"/);
    await expect(describeRegisteredProject(id, db, { offsets: { bogus: 1 } as any })).rejects.toThrow("Unknown collection");
    await expect(describeRegisteredProject(id, db, { scene: "foreign" })).rejects.toThrow("not found");
    await expect(describeRegisteredProject(id, db, { asset: "foreign" })).rejects.toThrow("not found");
  } finally {
    db.close();
  }
});

test("ops refuse traversal, absolute outsiders, and a symlink to an unregistered folder", async () => {
  const { parent, root, outside, db } = await fixture();
  try {
    const link = join(parent, "link");
    await symlink(outside, link, "junction");
    for (const candidate of ["../outside", "..\\outside", outside, `${root}/../outside`, link, "\\\\server\\share\\film"]) {
      await expect(registeredRoot(candidate, db)).rejects.toThrow();
    }
  } finally {
    db.close();
  }
});

test("ops refuse a registered path replaced by a junction", async () => {
  const { root, outside, id, db } = await fixture();
  try {
    await rm(root, { recursive: true });
    await symlink(outside, root, "junction");
    await expect(registeredRoot(id, db)).rejects.toThrow("moved or changed");
  } finally {
    db.close();
  }
});

test("open_project registers a valid folder and refuses an invalid folder", async () => {
  const { root, outside, id, db } = await fixture();
  try {
    db.prepare("DELETE FROM project_roots WHERE project_id = ?").run(id);
    expect(await openFilmProject(root, db)).toMatchObject({ opened: true, project_id: id });
    expect(await openFilmProject(outside, db)).toMatchObject({ opened: false });
  } finally {
    db.close();
  }
});

test("describe_project reports each shot the way it renders", async () => {
  const { root, id, db } = await fixture();
  try {
    const shots = join(root, "scenes", "01-scene", "shots");
    await mkdir(join(shots, "01-framed", "storyboards"), { recursive: true });
    await mkdir(join(shots, "02-cast"), { recursive: true });
    await mkdir(join(shots, "03-prompt"), { recursive: true });
    await writeFile(join(root, "scenes", "01-scene", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Scene" }));
    await writeFile(join(shots, "01-framed", "storyboards", "opening-01.png"), "frame");
    const shot = (fields: object) => JSON.stringify({ id: crypto.randomUUID(), duration_s: 5, action: "x", ...fields });
    await writeFile(join(shots, "01-framed", "shot.json"), shot({ conditioning: { mode: "start", start: "storyboards/opening-01.png" } }));
    await writeFile(join(shots, "02-cast", "shot.json"), shot({ cast: { characters: ["Hero"], locations: [], objects: [] } }));
    await writeFile(
      join(shots, "03-prompt", "shot.json"),
      shot({ cast: { characters: ["Hero"], locations: [], objects: [] }, generator: "frames" }),
    );
    const described = await describeRegisteredProject(id, db, { detail: "full", shot_fields: ["mode"] });
    expect(described.shots.map((item: any) => item.mode)).toEqual(["I2VA", "Ref2VA", "T2VA"]);
  } finally {
    db.close();
  }
});

test("removing a project waits for a pending provider cancel, and takes its budget with it", async () => {
  const { root, id, db } = await fixture();
  try {
    setBudget(db, id, 10);
    const later = new Date(Date.now() + 1000).toISOString();
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, created_at, started_at)
      VALUES ('paid', ?, 'image_generate', 'done', '{"routing":{"provider":"fal"}}', 4, ?, ?)`,
    ).run(id, later, later);
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, remote_id, created_at)
      VALUES ('stopping', ?, 'image_generate', 'canceled', '{"routing":{"provider":"fal"}}', 'req-9', ?)`,
    ).run(id, later);
    await expect(unregisterFilmProject({ id, root }, db)).rejects.toThrow(/still being stopped/);

    // Recovery confirmed the cancel.
    db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = 'stopping'").run();
    await unregisterFilmProject({ id, root }, db);
    expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
    expect(getBudget(db, id)).toMatchObject({ budget_usd: null, known_spent_usd: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'project_budget:%'").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("an asset is imported from another project with its sidecars and voice, and never over one already here", async () => {
  const from = await fixture();
  const to = await fixture();
  from.db.close();
  const db = to.db;
  try {
    db.prepare(`INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, ?, ?)`).run(
      from.id,
      from.root,
      "Series 1",
      new Date().toISOString(),
    );
    const mother = crypto.randomUUID();
    const sidecar = (kind: string, role: string, extra = {}) =>
      JSON.stringify({ id: crypto.randomUUID(), kind, role, origin: "valryn", created_at: new Date().toISOString(), ...extra });
    await mkdir(join(from.root, "characters", "mother", "images"), { recursive: true });
    await mkdir(join(from.root, "voices"));
    await writeFile(join(from.root, "characters", "mother", "images", "sheet-01.png"), "png");
    await writeFile(
      join(from.root, "characters", "mother", "images", "sheet-01.json"),
      sidecar("image", "sheet", { prompt: "A woman of sixty.", model: "qwen-image" }),
    );
    await writeFile(join(from.root, "voices", "voice-01.wav"), "wav");
    await writeFile(join(from.root, "voices", "voice-01.json"), sidecar("audio", "voice", { prompt: "The river froze that winter." }));
    const character = {
      id: mother,
      name: "Mother",
      description: "Sixty.",
      favorite: "images/sheet-01.png",
      qwen_voice: { reference_audio: "voices/voice-01.wav", reference_text: "The river froze that winter." },
    };
    await writeFile(join(from.root, "characters", "mother", "character.json"), JSON.stringify(character));
    // The destination already has a voice file of that name, which the copy must not replace.
    await mkdir(join(to.root, "voices"));
    await writeFile(join(to.root, "voices", "voice-01.wav"), "another voice");

    const made = await importAsset({ root: to.root, id: to.id }, { from_project: from.id, asset: "Mother" }, db);
    expect(made).toEqual({
      asset: { id: mother, name: "Mother", kind: "character", folder: "characters/mother" },
      voice: "voices/voice-01-2.wav",
      files: 5,
    });
    const read = (root: string, ...parts: string[]) => readFile(join(root, ...parts), "utf8");
    expect(await read(to.root, "voices", "voice-01.wav")).toBe("another voice");
    expect(await read(to.root, "voices", "voice-01-2.wav")).toBe("wav");
    // The still's sidecar arrives byte for byte: the record of how it was made.
    expect(await read(to.root, "characters", "mother", "images", "sheet-01.json")).toBe(
      await read(from.root, "characters", "mother", "images", "sheet-01.json"),
    );
    expect(JSON.parse(await read(to.root, "characters", "mother", "character.json"))).toEqual({
      ...character,
      qwen_voice: { ...character.qwen_voice, reference_audio: "voices/voice-01-2.wav" },
      imported_from: { project_id: from.id, project: "Film", path: "characters/mother" },
    });
    expect(JSON.parse(await read(to.root, "voices", "voice-01-2.json"))).toMatchObject({
      prompt: "The river froze that winter.",
      imported_from: { project_id: from.id, path: "voices/voice-01.wav" },
    });
    expect(JSON.parse(await read(from.root, "characters", "mother", "character.json"))).toEqual(character);
    expect((await describeRegisteredProject(to.id, db)).assets!.map((asset: any) => asset.name)).toEqual(["Mother"]);

    await expect(importAsset({ root: to.root, id: to.id }, { from_project: from.id, asset: mother }, db)).rejects.toThrow(
      "already in this project",
    );
    // The voice alone is found where the character's import put it, not copied twice.
    expect(await importAsset({ root: to.root, id: to.id }, { from_project: from.id, asset: "voices/voice-01.wav" }, db)).toEqual({
      voice: { reference_audio: "voices/voice-01-2.wav", reference_text: "The river froze that winter." },
      files: 0,
      already_here: true,
    });
    await expect(importAsset({ root: to.root, id: to.id }, { from_project: from.id, asset: "Nobody" }, db)).rejects.toThrow(
      "No character, location, object or designed voice",
    );
    await expect(importAsset({ root: to.root, id: to.id }, { from_project: to.id, asset: "Mother" }, db)).rejects.toThrow("this project");
  } finally {
    db.close();
  }
});

test("a newly registered project starts with the default budget, and registering it again keeps its own", async () => {
  const { root, id, db } = await fixture();
  try {
    db.prepare("DELETE FROM project_roots WHERE project_id = ?").run(id);
    await openFilmProject(root, db);
    expect(getBudget(db, id).budget_usd).toBe(DEFAULT_PROJECT_BUDGET_USD);
    setBudget(db, id, 12);
    await openFilmProject(root, db);
    expect(getBudget(db, id).budget_usd).toBe(12);
  } finally {
    db.close();
  }
});
