import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  A clip from a video page. yt-dlp and DNS are stood in for, so nothing here
  touches the network: the tests hold what yt-dlp is told, what is refused
  before it runs, and the record the clip is filed with.
*/
let db: Database.Database;
let sample: string;
let addresses: Record<string, string>;
let page: Record<string, unknown>;
let ran: string[][];
let failWith: string | null;
let missing: boolean;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("node:dns/promises", async (actual) => ({
  ...(await actual<typeof import("node:dns/promises")>()),
  lookup: async (host: string) => {
    if (!addresses[host]) throw new Error("ENOTFOUND");
    return [{ address: addresses[host], family: 4 }];
  },
}));
vi.mock("node:child_process", async (actual) => {
  const real = await actual<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (command: string, args: string[], options: any) => {
      if (command !== "fake-yt-dlp") return real.spawn(command, args, options);
      const child: any = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), {
        setEncoding() {
          return this;
        },
      });
      child.stderr = Object.assign(new EventEmitter(), {
        setEncoding() {
          return this;
        },
      });
      ran.push(args);
      setImmediate(() => {
        if (missing) {
          child.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
          return;
        }
        if (failWith) {
          child.stderr.emit("data", failWith);
          child.emit("close", 1);
          return;
        }
        if (args.includes("--dump-single-json")) child.stdout.emit("data", JSON.stringify(page));
        else copyFileSync(sample, args[args.indexOf("--output") + 1].replace("%(ext)s", "mp4"));
        child.emit("close", 0);
      });
      return child;
    },
  };
});
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { projectOp } = await import("./helpers/api");
const { MAX_CLIP_S } = await import("../src/server/media/video-page");

const run = promisify(execFile);
const URL_A = "https://video.example/watch?v=1";
let root: string;
let projectId: string;
const locationId = crypto.randomUUID();

beforeEach(async () => {
  vi.stubEnv("VALRYN_YTDLP", "fake-yt-dlp");
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-clip-test-"));
  projectId = crypto.randomUUID();
  addresses = { "video.example": "93.184.216.34", "inside.example": "10.0.0.4" };
  ran = [];
  failWith = null;
  missing = false;
  page = {
    webpage_url: URL_A,
    title: "Keynote",
    channel: "The Channel",
    duration: 600,
    upload_date: "20260314",
    license: "Creative Commons Attribution license (reuse allowed)",
    width: 1920,
    height: 1080,
  };
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "locations", "hall"), { recursive: true });
  await writeFile(
    join(root, "locations", "hall", "location.json"),
    JSON.stringify({ id: locationId, name: "Hall", description: "", reference_prompt: "", favorite: null }),
  );
  sample = join(root, "sample.mp4");
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    sample,
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  db.close();
  await rm(root, { recursive: true, force: true });
});
const op = (name: string, input: object) => projectOp(projectId, name, input);

test("probe_url reads what the page states and downloads nothing", async () => {
  expect((await op("probe_url", { url: URL_A })).result).toEqual({
    url: URL_A,
    title: "Keynote",
    channel: "The Channel",
    duration_s: 600,
    uploaded: "2026-03-14",
    license: "Creative Commons Attribution license (reuse allowed)",
    width: 1920,
    height: 1080,
    live: false,
  });
  expect(ran).toHaveLength(1);
  expect(ran[0]).toContain("--skip-download");
  page = { title: "Plain", upload_date: "soon" };
  expect((await op("probe_url", { url: URL_A })).result).toMatchObject({ license: null, channel: null, uploaded: null, duration_s: null });
  page = { _type: "playlist", entries: [] };
  expect((await op("probe_url", { url: URL_A })).status).toBe(400);
}, 60_000);

