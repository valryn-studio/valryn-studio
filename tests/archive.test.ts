import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Archive media: a file the agent downloaded is filed as archive-NN with a
  sidecar recording its source, and list_credits reads those records back
  for what the film shows, apart from files a take was only generated from.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
// A download another program holds open: removing it fails as Windows fails it (EBUSY).
const locked = new Set<string>();
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    default: fs,
    rm: (target: string, options?: object) =>
      [...locked].some((name) => String(target).endsWith(name))
        ? Promise.reject(Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }))
        : fs.rm(target, options as never),
  };
});
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { projectOp } = await import("./helpers/api");
const { ffmpegPath } = await import("../src/server/media/ffmpeg");
const { creditRequired } = await import("../src/server/ops/archive");

const run = promisify(execFile);
let root: string;
let projectId: string;
const locationId = crypto.randomUUID();

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-archive-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Archive Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "locations", "bund"), { recursive: true });
  await writeFile(
    join(root, "locations", "bund", "location.json"),
    JSON.stringify({ id: locationId, name: "The Bund", description: "Waterfront", reference_prompt: "", favorite: null }),
  );
  await mkdir(join(root, ".valryn", "downloads"), { recursive: true });
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

async function op(name: string, input: object) {
  const reply = await projectOp(projectId, name, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

async function download(name: string, format: "jpeg" | "tiff" = "jpeg") {
  await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 120, g: 100, b: 80 } } })
    .toFormat(format)
    .toFile(join(root, ".valryn", "downloads", name));
  return `.valryn/downloads/${name}`;
}

const source = {
  url: "https://www.loc.gov/item/2017000001/",
  title: "Nanking Road",
  author: "Unknown photographer",
  license: "No known restrictions on publication",
  credit: "Library of Congress, Prints & Photographs Division",
};

test("import_media files a download as archive-NN with its source, converting a TIFF and removing the download", async () => {
  const imported = await op("import_media", { path: await download("nanking.jpg"), source });
  expect(imported).toMatchObject({ status: 200, body: { path: "unassigned/images/archive-01.jpg", kind: "image", converted: false } });
  const sidecar = JSON.parse(await readFile(join(root, "unassigned", "images", "archive-01.json"), "utf8"));
  expect(sidecar).toMatchObject({
    role: "archive",
    origin: "imported",
    kind: "image",
    source: { ...source, retrieved_at: expect.any(String) },
  });
  expect(existsSync(join(root, ".valryn", "downloads", "nanking.jpg"))).toBe(false);

  // A TIFF becomes a JPEG; an owner files it with that asset for a reference still; only the url is required.
  const tiff = await op("import_media", {
    path: await download("bund.tif", "tiff"),
    owner: locationId,
    source: { url: "https://commons.wikimedia.org/wiki/File:Bund.tif" },
  });
  expect(tiff.body).toMatchObject({ path: "locations/bund/images/archive-01.jpg", converted: true });
  expect((await sharp(join(root, "locations", "bund", "images", "archive-01.jpg")).metadata()).format).toBe("jpeg");
  expect(await readdir(join(root, ".valryn", "downloads"))).toEqual([]);
});

test("import_media keeps an import whose download is locked, with a warning, and takes an owner by folder or name", async () => {
  locked.add("held.jpg");
  const held = await op("import_media", { path: await download("held.jpg"), owner: "The Bund", source });
  locked.clear();
  expect(held).toMatchObject({
    status: 200,
    body: { path: "locations/bund/images/archive-01.jpg", warnings: [expect.stringContaining("could not be removed (EBUSY)")] },
  });
  expect(existsSync(join(root, "locations", "bund", "images", "archive-01.json"))).toBe(true);
  const byFolder = await op("import_media", { path: await download("folder.jpg"), owner: "bund", source });
  expect(byFolder.body).toMatchObject({ path: "locations/bund/images/archive-02.jpg" });
  expect(byFolder.body).not.toHaveProperty("warnings");
});

test("import_media refuses a file outside the downloads folder, an unknown owner, an unreadable file and a non-web source", async () => {
  await writeFile(join(root, "unassigned", "images", "loose.jpg"), "x").catch(async () => {
    await mkdir(join(root, "unassigned", "images"), { recursive: true });
    await writeFile(join(root, "unassigned", "images", "loose.jpg"), "x");
  });
  expect((await op("import_media", { path: "unassigned/images/loose.jpg", source })).body.error).toContain(".valryn/downloads/");
  expect((await op("import_media", { path: await download("a.jpg"), owner: crypto.randomUUID(), source })).status).toBe(404);
  await writeFile(join(root, ".valryn", "downloads", "fake.jpg"), "not an image");
  expect((await op("import_media", { path: ".valryn/downloads/fake.jpg", source })).body.error).toContain("not a readable image");
  await writeFile(join(root, ".valryn", "downloads", "notes.pdf"), "%PDF");
  expect((await op("import_media", { path: ".valryn/downloads/notes.pdf", source })).body.error).toContain("does not take .pdf");
  expect((await op("import_media", { path: await download("b.jpg"), source: { url: "file:///C:/photo.jpg" } })).status).toBe(400);
  // Nothing refused was filed.
  expect(existsSync(join(root, "unassigned", "images", "archive-01.jpg"))).toBe(false);
});

