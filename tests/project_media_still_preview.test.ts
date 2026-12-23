import { afterAll, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The preview cache is fixed when thumbs.ts loads, so it is pointed at a disposable folder first.
const folders = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  const cache = mkdtempSync(join(tmpdir(), "valryn-still-cache-"));
  process.env.VALRYN_CACHE_DIR = cache;
  return { cache, root: mkdtempSync(join(tmpdir(), "valryn-still-root-")) };
});
vi.mock("../src/server/project-fs/registry", () => ({
  getProjectRoot: (id: string) => (id === "known" ? { absolute_path: folders.root } : null),
}));
import { GET } from "../app/api/project-media/[id]/[...path]/route";
import { STILL_PREVIEW_EDGE } from "../src/server/project-fs/thumbs";

afterAll(() => {
  for (const folder of [folders.cache, folders.root]) rmSync(folder, { recursive: true, force: true });
});

function call(path: string, headers: Record<string, string> = {}) {
  return GET(new Request(`http://127.0.0.1/api/project-media/known/${path}?thumbnail=1`, { headers }), {
    params: Promise.resolve({ id: "known", path: [path] }),
  });
}

function probe(file: string) {
  return execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height,pix_fmt", "-of", "csv=p=0", file], {
    encoding: "utf8",
  }).trim();
}

test("a large still is previewed as a small WebP that keeps its alpha", async () => {
  const source = join(folders.root, "cutout.png");
  // Noise keeps the PNG above the size a still is served as its own preview.
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "nullsrc=s=2400x1350,geq=random(1)*255:128:128,format=rgba,geq=r=r(X\\,Y):a=128",
    "-frames:v",
    "1",
    source,
  ]);
  const response = await call("cutout.png");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/webp");
  const preview = join(folders.root, "preview.webp");
  writeFileSync(preview, Buffer.from(await response.arrayBuffer()));
  expect(probe(preview)).toBe(`${STILL_PREVIEW_EDGE},432,yuva420p`);
  // The preview revalidates like any other media.
  expect((await call("cutout.png", { "if-none-match": response.headers.get("etag")! })).status).toBe(304);
});

test("a small still is its own preview", async () => {
  writeFileSync(join(folders.root, "tiny.png"), "not really a png");
  const response = await call("tiny.png");
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(await response.text()).toBe("not really a png");
});
