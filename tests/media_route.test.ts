import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { GET } from "../app/api/media/[...path]/route";
import { MEDIA_ROOT } from "../src/server/media/paths";

describe("Media Route Video Streaming & Range Requests", () => {
  const testDir = path.join(MEDIA_ROOT, "_test_media");
  const testFile = path.join(testDir, "sample.mp4");
  const sampleContent = Buffer.from("0123456789ABCDEF0123456789ABCDEF"); // 32 bytes

  beforeAll(() => {
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(testFile, sampleContent);
  });

  afterAll(() => {
    if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("serves the full file with status 200 and Accept-Ranges header when no Range is requested", async () => {
    const req = new Request("http://localhost/api/media/_test_media/sample.mp4");
    const res = await GET(req, { params: Promise.resolve({ path: ["_test_media", "sample.mp4"] }) });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Length")).toBe(String(sampleContent.length));

    const arrayBuffer = await res.arrayBuffer();
    expect(Buffer.from(arrayBuffer)).toEqual(sampleContent);
  });

  it("serves partial content with status 206 for byte range requests", async () => {
    const req = new Request("http://localhost/api/media/_test_media/sample.mp4", {
      headers: { Range: "bytes=0-9" },
    });
    const res = await GET(req, { params: Promise.resolve({ path: ["_test_media", "sample.mp4"] }) });

    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Range")).toBe(`bytes 0-9/${sampleContent.length}`);
    expect(res.headers.get("Content-Length")).toBe("10");

    const arrayBuffer = await res.arrayBuffer();
    expect(Buffer.from(arrayBuffer)).toEqual(sampleContent.subarray(0, 10));
  });

  it("handles open-ended range requests (bytes=10-)", async () => {
    const req = new Request("http://localhost/api/media/_test_media/sample.mp4", {
      headers: { Range: "bytes=10-" },
    });
    const res = await GET(req, { params: Promise.resolve({ path: ["_test_media", "sample.mp4"] }) });

    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 10-${sampleContent.length - 1}/${sampleContent.length}`);
    expect(res.headers.get("Content-Length")).toBe(String(sampleContent.length - 10));

    const arrayBuffer = await res.arrayBuffer();
    expect(Buffer.from(arrayBuffer)).toEqual(sampleContent.subarray(10));
  });

  it("returns 416 for out-of-bounds range requests", async () => {
    const req = new Request("http://localhost/api/media/_test_media/sample.mp4", {
      headers: { Range: "bytes=100-200" },
    });
    const res = await GET(req, { params: Promise.resolve({ path: ["_test_media", "sample.mp4"] }) });

    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${sampleContent.length}`);
  });

  it("returns 404 for missing media files", async () => {
    const req = new Request("http://localhost/api/media/_test_media/nonexistent.mp4");
    const res = await GET(req, { params: Promise.resolve({ path: ["_test_media", "nonexistent.mp4"] }) });

    expect(res.status).toBe(404);
  });

  it("serves a zero-byte file as missing and keeps it, since a read never deletes", async () => {
    const empty = path.join(testDir, "empty.mp4");
    fs.writeFileSync(empty, "");
    const res = await GET(new Request("http://localhost/api/media/_test_media/empty.mp4"), {
      params: Promise.resolve({ path: ["_test_media", "empty.mp4"] }),
    });
    expect(res.status).toBe(404);
    expect(fs.existsSync(empty)).toBe(true);
  });

  it("rejects traversal, drive-qualified, UNC, and empty media paths", async () => {
    const cases = [["..", "package.json"], ["D:", "valryn-studio", "package.json"], ["\\\\server", "share", "secret.txt"], []];
    for (const requestedPath of cases) {
      const res = await GET(new Request("http://localhost/api/media/invalid"), {
        params: Promise.resolve({ path: requestedPath }),
      });
      expect(res.status).toBe(400);
    }
  });

  it("never builds a ProRes MOV for a WebM on request: the MOV export is retired", async () => {
    const webmFile = path.join(testDir, "test_clip.webm");
    const movFile = path.join(testDir, "test_clip.mov");
    const { execFileSync } = await import("child_process");
    execFileSync("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=black@0.0:s=160x120:d=0.2,format=yuva420p",
      "-c:v",
      "libvpx-vp9",
      "-pix_fmt",
      "yuva420p",
      "-auto-alt-ref",
      "0",
      webmFile,
    ]);
    const res = await GET(new Request("http://localhost/api/media/_test_media/test_clip.mov"), {
      params: Promise.resolve({ path: ["_test_media", "test_clip.mov"] }),
    });
    expect(res.status).toBe(404);
    expect(fs.existsSync(movFile)).toBe(false);
    fs.unlinkSync(webmFile);
  });
});