test("list_credits credits what the film shows, through a motion graphic too, and not what a take was only made from", async () => {
  await op("import_media", { path: await download("still.jpg"), source });
  await op("import_media", {
    path: await download("reference.jpg"),
    source: { url: "https://www.pexels.com/photo/1/", license: "Pexels License" },
  });
  await op("import_media", {
    path: await download("moved.jpg"),
    source: { url: "https://commons.wikimedia.org/wiki/File:Moved.jpg", title: "Moved", author: "A. Person", license: "CC BY-SA 4.0" },
  });
  const [still, reference, moved] = ["archive-01.jpg", "archive-02.jpg", "archive-03.jpg"].map((name) => `unassigned/images/${name}`);
  const clip = async (relative: string, sidecar: object) => {
    await mkdir(join(root, ...relative.split("/").slice(0, -1)), { recursive: true });
    await run(ffmpegPath(), [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x36:d=1",
      ...(relative.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : []),
      join(root, ...relative.split("/")),
    ]);
    await writeFile(
      join(root, ...relative.replace(/\.[^.]+$/, ".json").split("/")),
      JSON.stringify({ id: crypto.randomUUID(), kind: "video", created_at: new Date().toISOString(), origin: "valryn", ...sidecar }),
    );
  };
  const sha256 = "a".repeat(64);
  // A photo-move overlay that read `moved`, and a generated clip made from `reference`.
  await clip("cut/overlays/motion-01.webm", {
    role: "motion",
    model: "hyperframes",
    references: [
      { path: "cut/motion/move/index.html", sha256 },
      { path: moved, sha256 },
    ],
  });
  await clip("unassigned/videos/gen-01.mp4", { role: "take", model: "minimax-h3", references: [{ path: reference, sha256 }] });
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { title: "Shanghai", duration_s: 2 },
        { image: still, duration_s: 4 },
      ],
      layers: {
        overlay: [{ id: crypto.randomUUID(), path: "unassigned/videos/gen-01.mp4", start_s: 1 }],
        graphics: [{ id: crypto.randomUUID(), path: "cut/overlays/motion-01.webm", start_s: 3 }],
      },
      cues: [],
    }),
  );

  const credits = await op("list_credits", {});
  expect(credits.status).toBe(200);
  expect(
    credits.body.credits.map((entry: { path: string; first_s: number; via: string | null; credit_required: boolean | null }) => [
      entry.path,
      entry.first_s,
      entry.via,
      entry.credit_required,
    ]),
  ).toEqual([
    [still, 2, null, false],
    [moved, 3, "cut/overlays/motion-01.webm", true],
  ]);
  expect(credits.body.lines).toEqual([
    "Library of Congress, Prints & Photographs Division (No known restrictions on publication)",
    '"Moved", A. Person (CC BY-SA 4.0)',
  ]);
  // The Library of Congress's "No known restrictions" asks for no credit; every licence here is known.
  expect(credits.body.license_unknown).toEqual([]);
  expect(credits.body.references_only).toEqual([
    { path: reference, used_by: ["unassigned/videos/gen-01.mp4"], source: expect.objectContaining({ license: "Pexels License" }) },
  ]);
});

test("credit_required reads the licence names archives and stock sites use", () => {
  expect(creditRequired(undefined)).toBeNull();
  for (const free of [
    "Public domain",
    "CC0 1.0",
    "Public Domain Mark 1.0",
    "No known copyright restrictions",
    "Pexels License",
    "Pixabay Content License",
    "Unsplash License",
  ])
    expect(creditRequired(free), free).toBe(false);
  for (const credited of ["CC BY 4.0", "CC BY-SA 3.0", "Creative Commons Attribution 2.0"])
    expect(creditRequired(credited), credited).toBe(true);
  expect(creditRequired("All rights reserved")).toBeNull();
});

test("send_feedback appends the agent's report, with its project, kind and ops, to the feedback file outside the project", async () => {
  const { feedbackDir } = await import("../src/server/ops/feedback");
  const file = join(feedbackDir(), "feedback.md");
  const before = await readFile(file, "utf8").catch(() => "");
  const sent = await op("send_feedback", {
    kind: "missing",
    text: "No way to draw a route on a map.\nI would have animated an SVG path.",
    ops: ["search_motion_catalog"],
  });
  expect(sent).toMatchObject({ status: 200, body: { recorded: true } });
  const added = (await readFile(file, "utf8")).slice(before.length);
  expect(added).toContain(`· missing · Archive Film (${projectId})`);
  expect(added).toContain("Ops: `search_motion_catalog`");
  expect(added).toContain("No way to draw a route on a map.\nI would have animated an SVG path.");
  // Nothing is written into the project, and an unknown kind or empty text is refused.
  expect(existsSync(join(root, "feedback.md"))).toBe(false);
  expect((await op("send_feedback", { kind: "rant", text: "x" })).status).toBe(400);
  expect((await op("send_feedback", { kind: "bug", text: "   " })).status).toBe(400);
});
