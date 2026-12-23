import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { withIngestedUpload } from "../src/server/media/ingest";
// MEDIA_ROOT honours VALRYN_MEDIA_DIR; a hand-built data/assets path does not,
// so an assertion against one was checking a directory nothing ever writes to.
import { projectMediaDir } from "../src/server/media/paths";

/*
  The audio fallback is a real branch and nothing exercised it.

  A browser that hands over `application/octet-stream` for a .wav would be
  refused by a strict MIME check, so ingest falls back to the extension and then
  proves the claim with a probe. Mutation testing killed nothing here: flipping
  either half of the condition, or deleting the probe check, left the suite
  green.
*/
vi.mock("../src/server/media/probe", () => ({
  probeAudioAsync: vi.fn(async () => probeResult),
}));
let probeResult: { channels: number | null; sample_rate: number | null } = { channels: 2, sample_rate: 48000 };

describe("atomic media ingest", () => {
  const projectIds: string[] = [];

  afterEach(() => {
    for (const projectId of projectIds.splice(0)) {
      fs.rmSync(projectMediaDir(projectId), { recursive: true, force: true });
    }
  });

  it("streams into a final file without leaving temporary siblings", async () => {
    const projectId = `test-ingest-${crypto.randomUUID()}`;
    projectIds.push(projectId);
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, ...new Array(64).fill(0)]);
    const file = new File([bytes], "still.png", { type: "image/png" });

    const upload = await withIngestedUpload(
      file,
      {
        projectId,
        fallbackExtension: ".png",
        maxBytes: 1024,
        allowedMimePrefixes: ["image/"],
      },
      (value) => value,
    );

    expect(fs.readFileSync(upload.localPath)).toEqual(Buffer.from(bytes));
    expect(fs.readdirSync(path.dirname(upload.localPath)).some((name) => name.startsWith(".upload-"))).toBe(false);
  });

  it("removes the final file when persistence fails", async () => {
    const projectId = `test-ingest-${crypto.randomUUID()}`;
    projectIds.push(projectId);
    const file = new File([Uint8Array.from([1, 2, 3])], "clip.mp4", { type: "video/mp4" });
    let finalPath = "";

    await expect(
      withIngestedUpload(
        file,
        {
          projectId,
          fallbackExtension: ".mp4",
          maxBytes: 1024,
          allowedMimePrefixes: ["video/"],
        },
        ({ localPath }) => {
          finalPath = localPath;
          throw new Error("database rejected row");
        },
      ),
    ).rejects.toThrow("database rejected row");

    expect(fs.existsSync(finalPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(finalPath))).toEqual([]);
  });

  it("rejects unsupported or oversized input before creating a directory", async () => {
    const projectId = `test-ingest-${crypto.randomUUID()}`;
    const file = new File([Uint8Array.from([1, 2, 3])], "payload.txt", { type: "text/plain" });
    await expect(
      withIngestedUpload(
        file,
        {
          projectId,
          fallbackExtension: ".bin",
          maxBytes: 2,
          allowedMimePrefixes: ["image/"],
        },
        () => null,
      ),
    ).rejects.toThrow();
    expect(fs.existsSync(projectMediaDir(projectId))).toBe(false);
  });
});