test("import_clip fetches only the stretch, files it with its record, and list_credits shows where it came from", async () => {
  const answer = await op("import_clip", { url: URL_A, start_s: 12.5, end_s: 20 });
  expect(answer.ok, JSON.stringify(answer.error)).toBe(true);
  expect(answer.result.path).toBe("unassigned/videos/archive-01.mp4");
  const fetched = ran[1];
  expect(fetched[fetched.indexOf("--download-sections") + 1]).toBe("*12.5-20");
  expect(fetched).toContain("--force-keyframes-at-cuts");
  expect(fetched[fetched.indexOf("--format-sort") + 1]).toMatch(/^res:1080,/);
  for (const args of ran) {
    for (const flag of ["--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-cookies", "--no-cookies-from-browser"])
      expect(args).toContain(flag);
    // Nothing the page is named can be read as an option.
    expect(args.slice(-2)).toEqual(["--", URL_A]);
  }
  const sidecar = JSON.parse(await readFile(join(root, answer.result.sidecar_path), "utf8"));
  expect(sidecar).toMatchObject({
    role: "archive",
    origin: "imported",
    source: {
      url: URL_A,
      title: "Keynote",
      author: "The Channel",
      published: "2026-03-14",
      in_s: 12.5,
      out_s: 20,
      license: expect.stringContaining("Creative Commons"),
    },
  });
  expect(answer.result.credit_required).toBe(true);

  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ title: "Card", duration_s: 2 }],
      layers: { overlay: [{ id: crypto.randomUUID(), path: answer.result.path, start_s: 0 }] },
    }),
  );
  const credits = (await op("list_credits", {})).result;
  expect(credits.credits[0]).toMatchObject({ path: answer.result.path, source: { url: URL_A, in_s: 12.5 } });
  expect(credits.lines[0]).toContain("The Channel");

  const owned = await op("import_clip", { url: URL_A, start_s: 0, end_s: 2, owner: locationId });
  expect(owned.result.path).toBe("locations/hall/videos/archive-01.mp4");
}, 60_000);

test("a licence the page does not state stays unknown", async () => {
  page.license = null;
  const answer = await op("import_clip", { url: URL_A, start_s: 0, end_s: 2 });
  expect(answer.result.credit_required).toBeNull();
  expect(answer.result.source).not.toHaveProperty("license");
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ title: "Card", duration_s: 2 }],
      layers: { overlay: [{ id: crypto.randomUUID(), path: answer.result.path, start_s: 0 }] },
    }),
  );
  expect((await op("list_credits", {})).result.license_unknown).toEqual([answer.result.path]);
}, 60_000);

test("an address on this computer or its network is refused before yt-dlp runs", async () => {
  for (const url of [
    "http://127.0.0.1:3000/",
    "http://localhost/",
    "http://[::1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://169.254.169.254/latest",
    "https://inside.example/v",
    "https://user:pw@video.example/v",
    "file:///etc/passwd",
    "https://nowhere.example/",
  ]) {
    expect((await op("probe_url", { url })).status, url).toBe(400);
    expect((await op("import_clip", { url, start_s: 0, end_s: 1 })).status, url).toBe(400);
  }
  expect(ran).toEqual([]);
  // A page that answers as another one is checked again before anything is fetched.
  page.webpage_url = "http://10.0.0.4/inner";
  expect((await op("import_clip", { url: URL_A, start_s: 0, end_s: 1 })).status).toBe(400);
  expect(ran).toHaveLength(1);
}, 60_000);

test("a stretch that is too long, past the end, live or unreadable files nothing", async () => {
  expect((await op("import_clip", { url: URL_A, start_s: 0, end_s: MAX_CLIP_S + 1 })).status).toBe(400);
  expect((await op("import_clip", { url: URL_A, start_s: 5, end_s: 5 })).status).toBe(400);
  expect((await op("import_clip", { url: URL_A, start_s: 0, end_s: 2, owner: crypto.randomUUID() })).status).toBe(404);
  expect(ran).toEqual([]);
  expect((await op("import_clip", { url: URL_A, start_s: 599, end_s: 620 })).status).toBe(400);
  page.is_live = true;
  expect((await op("import_clip", { url: URL_A, start_s: 0, end_s: 2 })).status).toBe(400);
  failWith = "WARNING: x\nERROR: [site] 1: This video is DRM protected\n";
  expect((await op("probe_url", { url: URL_A })).error?.message).toContain("DRM protected");
  failWith = null;
  missing = true;
  expect((await op("probe_url", { url: URL_A })).error?.message).toContain("yt-dlp, which is not installed");
  expect(existsSync(join(root, "unassigned", "videos")) ? await readdir(join(root, "unassigned", "videos")) : []).toEqual([]);
}, 60_000);
