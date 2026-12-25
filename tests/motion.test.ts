import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Motion graphics: the vendored catalog searched offline, items copied into
  a composition without overwriting, compositions refused when they would
  reach the network or leave the project, and a real HyperFrames render of a
  catalog lower third landing as a transparent overlay, made once.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { searchCatalog, catalog } = await import("../src/server/motion/catalog");
const { scanComposition, stagedText, renderIsStale } = await import("../src/server/motion/composition");
const { getQueueWorker } = await import("../src/server/queue/worker");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-motion-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Motion Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  getQueueWorker().stopPolling();
  // A canceled render's process may still be closing; the worker lets go of it before the database closes.
  // The work runs on the lane workers, so the wait is for every lane, not the parent's own flag.
  await getQueueWorker().whenIdle();
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** An op through /api/ops, answered as its result, or `{ error }` when refused. */
async function op(name: string, input: object) {
  const reply = await projectOp(projectId, name, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

test("the catalog is searched offline, most words matched first, and items that need the network are left out", async () => {
  const thirds = searchCatalog({ query: "lower third" });
  expect(thirds.length).toBeGreaterThan(3);
  expect(thirds.every((item) => item.offline)).toBe(true);
  // Vendoring leaves every item offline today; one that needed the network would be left out.
  const networked = catalog().find((item) => item.name === thirds[0].name)!;
  networked.offline = false;
  try {
    expect(searchCatalog({ query: "lower third" }).map((item) => item.name)).not.toContain(networked.name);
  } finally {
    networked.offline = true;
  }
  // A word nothing matches no longer empties the search; items matching more words still lead.
  const loose = searchCatalog({ query: "lower third zzzz-nothing" });
  expect(loose.slice(0, thirds.length).map((item) => item.name)).toEqual(thirds.map((item) => item.name));
  expect(loose[0].matched).toEqual(["lower", "third"]);
  expect(searchCatalog({ query: "zzzz-nothing" })).toEqual([]);
  const mixed = searchCatalog({ query: "clean bar grain" });
  expect(mixed[0]).toMatchObject({ name: "lt-clean-bar", matched: ["clean", "bar"] });
  expect(mixed.map((item) => item.name)).toContain("grain-overlay");
  const counts = mixed.map((item) => item.matched.length);
  expect(counts).toEqual([...counts].sort((a, b) => b - a));
  // A plural finds the singular.
  expect(searchCatalog({ query: "titlecards" }).map((item) => item.name)).toContain("titlecard-calm");
  const found = await op("search_motion_catalog", { query: "clean bar" });
  expect(found.body.items[0]).toMatchObject({ name: "lt-clean-bar", type: "block", width: 1920, height: 1080, matched: ["clean", "bar"] });
  expect(found.body.items[0].snippet).toContain('data-composition-src="compositions/lt-clean-bar.html"');
});

test("the registry's jobs, family and profile filter the catalog, and facets count their values among the matches", async () => {
  const orienting = searchCatalog({ job: "ORIENT" });
  expect(orienting.length).toBeGreaterThan(0);
  expect(orienting.every((item) => item.jobs.includes("orient"))).toBe(true);
  expect(orienting.map((item) => item.name)).toContain("titlecard-calm");
  expect(searchCatalog({ profile: "calm" }).every((item) => item.profile === "calm")).toBe(true);
  expect(searchCatalog({ family: "typography" }).every((item) => item.family === "typography")).toBe(true);
  const all = await op("search_motion_catalog", { limit: 2 });
  expect(all.body.items).toHaveLength(2);
  expect(all.body.matches).toBe(all.body.total);
  expect(all.body.facets.jobs.orient).toBe(orienting.length);
  expect(Object.keys(all.body.facets.profiles)).toContain("calm");
  const narrowed = await op("search_motion_catalog", { job: "orient" });
  expect(narrowed.body.matches).toBe(orienting.length);
  expect(narrowed.body.items[0]).toHaveProperty("profile");
});

test("preview_motion_catalog lays three moments of each item, or its poster, on one contact sheet the agent can open", async () => {
  // An item with a preview strip, one with only a poster (if any is left), and one with neither, as the catalog has them.
  const offline = catalog().filter((item) => item.offline);
  const strip = offline.find((item) => item.strip)!;
  const poster = offline.find((item) => !item.strip && item.poster);
  const bare = offline.find((item) => !item.strip && !item.poster)!;
  const sheet = await op("preview_motion_catalog", { items: [strip.name, ...(poster ? [poster.name] : []), bare.name] });
  expect(sheet.status).toBe(200);
  expect(sheet.body.cells).toEqual([
    { name: strip.name, title: strip.title, frames: 3 },
    ...(poster ? [{ name: poster.name, title: poster.title, frames: 1 }] : []),
  ]);
  expect(sheet.body.without_poster).toEqual([bare.name]);
  expect(sheet.body.path).toMatch(/^\.valryn\/previews\/.+\/catalog-sheet\.jpg$/);
  const { default: sharp } = await import("sharp");
  const image = await sharp(join(root, ...sheet.body.path.split("/"))).metadata();
  expect({ width: image.width, height: image.height, format: image.format }).toEqual({
    width: sheet.body.width,
    height: sheet.body.height,
    format: "jpeg",
  });
  expect(sheet.body.width).toBeGreaterThanOrEqual(720);
  const none = await op("preview_motion_catalog", { items: [bare.name] });
  expect(none.body).toMatchObject({ path: null, cells: [], without_poster: [bare.name] });
  // Unknown items and items that need the network (none today, so one is marked so here) are refused by name.
  const networked = offline.find((item) => item.name !== strip.name)!;
  networked.offline = false;
  try {
    const refused = await op("preview_motion_catalog", { items: [strip.name, "no-such-item", networked.name] });
    expect(refused.status).toBe(404);
    expect(refused.body.error).toContain(`no-such-item, ${networked.name}`);
  } finally {
    networked.offline = true;
  }
});

test("add_motion_item copies into a composition folder, never over a file, and only where compositions live", async () => {
  const added = await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  expect(added.body).toMatchObject({ index_created: true, wired: true, copied: ["cut/motion/name-card/compositions/lt-clean-bar.html"] });
  const index = await readFile(join(root, "cut", "motion", "name-card", "index.html"), "utf8");
  // At the project's frame size, with the block wired in and GSAP from the install.
  expect(index).toMatch(/data-width="\d+" data-height="768"/);
  expect(index).toContain('data-composition-src="compositions/lt-clean-bar.html"');
  expect(index).toContain("/_valryn/gsap.min.js");
  // The 1920x1080 block is scaled whole into the 1344x768 frame and centred.
  expect(index).toContain("left: 0px; top: 6px; width: 1920px; height: 1080px; transform: scale(0.7)");
  const again = await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  expect(again).toMatchObject({ status: 409, body: { error: expect.stringContaining("already exists") } });
  for (const composition of ["../outside", "cut/motion/../../x", "scenes/a/motion/x", "cut/motion/Bad Name"]) {
    expect((await op("add_motion_item", { composition, item: "lt-clean-bar" })).status, composition).toBe(400);
  }
  expect((await op("add_motion_item", { composition: "cut/motion/x", item: "no-such-item" })).status).toBe(404);
});

test("a motion render in cut/overlays is listed and deleted like other media, and delete_motion trashes its composition", async () => {
  await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  await writeFile(join(root, "cut", "overlays", "motion-01.webm"), "render");
  await writeFile(
    join(root, "cut", "overlays", "motion-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "motion",
      origin: "valryn",
      model: "hyperframes",
      created_at: "2026-01-01T00:00:00Z",
      parent: "cut/motion/name-card",
    }),
  );
  const unused = await op("list_media", { unused: true });
  expect((unused.body as { media: { path: string }[] }).media.map((row) => row.path)).toContain("cut/overlays/motion-01.webm");

  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('render', ?, 'motion_render', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ source: "cut/motion/name-card" }));
  expect(await op("delete_motion", { composition: "cut/motion/name-card" })).toMatchObject({ status: 409 });
  db.prepare("DELETE FROM jobs WHERE id = 'render'").run();
  expect((await op("delete_motion", { composition: "cut/motion/name-card" })).body).toMatchObject({ deleted: true });
  expect(await readdir(join(root, "cut", "motion"))).toEqual([]);
  expect((await op("delete_motion", { composition: "cut/motion/name-card" })).status).toBe(404);

  expect((await op("delete_media", { media_id: "cut/overlays/motion-01.webm" })).body).toMatchObject({ deleted: true });
  expect(await readdir(join(root, "cut", "overlays"))).toEqual([]);
});