describe("upload formats", () => {
  it.each([
    ["anim.gif", "image/gif"],
    ["voice.ogg", "audio/ogg"],
    ["clip.mkv", "video/x-matroska"],
  ])("refuses %s, which no library lists, before anything is written", async (name, type) => {
    const projectId = `test-ingest-${crypto.randomUUID()}`;
    const persist = vi.fn();
    await expect(
      withIngestedUpload(
        new File([Uint8Array.from([1, 2, 3])], name, { type }),
        {
          projectId,
          fallbackExtension: ".png",
          maxBytes: 1024,
          allowedMimePrefixes: ["image/", "audio/", "video/"],
        },
        persist,
      ),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining(path.extname(name)) });
    expect(persist).not.toHaveBeenCalled();
    expect(fs.existsSync(projectMediaDir(projectId))).toBe(false);
  });

  it("accepts exactly the extensions the project scan lists", async () => {
    const { KNOWN_MEDIA_EXTENSIONS } = await import("../src/server/media/ingest");
    const { MEDIA_EXTENSIONS } = await import("../src/server/project-fs/format");
    expect([...KNOWN_MEDIA_EXTENSIONS].sort()).toEqual(Object.keys(MEDIA_EXTENSIONS).sort());
  });

  it("gives a name without a file type the fallback extension", async () => {
    const projectId = `test-ingest-${crypto.randomUUID()}`;
    const upload = await withIngestedUpload(
      new File([Uint8Array.from([1, 2, 3])], "Screenshot 2026.10.11", { type: "image/png" }),
      {
        projectId,
        fallbackExtension: ".png",
        maxBytes: 1024,
        allowedMimePrefixes: ["image/"],
      },
      (value) => value,
    );
    expect(path.extname(upload.localPath)).toBe(".png");
    fs.rmSync(projectMediaDir(projectId), { recursive: true, force: true });
  });
});

describe("audio uploads that arrive without a usable MIME type", () => {
  const projectIds: string[] = [];
  afterEach(() => {
    probeResult = { channels: 2, sample_rate: 48000 };
    for (const projectId of projectIds.splice(0)) {
      fs.rmSync(projectMediaDir(projectId), { recursive: true, force: true });
    }
  });

  const ingestAudio = (name: string, type: string) => {
    const projectId = `test-audio-${crypto.randomUUID()}`;
    projectIds.push(projectId);
    const file = new File([Uint8Array.from(new Array(64).fill(1))], name, { type });
    return withIngestedUpload(
      file,
      { projectId, fallbackExtension: ".wav", maxBytes: 4096, allowedMimePrefixes: ["audio/"] },
      (value) => value,
    );
  };

  it("accepts an octet-stream body whose extension names an audio format", async () => {
    const upload = await ingestAudio("take.wav", "application/octet-stream");
    expect(upload.filename.endsWith(".wav")).toBe(true);
  });

  it("accepts a body with no type at all", async () => {
    const upload = await ingestAudio("take.flac", "");
    expect(upload.filename.endsWith(".flac")).toBe(true);
  });

  it("still refuses an octet-stream body that is not named as audio", async () => {
    await expect(ingestAudio("payload.exe", "application/octet-stream")).rejects.toThrow(/Unsupported upload media type/);
  });

  it("still refuses a declared type that is not audio", async () => {
    await expect(ingestAudio("take.wav", "application/zip")).rejects.toThrow(/Unsupported upload media type/);
  });

  /*
    The extension is a claim, not evidence. A file renamed to .wav must fail on
    what the probe actually finds, and must not be left on disk.
  */
  it("refuses a fallback file the probe cannot read as audio", async () => {
    probeResult = { channels: null, sample_rate: null };
    await expect(ingestAudio("renamed.wav", "application/octet-stream")).rejects.toThrow(/does not contain readable audio/);
  });

  it("refuses when only one probe field is missing", async () => {
    probeResult = { channels: 2, sample_rate: null };
    await expect(ingestAudio("half.wav", "application/octet-stream")).rejects.toThrow(/does not contain readable audio/);
  });

  it("keeps the ingest allowlist and the media MIME map in step, without SVG", async () => {
    const { KNOWN_MEDIA_EXTENSIONS } = await import("../src/server/media/ingest");
    const routeSource = fs.readFileSync(path.resolve(process.cwd(), "app/api/media/[...path]/route.ts"), "utf-8");
    const mapped = new Set([...routeSource.matchAll(/"(\.[a-z0-9]+)":\s*"[a-z]+\//g)].map((match) => match[1]));

    for (const extension of KNOWN_MEDIA_EXTENSIONS) {
      expect(mapped, `${extension} is stored but has no Content-Type`).toContain(extension);
    }

    // An inline SVG is script, served from this app's own origin.
    expect(KNOWN_MEDIA_EXTENSIONS.has(".svg")).toBe(false);
    expect(mapped.has(".svg")).toBe(false);
    expect(routeSource).toContain("X-Content-Type-Options");
  });
});
