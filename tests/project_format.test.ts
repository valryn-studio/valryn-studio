import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectJsonSchemas, projectSchema, shotSchema, sidecarSchema } from "../src/server/project-fs/format";
import { projectPathResolver, resolveNewProjectPath, resolveNewProjectPathSync, resolveProjectPath } from "../src/server/project-fs/paths";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("folder JSON keeps identity, selections, and visible prompt on round-trip", () => {
  const project = {
    format: 1,
    id: crypto.randomUUID(),
    name: "龙虎斗",
    aspect_ratio: "16:9",
    video_quality: "768p",
    image_quality: "1080p",
    style_preset: "cinematic",
  };
  const shot = {
    id: crypto.randomUUID(),
    duration_s: 8,
    description: "母亲喂奶",
    conditioning: { mode: "start_end", start: "storyboards/opening-01.png", end: "storyboards/closing-01.png" },
    pinned_take: "takes/take-03.mp4",
    video_prompt: '母亲说："这讨债鬼。"\n保持固定镜头。',
  };
  expect(projectSchema.parse(JSON.parse(JSON.stringify(project)))).toEqual(project);
  expect(shotSchema.parse(JSON.parse(JSON.stringify(shot)))).toEqual(shot);
  expect(Object.keys(projectJsonSchemas()).sort()).toEqual([
    "character",
    "cut",
    "location",
    "object",
    "project",
    "scene",
    "shot",
    "sidecar",
  ]);
});

test("sidecar rejects a reference path that escapes the project", () => {
  const sidecar = {
    id: crypto.randomUUID(),
    kind: "video",
    role: "take",
    created_at: new Date().toISOString(),
    origin: "valryn",
    references: [{ path: "../secret.png", sha256: "a".repeat(64) }],
  };
  expect(sidecarSchema.safeParse(sidecar).success).toBe(false);
});

test.skipIf(process.platform !== "win32")("path resolver refuses junction escapes and traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-project-path-"));
  const outside = await mkdtemp(join(tmpdir(), "valryn-project-outside-"));
  roots.push(root, outside);
  await mkdir(join(root, "scenes"));
  await writeFile(join(outside, "secret.json"), "{}");
  await symlink(outside, join(root, "scenes", "escape"), "junction");

  await expect(resolveProjectPath(root, "scenes/escape/secret.json")).rejects.toThrow("leaves project");
  await expect(resolveNewProjectPath(root, "scenes/escape/new.json")).rejects.toThrow("leaves project");
  // A link whose target is gone would be followed the moment something is written there.
  const gone = join(outside, "gone");
  await mkdir(gone);
  await symlink(gone, join(root, "scenes", "dangling"), "junction");
  await rm(gone, { recursive: true });
  await expect(resolveNewProjectPath(root, "scenes/dangling/new.json")).rejects.toThrow("leaves project");
  expect(() => resolveNewProjectPathSync(root, "scenes/dangling/new.json")).toThrow("leaves project");
  expect(await resolveNewProjectPath(root, "scenes/not-yet/new.json")).toContain("not-yet");
  const many = projectPathResolver(root);
  await expect(many("scenes/escape/secret.json")).rejects.toThrow("leaves project");
  await expect(many("../outside/secret.json")).rejects.toThrow("traversal");
  await expect(resolveProjectPath(root, "../outside/secret.json")).rejects.toThrow("traversal");
});

test("path resolver refuses a root path replaced by a junction", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-root-path-"));
  roots.push(parent);
  const root = join(parent, "project");
  const outside = join(parent, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, "secret.json"), "{}");
  await rm(root, { recursive: true });
  await symlink(outside, root, "junction");
  await expect(resolveProjectPath(root, "secret.json")).rejects.toThrow("moved or changed");
  await expect(projectPathResolver(root)("secret.json")).rejects.toThrow("moved or changed");
  await expect(resolveNewProjectPath(root, "new.json")).rejects.toThrow("moved or changed");
});

test("path resolver refuses a colon, which names a drive or an alternate data stream", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-project-colon-"));
  roots.push(root);
  await writeFile(join(root, "project.json"), "{}");
  await expect(resolveNewProjectPath(root, "project.json:hidden")).rejects.toThrow("relative to the project");
  await expect(resolveProjectPath(root, "media/a:b.png")).rejects.toThrow("relative to the project");
});