test("a composition that would reach the network or leave the project is refused before it renders", async () => {
  const folder = join(root, "cut", "motion", "bad");
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await writeFile(join(root, "unassigned", "images", "logo.png"), "png");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "index.html"),
    [
      '<html><head><script src="https://cdn.example.com/lib.js"></script>',
      '<link href="//fonts.example.org/a.css" rel="stylesheet"></head>',
      '<body><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<img src="../../../unassigned/images/logo.png"><img src="../../../../secret.png"></body></html>',
    ].join("\n"),
  );
  const scan = await scanComposition(root, "cut/motion/bad");
  expect(scan.problems.map((problem) => [problem.line, problem.message.split(":")[0]])).toEqual([
    [1, "Remote reference https"],
    [2, "Remote reference //fonts.example.org/a.css"],
    [
      4,
      "../../../../secret.png leaves the project folder. From cut/motion/bad/index.html the project root is ../../../, so a project file such as unassigned/videos/home.mp4 is ../../../unassigned/videos/home.mp4.",
    ],
  ]);
  // A path that stays inside but names no file says where it led.
  await writeFile(join(folder, "index.html"), '<html><body><video src="../../unassigned/videos/home.mp4"></video></body></html>');
  expect((await scanComposition(root, "cut/motion/bad")).problems[0].message).toBe(
    "../../unassigned/videos/home.mp4 is not a file in this project: it leads to cut/unassigned/videos/home.mp4. From cut/motion/bad/index.html the project root is ../../../, so a project file such as unassigned/videos/home.mp4 is ../../../unassigned/videos/home.mp4.",
  );
  await writeFile(
    join(folder, "index.html"),
    [
      '<html><head><script src="https://cdn.example.com/lib.js"></script>',
      '<link href="//fonts.example.org/a.css" rel="stylesheet"></head>',
      '<body><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<img src="../../../unassigned/images/logo.png"><img src="../../../../secret.png"></body></html>',
    ].join("\n"),
  );
  expect(scan.external.map((file) => file.path)).toEqual(["unassigned/images/logo.png"]);
  const refused = await op("render_motion", { composition: "cut/motion/bad", target: "overlay" });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain("run check_motion");
  const checked = await op("check_motion", { composition: "cut/motion/bad" });
  expect(checked.body).toMatchObject({ ok: false, reads_from_project: ["unassigned/images/logo.png"] });
  // Lint findings name their file once, project-relative, never with the absolute path appended.
  expect(checked.body.lint.length).toBeGreaterThan(0);
  for (const finding of checked.body.lint) expect(finding.file).toBe("cut/motion/bad/index.html");
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
}, 30_000);

