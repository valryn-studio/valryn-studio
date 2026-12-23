import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root: string | null = null;
vi.mock("../src/server/project-fs/registry", () => ({
  getProjectRoot: (id: string) => (id === "known" && root ? { absolute_path: root } : null),
}));
vi.mock("../src/server/project-fs/paths", async (actual) => {
  const paths = await actual<typeof import("../src/server/project-fs/paths")>();
  return { ...paths, resolveProjectPath: vi.fn(paths.resolveProjectPath) };
});
import { GET } from "../app/api/project-media/[id]/[...path]/route";
import { resolveProjectPath } from "../src/server/project-fs/paths";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  root = null;
});

function call(id: string, path: string[], range?: string) {
  return GET(
    new Request("http://127.0.0.1/api/project-media/known/file.mp4", {
      headers: range ? { range } : {},
    }),
    { params: Promise.resolve({ id, path }) },
  );
}

test("folder media route serves byte ranges and rejects traversal", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-media-route-"));
  roots.push(root);
  await mkdir(join(root, "scenes"));
  await writeFile(join(root, "scenes", "take.mp4"), "0123456789");
  const response = await call("known", ["scenes", "take.mp4"], "bytes=2-5");
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("2345");
  expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
  expect((await call("known", ["..", "outside.mp4"])).status).toBe(404);
  expect((await call("missing", ["scenes", "take.mp4"])).status).toBe(404);
});

test.skipIf(process.platform !== "win32")("folder media route rejects a junction outside the project", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-media-route-"));
  const outside = await mkdtemp(join(tmpdir(), "valryn-media-outside-"));
  roots.push(root, outside);
  await writeFile(join(outside, "secret.mp4"), "secret");
  await symlink(outside, join(root, "shortcut"), "junction");
  expect((await call("known", ["shortcut", "secret.mp4"])).status).toBe(404);
});

test("a file trashed after its path resolved is a 404, not a server error", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-media-route-"));
  roots.push(root);
  vi.mocked(resolveProjectPath).mockResolvedValueOnce(join(root, "scenes", "gone.mp4"));
  expect((await call("known", ["scenes", "gone.mp4"])).status).toBe(404);
});

function conditional(path: string[], headers: Record<string, string>) {
  return GET(new Request("http://127.0.0.1/api/project-media/known/file.mp4", { headers }), {
    params: Promise.resolve({ id: "known", path }),
  });
}

test("a browser that already has this version gets 304, and a changed file is sent again", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-media-route-"));
  roots.push(root);
  await writeFile(join(root, "still.png"), "first");
  const first = await call("known", ["still.png"]);
  const tag = first.headers.get("etag");
  expect(tag).toMatch(/^".+"$/);
  expect(first.headers.get("last-modified")).toBeTruthy();
  expect(first.headers.get("cache-control")).toBe("no-cache");

  const again = await conditional(["still.png"], { "if-none-match": tag! });
  expect(again.status).toBe(304);
  expect(again.headers.get("etag")).toBe(tag);
  expect(await again.text()).toBe("");
  // A media element revalidating a range is answered the same way.
  expect((await conditional(["still.png"], { "if-none-match": tag!, range: "bytes=0-1" })).status).toBe(304);
  expect((await conditional(["still.png"], { "if-modified-since": first.headers.get("last-modified")! })).status).toBe(304);

  await writeFile(join(root, "still.png"), "second version");
  const changed = await conditional(["still.png"], { "if-none-match": tag! });
  expect(changed.status).toBe(200);
  expect(await changed.text()).toBe("second version");
  expect(changed.headers.get("etag")).not.toBe(tag);
});

test("a range for a different version than If-Range names is sent whole", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-media-route-"));
  roots.push(root);
  await writeFile(join(root, "take.mp4"), "0123456789");
  const tag = (await call("known", ["take.mp4"])).headers.get("etag")!;
  const same = await conditional(["take.mp4"], { range: "bytes=2-5", "if-range": tag });
  expect(same.status).toBe(206);
  const stale = await conditional(["take.mp4"], { range: "bytes=2-5", "if-range": '"old-version"' });
  expect(stale.status).toBe(200);
  expect(await stale.text()).toBe("0123456789");
});
