import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * The guards a green suite was not holding.
 *
 * Mutation testing over `paths.ts`, `download.ts`, `ingest.ts` and the draft
 * validator found these branches surviving every deliberate defect: flipping
 * the operator, or deleting the check outright, left all 551 tests passing.
 * Each case below fails against the mutated source, which is the only property
 * that makes a test worth its runtime.
 */

let mediaDir: string;
let paths: typeof import("../src/server/media/paths");

beforeEach(async () => {
  mediaDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "valryn-paths-"));
  process.env.VALRYN_MEDIA_DIR = mediaDir;
  vi.resetModules();
  paths = await import("../src/server/media/paths");
});

afterEach(async () => {
  delete process.env.VALRYN_MEDIA_DIR;
  vi.restoreAllMocks();
  await fs.promises.rm(mediaDir, { recursive: true, force: true });
});

describe("a stored path cannot escape its project", () => {
  const project = "proj-1";

  it("refuses a NUL byte instead of letting the filesystem truncate the name", () => {
    /*
      A NUL terminates the string for some native callers, so "safe.png\0.exe"
      can be validated as one path and opened as another. Nothing exercised this
      branch: removing it left the suite green.
    */
    expect(paths.resolveProjectMediaPath("safe.png\0.sh", project)).toBeNull();
    expect(paths.resolveProjectMediaPath(`/data/assets/${project}/a\0b.png`, project)).toBeNull();
  });

  it("refuses an empty path", () => {
    expect(paths.resolveProjectMediaPath("", project)).toBeNull();
  });

  /*
    Windows absolute forms are their own branch, and the reason it exists is
    recorded in the media reference: a leading slash reads as absolute on
    Windows, so the order of these checks decides whether every lookup in the
    library resolves or none of them do.
  */
  it("refuses a drive-letter path outside the project", () => {
    expect(paths.resolveProjectMediaPath("C:/Windows/System32/drivers/etc/hosts", project)).toBeNull();
    expect(paths.resolveProjectMediaPath("c:evil.png", project)).toBeNull();
  });

  it("refuses a UNC path", () => {
    expect(paths.resolveProjectMediaPath("\\\\attacker\\share\\payload.png", project)).toBeNull();
  });

  it("refuses another project's directory through every accepted prefix", () => {
    for (const candidate of [`/data/assets/other/clip.mp4`, `/api/media/other/clip.mp4`, `../other/clip.mp4`, `../../etc/passwd`]) {
      expect(paths.resolveProjectMediaPath(candidate, project), candidate).toBeNull();
    }
  });

  it("still resolves the ordinary stored forms", () => {
    const expected = path.resolve(mediaDir, project, "clip.mp4");
    expect(paths.resolveProjectMediaPath(`/data/assets/${project}/clip.mp4`, project)).toBe(expected);
    expect(paths.resolveProjectMediaPath(`/api/media/${project}/clip.mp4`, project)).toBe(expected);
    expect(paths.resolveProjectMediaPath("clip.mp4", project)).toBe(expected);
  });

  it("refuses a request path that is absolute, UNC, empty or drive-qualified", () => {
    expect(paths.resolveMediaRequestPath([])).toBeNull();
    expect(paths.resolveMediaRequestPath(["proj", ""])).toBeNull();
    expect(paths.resolveMediaRequestPath(["C:", "Windows"])).toBeNull();
    expect(paths.resolveMediaRequestPath(["..", "..", "secrets"])).toBeNull();
    expect(paths.resolveMediaRequestPath(["proj", "clip.mp4"])).toBe(path.resolve(mediaDir, "proj", "clip.mp4"));
  });
});

describe("a media download refuses an unsafe URL before it opens a socket", () => {
  let download: typeof import("../src/server/media/download");

  beforeEach(async () => {
    download = await import("../src/server/media/download");
  });

  /*
    Credentials in a URL are the branch no test touched.

    `https://user:pass@host/f.mp4` sends the pair on the wire and into any log
    that records the URL, and a provider response is attacker-influenced input.
    Deleting the username/password half of this guard broke nothing.
  */
  it("refuses a URL carrying embedded credentials", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch");
    for (const url of ["https://user:pass@provider.example/f.mp4", "https://user@provider.example/f.mp4"]) {
      await expect(download.downloadToFile(url, path.join(mediaDir, "out.bin"))).rejects.toThrow(/approved HTTP\(S\) URL/);
    }
    expect(fetcher, "no request may be made for a rejected URL").not.toHaveBeenCalled();
  });

  it("refuses plain HTTP unless the caller opted in", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    await expect(download.downloadToFile("http://provider.example/f.mp4", path.join(mediaDir, "a.bin"))).rejects.toThrow(
      /approved HTTP\(S\) URL/,
    );
    expect(fetcher).not.toHaveBeenCalled();

    // allowHttp exists for a loopback ComfyUI, and only that.
    await download.downloadToFile("http://127.0.0.1:8188/view", path.join(mediaDir, "b.bin"), {
      allowHttp: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect that names no destination", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302 }), // no location header
    );
    await expect(download.downloadToFile("https://provider.example/f.mp4", path.join(mediaDir, "c.bin"))).rejects.toThrow(/redirects/);
  });

  it("stops after a bounded number of redirects", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://provider.example/again" } }),
    );
    await expect(download.downloadToFile("https://provider.example/f.mp4", path.join(mediaDir, "d.bin"))).rejects.toThrow(/Too many/);
  });

  it("leaves no partial file behind when a URL is refused", async () => {
    await expect(download.downloadToFile("https://u:p@provider.example/f.mp4", path.join(mediaDir, "e.bin"))).rejects.toThrow();
    expect(await fs.promises.readdir(mediaDir)).toEqual([]);
  });
});

describe("pathWithin, the one containment test", () => {
  it("keeps a child, refuses a sibling and the parent, and counts the root only when asked", async () => {
    const { pathWithin } = await import("../src/server/project-fs/paths");
    const root = path.resolve(os.tmpdir(), "valryn-root");
    expect(pathWithin(root, path.join(root, "a", "b.png"))).toBe(true);
    // A name that only starts with two dots is still inside.
    expect(pathWithin(root, path.join(root, "..notes"))).toBe(true);
    expect(pathWithin(root, path.join(root, "..", "valryn-root-other", "x"))).toBe(false);
    expect(pathWithin(root, path.dirname(root))).toBe(false);
    expect(pathWithin(root, root)).toBe(false);
    expect(pathWithin(root, root, { allowRoot: true })).toBe(true);
  });
});

describe("a link whose target is gone", () => {
  it.skipIf(process.platform !== "win32")("is refused, not followed when something is written there", () => {
    const outside = path.join(os.tmpdir(), `valryn-gone-${process.pid}-${Date.now()}`);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(mediaDir, "dangling"), "junction");
    fs.rmdirSync(outside);
    expect(paths.resolveMediaRequestPath(["dangling", "new.png"])).toBeNull();
    expect(paths.resolveMediaRequestPath(["not-yet", "new.png"])).toContain("not-yet");
  });
});