test("the lint finishes on large nested loops, and one stopped at its limit says so", async () => {
  const folder = join(root, "cut", "motion", "particles");
  await mkdir(folder, { recursive: true });
  const step = "const a = i * 0.5 + f; const b = Math.sin(a + k) * 2; path.push([a, b, a * b, i + f + k]);";
  await writeFile(
    join(folder, "index.html"),
    [
      '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><script src="/_valryn/gsap.min.js"></script></head><body>',
      '<div id="root" data-composition-id="main" data-start="0" data-duration="8" data-width="1280" data-height="720"><div id="t">Hi</div></div>',
      `<script>const path = []; for (let i = 0; i < 400; i++) { for (let f = 0; f < 400; f++) { for (let k = 0; k < 400; k++) { ${step} } } }`,
      'window.__timelines = window.__timelines || {}; const tl = gsap.timeline({ paused: true }); tl.to("#t", { x: 10, duration: 1 }, 0); window.__timelines["main"] = tl;</script>',
      "</body></html>",
    ].join("\n"),
  );
  const checked = (await op("check_motion", { composition: "cut/motion/particles" })).body;
  expect(checked).toMatchObject({ ok: true, problems: [], lint: [] });
  expect(checked.lint_failure).toBeUndefined();
  const { lintComposition } = await import("../src/server/motion/lint");
  const stopped = await lintComposition(folder, undefined, { memoryMb: 512, timeMs: 1 });
  expect(stopped).toMatchObject({ results: [], failure: expect.stringMatching(/stopped at its limit of 0\.001 seconds/) });
}, 60_000);

test("markup before the root does not hide the root from the lint", async () => {
  const folder = join(root, "cut", "motion", "before-root");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "index.html"),
    [
      '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><script src="/_valryn/gsap.min.js"></script></head><body>',
      '<div class="filters"><svg><filter id="ink"/></svg></div>',
      '<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="1280" data-height="720"><div id="t">Hi</div></div>',
      '<script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>',
      "</body></html>",
    ].join("\n"),
  );
  const checked = (await op("check_motion", { composition: "cut/motion/before-root" })).body;
  expect(checked.lint.filter((finding: any) => finding.code.startsWith("root_missing_"))).toEqual([]);
}, 30_000);

test("a card names a shot's current take, and every way of writing a path is staged", async () => {
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 3, description: "a" }));
  const take = async (name: string, made: string, model?: string) => {
    await writeFile(join(shot, "takes", `${name}.mp4`), name);
    await writeFile(
      join(shot, "takes", `${name}.json`),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "video",
        role: "take",
        origin: "valryn",
        created_at: made,
        references: [],
        ...(model ? { model } : {}),
      }),
    );
  };
  const card = "scenes/01-intro/shots/01-a/motion/card";
  await mkdir(join(root, ...card.split("/")), { recursive: true });
  const html =
    '<html><body><video src="../../takes/current"></video><video src="../../../../../../scenes/01-intro/shots/01-a/takes/current.mp4"></video>' +
    '<img src="../../../../../../unassigned/images/logo.png?v=2"><script>const photo = "../../../../../../unassigned/images/logo.png?v=2";</script></body></html>';
  await writeFile(join(root, ...card.split("/"), "index.html"), html);
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await writeFile(join(root, "unassigned", "images", "logo.png"), "png");
  // A shot without a take has nothing for the card to play.
  expect((await scanComposition(root, card)).problems[0].message).toContain(
    "the current take of scenes/01-intro/shots/01-a, which has none",
  );

  await take("take-01", "2026-01-01T00:00:00Z");
  const first = await scanComposition(root, card);
  expect(first.problems).toEqual([]);
  expect(first.external.map((file) => file.path).sort()).toEqual([
    "scenes/01-intro/shots/01-a/takes/take-01.mp4",
    "unassigned/images/logo.png",
  ]);
  const staged = (file: string) => (file.startsWith(`${card}/`) ? file.slice(card.length + 1) : `_project/${file}`);
  expect(stagedText(html, `${card}/index.html`, first, staged)).toBe(
    '<html><body><video src="_project/scenes/01-intro/shots/01-a/takes/take-01.mp4"></video><video src="_project/scenes/01-intro/shots/01-a/takes/take-01.mp4"></video>' +
      '<img src="_project/unassigned/images/logo.png?v=2"><script>const photo = "_project/unassigned/images/logo.png?v=2";</script></body></html>',
  );
  const made = { references: [...first.files, ...first.external] };
  expect(renderIsStale(made, first)).toBe(false);

  // The card's own render becomes the shot's current take, but the card never plays itself.
  await take("take-02", "2026-01-02T00:00:00Z", "hyperframes");
  expect(renderIsStale(made, await scanComposition(root, card))).toBe(false);
  await take("take-03", "2026-01-03T00:00:00Z");
  const now = await scanComposition(root, card);
  expect(now.external[0].path).toBe("scenes/01-intro/shots/01-a/takes/take-03.mp4");
  expect(renderIsStale(made, now)).toBe(true);
  expect(renderIsStale({ references: [] }, now)).toBeNull();
  // A pinned take is the current one.
  const file = JSON.parse(await readFile(join(shot, "shot.json"), "utf8"));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ ...file, pinned_take: "takes/take-01.mp4" }));
  expect(renderIsStale(made, await scanComposition(root, card))).toBe(false);
});

async function settle(id: string) {
  for (let tries = 0; tries < 600; tries++) {
    await getQueueWorker().tick();
    const row = db.prepare("SELECT status, error, output_path, result_json FROM jobs WHERE id = ?").get(id) as {
      status: string;
      error: string | null;
      output_path: string | null;
      result_json: string | null;
    };
    if (["done", "failed", "canceled"].includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Job ${id} did not finish.`);
}

test("a catalog lower third renders offline as a transparent overlay, once, recording what it read", async () => {
  await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  expect((await op("check_motion", { composition: "cut/motion/name-card" })).body).toMatchObject({ ok: true, problems: [] });
  const queued = await op("render_motion", { composition: "cut/motion/name-card", target: "overlay", quality: "draft" });
  expect(queued.body).toMatchObject({ status: "queued", estimate_usd: 0 });
  const done = await settle(queued.body.job_id);
  expect(done).toMatchObject({ status: "done", error: null, output_path: "cut/overlays/motion-01.webm" });
  const sidecar = JSON.parse(await readFile(join(root, "cut", "overlays", "motion-01.json"), "utf8"));
  expect(sidecar).toMatchObject({
    role: "motion",
    model: "hyperframes",
    parent: "cut/motion/name-card",
    has_alpha: true,
    cost: { usd: 0, basis: "measured" },
  });
  expect(sidecar.references.map((file: { path: string }) => file.path)).toEqual([
    "cut/motion/name-card/compositions/lt-clean-bar.html",
    "cut/motion/name-card/index.html",
  ]);
  // Transparent away from the bar.
  const pixel = async (x: number, y: number) =>
    (
      (await run(
        "ffmpeg",
        [
          "-v",
          "error",
          "-c:v",
          "libvpx-vp9",
          "-ss",
          "2.5",
          "-i",
          join(root, done.output_path!),
          "-frames:v",
          "1",
          "-vf",
          `crop=1:1:${x}:${y},format=rgba`,
          "-f",
          "rawvideo",
          "-",
        ],
        { encoding: "buffer" } as never,
      )) as unknown as { stdout: Buffer }
    ).stdout;
  expect((await pixel(5, 5))[3]).toBe(0);
  // The block is drawn at 1920x1080 and the 768p frame is 1344x768: it is scaled to the frame, not cropped,
  // so the bar (left 120, bottom 110 in the block) sits at the frame's lower left, opaque white.
  expect([...(await pixel(Math.round(150 * 0.7), Math.round((1080 - 160) * 0.7)))]).toEqual([255, 255, 255, 255]);
  // Unchanged, it is not made again unless asked in a second call.
  expect((await op("render_motion", { composition: "cut/motion/name-card", target: "overlay", quality: "draft" })).body).toMatchObject({
    status: "exists",
    paths: ["cut/overlays/motion-01"],
  });
  const again = await op("render_motion", { composition: "cut/motion/name-card", target: "overlay", quality: "draft", rerender: true });
  expect(again.body.status).toBe("queued");
  // Not needed here: canceled, and the worker let go of it before the database closes.
  await getQueueWorker().cancelJob(again.body.job_id);
  expect((await settle(again.body.job_id)).status).toBe("canceled");
  expect(await readdir(join(root, "cut", "overlays"))).toEqual(["motion-01.json", "motion-01.webm"]);
}, 180_000);

test("a snapshot of an unchanged composition renders its contact sheet rather than reporting a change", async () => {
  await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  const queued = await op("snapshot_motion", { composition: "cut/motion/name-card", times_s: [0.5, 2.5] });
  expect(queued.body).toMatchObject({ status: "queued" });
  const done = await settle(queued.body.job_id);
  expect(done).toMatchObject({ status: "done", error: null });
  expect(done.output_path).toMatch(/^\.valryn\/previews\/motion-[0-9a-f]{12}-\d+\.jpg$/);
  // 0.5 and 2.5 s fall on frames of a 2 fps render, so only those frames were rendered, and those times shown.
  expect(JSON.parse(done.result_json!)).toMatchObject({ times_s: [0.5, 2.5], render_fps: 2 });
}, 180_000);

test("a snapshot renders at the fewest frames a second that land on its times, else the composition's own", async () => {
  const { snapshotFps } = await import("../src/server/queue/media/motion");
  expect(snapshotFps([0, 2, 4], 24)).toBe(1);
  expect(snapshotFps([0.5, 2.5], 24)).toBe(2);
  expect(snapshotFps([0.2, 1], 24)).toBe(5);
  expect(snapshotFps([0.9], 24)).toBe(10);
  expect(snapshotFps([4.958], 24)).toBe(24);
});

test("a snapshot time at the end is the last frame, and one past the end is refused with the length", async () => {
  const { snapshotTimes } = await import("../src/server/queue/media/motion");
  expect(snapshotTimes([0, 2.5, 5], 5, 24)).toEqual([0, 2.5, 4.958]);
  expect(snapshotTimes([5.01], 5, 24)).toEqual([4.958]);
  expect(() => snapshotTimes([6], 5, 24)).toThrow("6 s is past the composition's end: it is 5 s long, and its last frame is at 4.958 s.");
});

test("Valryn's photo-move block is in the catalog, fills the frame, reads a project photo and checks clean", async () => {
  const found = await op("search_motion_catalog", { query: "archive photo ken burns" });
  expect(found.body.items[0]).toMatchObject({
    name: "photo-move",
    has_poster: true,
    poster: "/api/motion/catalog/valryn/blocks/photo-move/poster.jpg",
    width: null,
  });
  const sheet = await op("preview_motion_catalog", { items: ["photo-move"] });
  expect(sheet.body.cells).toEqual([{ name: "photo-move", title: "Photo Move (archive still)", frames: 3 }]);

  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  const { default: sharp } = await import("sharp");
  await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .jpeg()
    .toFile(join(root, "unassigned", "images", "archive-01.jpg"));
  // A photo that is not an image in the project is refused before anything is copied.
  for (const photo of ["unassigned/images/nowhere.jpg", "valryn.json"]) {
    expect((await op("add_motion_item", { composition: "cut/motion/street", item: "photo-move", photo })).status, photo).toBe(400);
  }
  expect(
    (await op("add_motion_item", { composition: "cut/motion/street", item: "lt-clean-bar", photo: "unassigned/images/archive-01.jpg" }))
      .body.error,
  ).toContain("shows no photo");
  const added = await op("add_motion_item", {
    composition: "cut/motion/street",
    item: "photo-move",
    variables: { move: "pan-left", tone: "mono" },
    photo: "unassigned/images/archive-01.jpg",
  });
  expect(added.body.copied).toEqual([
    "cut/motion/street/compositions/photo-move.html",
    "cut/motion/street/compositions/assets/photo-move-placeholder.svg",
  ]);
  const html = await readFile(join(root, "cut", "motion", "street", "compositions", "photo-move.html"), "utf8");
  // Drawn at no size of its own, it takes the project's frame size (768p here), and shows the photo, relative to its own file.
  expect(html).toMatch(/data-composition-id="photo-move" data-width="\d+" data-height="768"/);
  expect(html).toContain('src="../../../../unassigned/images/archive-01.jpg"');
  // Reading project media is Valryn's to allow: HyperFrames' lint about paths above the composition is not passed on.
  const checked = await op("check_motion", { composition: "cut/motion/street" });
  expect(checked.body).toMatchObject({ ok: true, problems: [], lint: [], reads_from_project: ["unassigned/images/archive-01.jpg"] });
  const queued = await op("snapshot_motion", { composition: "cut/motion/street", times_s: [3] });
  const done = await settle(queued.body.job_id);
  expect(done).toMatchObject({ status: "done", error: null });
  // The photo fills the frame to its corner, in black and white (tone mono): the red photo comes out grey.
  const { data, info } = await sharp(join(root, ...done.output_path!.split("/")))
    .raw()
    .toBuffer({ resolveWithObject: true });
  const corner = [data[info.width * 3 * 4 + 12], data[info.width * 3 * 4 + 13], data[info.width * 3 * 4 + 14]];
  expect(Math.max(...corner) - Math.min(...corner)).toBeLessThan(12);
  expect(corner[0]).toBeGreaterThan(40);
}, 180_000);

test("a missing project photo is still a problem check_motion reports", async () => {
  await op("add_motion_item", { composition: "cut/motion/gone", item: "photo-move" });
  const file = join(root, "cut", "motion", "gone", "compositions", "photo-move.html");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace("assets/photo-move-placeholder.svg", "../../../../unassigned/images/nowhere.jpg"),
  );
  const checked = await op("check_motion", { composition: "cut/motion/gone" });
  expect(checked.body.ok).toBe(false);
  expect(checked.body.problems[0].message).toContain("unassigned/images/nowhere.jpg");
});

test("a composition cannot reach another server on this machine while it renders", async () => {
  // A stand-in for Valryn or ComfyUI on loopback; the composition builds its address at run time, past the static check.
  const { createServer } = await import("node:http");
  const { createSocket } = await import("node:dgram");
  let hits = 0;
  // WebRTC speaks UDP, which a proxy setting alone does not stop.
  const udp = createSocket("udp4", () => hits++);
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
  const server = createServer((_request, response) => {
    hits++;
    response.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const html = `<!doctype html><html><head><meta charset="UTF-8"><script src="/_valryn/gsap.min.js"></script><style>html,body{margin:0;width:320px;height:180px;background:#000}</style></head>
<body><div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="320" data-height="180"></div>
<script>var host=['127','0','0','1'].join('.');fetch('ht'+'tp://'+host+':'+${port}+'/probe').catch(function(){});new Image().src='ht'+'tp://localhost:'+${port}+'/img';
var pc=new RTCPeerConnection({iceServers:[{urls:'stun:'+host+':'+${udp.address().port}}]});pc.createDataChannel('x');pc.createOffer().then(function(o){return pc.setLocalDescription(o)});
window.__timelines=window.__timelines||{};var tl=gsap.timeline({paused:true});tl.to('#root',{opacity:1,duration:0.5});window.__timelines.main=tl;</script></body></html>`;
    await mkdir(join(root, "cut", "motion", "probe"), { recursive: true });
    await writeFile(join(root, "cut", "motion", "probe", "index.html"), html);
    const queued = await op("snapshot_motion", { composition: "cut/motion/probe", times_s: [0.2] });
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    expect(await settle(queued.body.job_id)).toMatchObject({ status: "done" });
    expect(hits).toBe(0);
  } finally {
    udp.close();
    server.close();
  }
}, 180_000);

test("a composition renders with Valryn's fonts and GSAP plugins from /_valryn/", async () => {
  const title = (
    family: string,
  ) => `<!doctype html><html><head><meta charset="UTF-8"><script src="/_valryn/gsap.min.js"></script><script src="/_valryn/SplitText.min.js"></script>
<link rel="stylesheet" href="/_valryn/fonts/fonts.css" /><style>html,body{margin:0;width:640px;height:360px;background:#000}#t{position:absolute;top:120px;left:40px;font:700 72px '${family}', serif;color:#fff}</style></head>
<body><div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360"><div id="t">EMPIRE</div></div>
<script>gsap.registerPlugin(SplitText);window.__timelines=window.__timelines||{};var tl=gsap.timeline({paused:true});var split=new SplitText('#t',{type:'chars'});tl.from(split.chars,{opacity:0,duration:0.2,stagger:0.02});tl.to('#t',{x:1,duration:0.5},0.4);window.__timelines.main=tl;</script></body></html>`;
  const { default: sharp } = await import("sharp");
  const frames: Buffer[] = [];
  for (const [name, family] of [
    ["vendored", "Cinzel"],
    ["fallback", "No Such Font"],
  ]) {
    await mkdir(join(root, "cut", "motion", name), { recursive: true });
    await writeFile(join(root, "cut", "motion", name, "index.html"), title(family));
    const queued = await op("snapshot_motion", { composition: `cut/motion/${name}`, times_s: [0.9] });
    const done = await settle(queued.body.job_id);
    // SplitText is defined only when the plugin is staged; without it the render fails.
    expect(done, name).toMatchObject({ status: "done", error: null });
    frames.push(
      await sharp(join(root, ...done.output_path!.split("/")))
        .greyscale()
        .raw()
        .toBuffer(),
    );
  }
  // Cinzel draws the word differently from the fallback serif: the fonts were served.
  const differing = frames[0].reduce((count, value, index) => count + (Math.abs(value - frames[1][index]) > 60 ? 1 : 0), 0);
  expect(differing).toBeGreaterThan(500);
  // The lint, which cannot read /_valryn/fonts/fonts.css, is not passed on for a family it declares.
  expect((await op("check_motion", { composition: "cut/motion/vendored" })).body).toMatchObject({ ok: true, lint: [] });
}, 180_000);

test("a page mapped with /_valryn/surface.js lands on its four corners in the render", async () => {
  // A white 400x300 page mapped onto a quad in a 640x360 black frame.
  const quad = [
    [120, 60],
    [520, 40],
    [560, 320],
    [90, 300],
  ];
  const html = `<!doctype html><html><head><meta charset="UTF-8"><script src="/_valryn/gsap.min.js"></script><script src="/_valryn/surface.js"></script>
<style>html,body{margin:0;width:640px;height:360px;background:#000}#root{position:relative;width:640px;height:360px}#page{background:#fff}</style></head>
<body><div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360"><div id="page"></div></div>
<script>Surface.map(document.getElementById('page'), 400, 300, ${JSON.stringify(quad)});
window.__timelines=window.__timelines||{};var tl=gsap.timeline({paused:true});tl.to('#root',{opacity:1,duration:0.5});window.__timelines.main=tl;</script></body></html>`;
  await mkdir(join(root, "cut", "motion", "surface"), { recursive: true });
  await writeFile(join(root, "cut", "motion", "surface", "index.html"), html);
  const queued = await op("snapshot_motion", { composition: "cut/motion/surface", times_s: [0.2] });
  const done = await settle(queued.body.job_id);
  expect(done).toMatchObject({ status: "done", error: null });
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(join(root, ...done.output_path!.split("/")))
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  // The snapshot is a contact sheet: find the frame's scale from its width.
  const scale = info.width / 640;
  const at = (x: number, y: number) => data[Math.round(y * scale) * info.width + Math.round(x * scale)];
  // Just inside each corner is white, just outside is black; the middle is white and the frame's own corners are black.
  const inside = [
      [130, 70],
      [508, 52],
      [546, 308],
      [102, 290],
    ],
    outside = [
      [110, 50],
      [532, 30],
      [572, 332],
      [80, 312],
    ];
  for (const [x, y] of inside) expect(at(x, y), `inside ${x},${y}`).toBeGreaterThan(200);
  for (const [x, y] of outside) expect(at(x, y), `outside ${x},${y}`).toBeLessThan(40);
  expect(at(320, 180)).toBeGreaterThan(200);
  expect(at(10, 10)).toBeLessThan(40);
}, 180_000);

test("a map block renders offline from Valryn's own d3 and atlas, and check_motion passes it", async () => {
  expect((await op("search_motion_catalog", { query: "world map" })).body.items.map((item: { name: string }) => item.name)).toContain(
    "world-map",
  );
  await op("add_motion_item", { composition: "cut/motion/map", item: "world-map" });
  const html = await readFile(join(root, "cut", "motion", "map", "compositions", "world-map.html"), "utf8");
  expect(html).toContain("/_valryn/lib/d3/dist/d3.min.js");
  expect(html).not.toMatch(/cdn\.jsdelivr/);
  expect((await op("check_motion", { composition: "cut/motion/map" })).body).toMatchObject({ ok: true, problems: [] });
  const queued = await op("snapshot_motion", { composition: "cut/motion/map", times_s: [3] });
  const done = await settle(queued.body.job_id);
  expect(done).toMatchObject({ status: "done", error: null });
  // The countries were drawn: the frame is far from one flat colour.
  const { default: sharp } = await import("sharp");
  const stats = await sharp(join(root, ...done.output_path!.split("/"))).stats();
  expect(Math.max(...stats.channels.map((channel) => channel.stdev))).toBeGreaterThan(8);
}, 180_000);

test("list_motion names the catalog items and Valryn fonts each composition uses, here and in other films", async () => {
  await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  const other = await mkdtemp(join(tmpdir(), "valryn-motion-other-"));
  try {
    await writeFile(
      join(other, "valryn.json"),
      JSON.stringify({
        format: 1,
        id: crypto.randomUUID(),
        name: "Earlier Film",
        aspect_ratio: "16:9",
        video_quality: "768p",
        image_quality: "1080p",
        style_preset: "cinematic",
      }),
    );
    await mkdir(join(other, "cut", "motion", "title"), { recursive: true });
    await writeFile(
      join(other, "cut", "motion", "title", "index.html"),
      '<html><head><style>h1 { font-family: "Cinzel", serif; }</style></head><body></body></html>',
    );
    await registerProjectRoot(other, db, { installRoot: join(tmpdir(), "not-the-install") });
    const listed = await op("list_motion", {});
    // lt-clean-bar sets its type in Montserrat, one of Valryn's fonts.
    expect(listed.body.compositions).toEqual([
      expect.objectContaining({ path: "cut/motion/name-card", catalog_items: ["lt-clean-bar"], fonts: ["Montserrat"] }),
    ]);
    expect(listed.body.other_films).toEqual([expect.objectContaining({ name: "Earlier Film", catalog_items: [], fonts: ["Cinzel"] })]);
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});

test("a component that is a composition of its own is wired into a new composition like a block; one that is not is left to paste", async () => {
  const found = await op("search_motion_catalog", { query: "titlecard calm", type: "component" });
  expect(found.body.items[0]).toMatchObject({ name: "titlecard-calm", mountable: true, has_photo: false });
  const added = await op("add_motion_item", { composition: "cut/motion/title", item: "titlecard-calm" });
  expect(added.body).toMatchObject({ wired: true });
  expect(await readFile(join(root, "cut", "motion", "title", "index.html"), "utf8")).toContain(
    'data-composition-src="compositions/components/titlecard-calm.html"',
  );
  const { catalog: items } = await import("../src/server/motion/catalog");
  const snippet = items().find((item) => item.offline && item.type === "component" && !item.mountable)!;
  expect((await op("add_motion_item", { composition: "cut/motion/piece", item: snippet.name })).body).toMatchObject({ wired: false });
});

test("motion renders use up to half this computer's threads by default, a setting the user can change, and no more than one worker per 2 s", async () => {
  const { studioOp } = await import("./helpers/api");
  const { renderWorkers, motionWorkersMax } = await import("../src/server/motion/workers");
  const max = motionWorkersMax();
  const status = await studioOp("get_studio_status", {});
  expect(status.result.motion_workers).toEqual({
    workers: Math.max(1, Math.floor(max / 2)),
    default: Math.max(1, Math.floor(max / 2)),
    max,
    set: false,
  });
  expect((await studioOp("set_motion_workers", { workers: 3 })).result).toMatchObject({ workers: Math.min(3, max), set: true });
  // More than this computer has is held to what it has; null returns to the default.
  expect((await studioOp("set_motion_workers", { workers: max + 50 })).result.workers).toBe(max);
  expect((await studioOp("set_motion_workers", { workers: null })).result).toMatchObject({
    workers: Math.max(1, Math.floor(max / 2)),
    set: false,
  });
  expect((await studioOp("set_motion_workers", { workers: 0 })).status).toBe(400);
  // A short graphic starts fewer Chrome workers than the setting allows.
  expect(renderWorkers(8, 30 * 24)).toBe(8);
  expect(renderWorkers(8, 6 * 24)).toBe(3);
  expect(renderWorkers(8, 24)).toBe(1);
  expect(renderWorkers(1, 30 * 24)).toBe(1);
});

test("a talking-head template becomes a new composition as it is, framing a project video in its video slot", async () => {
  const found = await op("search_motion_catalog", { query: "vignelli", type: "example" });
  expect(found.body.items[0]).toMatchObject({ name: "vignelli", has_video: true, mountable: false });
  await mkdir(join(root, "unassigned", "videos"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:d=1",
    "-f",
    "lavfi",
    "-i",
    "anullsrc",
    "-shortest",
    join(root, "unassigned", "videos", "talk.mp4"),
  ]);
  // Into an existing composition it is refused: it brings its own index.html.
  await op("add_motion_item", { composition: "cut/motion/name-card", item: "lt-clean-bar" });
  expect((await op("add_motion_item", { composition: "cut/motion/name-card", item: "vignelli" })).body.error).toContain(
    "brings its own index.html",
  );
  expect(
    (await op("add_motion_item", { composition: "cut/motion/talk", item: "vignelli", video: "unassigned/videos/missing.mp4" })).status,
  ).toBe(400);
  expect(
    (await op("add_motion_item", { composition: "cut/motion/talk", item: "lt-clean-bar", video: "unassigned/videos/talk.mp4" })).body.error,
  ).toContain("shows no video");
  const added = await op("add_motion_item", { composition: "cut/motion/talk", item: "vignelli", video: "unassigned/videos/talk.mp4" });
  expect(added.body).toMatchObject({ index_created: true, wired: true });
  const index = await readFile(join(root, "cut", "motion", "talk", "index.html"), "utf8");
  expect(index).not.toContain("__VIDEO_SRC__");
  expect(index).toContain('src="../../../unassigned/videos/talk.mp4"');
  expect((await op("check_motion", { composition: "cut/motion/talk" })).body.problems).toEqual([]);
});

test("the filled carousels render offline: their missing album art is Valryn's filler stills", async () => {
  const { catalog: items } = await import("../src/server/motion/catalog");
  const carousels = items().filter((item) => item.name.startsWith("carousel-"));
  expect(carousels.length).toBeGreaterThan(20);
  expect(carousels.every((item) => item.offline && item.mountable)).toBe(true);
  const added = await op("add_motion_item", { composition: "cut/motion/carousel", item: "carousel-circle-1" });
  expect(added.body.copied.some((file: string) => file.endsWith("artist-bob-seger.jpg"))).toBe(true);
  expect((await op("check_motion", { composition: "cut/motion/carousel" })).body.problems).toEqual([]);
});

test("vendoring keeps comment links and regex literals from reading as remote references", async () => {
  const { defangComments, REMOTE_REFERENCE } = await import("../scripts/motion-localize");
  const html =
    '<!-- Font: https://scripts.sil.org/OFL --><script>/* see https://gsap.com */\n// docs: https://threejs.org/docs\nconst isUrl = (s) => /https?:\\/\\//i.test(s); load("https://cdn.example.com/a.js");</script>';
  const cleaned = defangComments(html);
  expect(cleaned).not.toContain("https://scripts.sil.org");
  expect(cleaned).not.toContain("https://gsap.com");
  expect(cleaned).not.toContain("https://threejs.org");
  // A load in code is still a reference; the regex literal's `\/\//i.test` is not.
  expect(cleaned.match(REMOTE_REFERENCE)).toEqual(["https://cdn.example.com/a.js"]);
  // Valryn's own check agrees: a regex literal is not a remote reference.
  await mkdir(join(root, "cut", "motion", "regex"), { recursive: true });
  await writeFile(
    join(root, "cut", "motion", "regex", "index.html"),
    "<html><body><script>const isUrl = (s) => /https?:\\/\\//i.test(s);</script></body></html>",
  );
  expect((await scanComposition(root, "cut/motion/regex")).problems).toEqual([]);
});

test("a three.js item renders offline from the copies vendoring downloaded", async () => {
  const found = await op("search_motion_catalog", { query: "spiral galaxy" });
  expect(found.body.items[0]).toMatchObject({ name: "spiral-galaxy", mountable: true });
  await op("add_motion_item", { composition: "cut/motion/galaxy", item: "spiral-galaxy" });
  const html = await readFile(join(root, "cut", "motion", "galaxy", "compositions", "spiral-galaxy.html"), "utf8");
  expect(html).toContain("/_valryn/lib/cdn/cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js");
  expect((await op("check_motion", { composition: "cut/motion/galaxy" })).body).toMatchObject({ ok: true, problems: [] });
  const queued = await op("snapshot_motion", { composition: "cut/motion/galaxy", times_s: [2] });
  const done = await settle(queued.body.job_id);
  expect(done).toMatchObject({ status: "done", error: null });
  // WebGL drew the galaxy: the frame is far from one flat colour.
  const { default: sharp } = await import("sharp");
  const stats = await sharp(join(root, ...done.output_path!.split("/"))).stats();
  expect(Math.max(...stats.channels.map((channel) => channel.stdev))).toBeGreaterThan(8);
}, 180_000);

test("a script Valryn serves loses the CDN file's checksum, and one from elsewhere keeps its own", async () => {
  const { dropLocalIntegrity } = await import("../src/server/motion/runtime");
  expect(
    dropLocalIntegrity('<script\n  src="/_valryn/lib/d3/dist/d3.min.js"\n  integrity="sha384-abc"\n  crossorigin="anonymous"\n></script>'),
  ).toBe('<script\n  src="/_valryn/lib/d3/dist/d3.min.js"\n></script>');
  const remote = '<script src="https://example.com/a.js" integrity="sha384-abc"></script>';
  expect(dropLocalIntegrity(remote)).toBe(remote);
});
