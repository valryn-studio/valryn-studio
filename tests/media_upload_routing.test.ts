import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";
import {
  detectMediaType,
  normalizeFileMime,
  uploadMediaFiles,
} from "../components/ui/media-upload";

describe("detectMediaType", () => {
  it("detects media type by standard MIME type", () => {
    expect(detectMediaType(new File([], "hero.png", { type: "image/png" }))).toBe("image");
    expect(detectMediaType(new File([], "render.webp", { type: "image/webp" }))).toBe("image");
    expect(detectMediaType(new File([], "clip.mp4", { type: "video/mp4" }))).toBe("video");
    expect(detectMediaType(new File([], "anim.webm", { type: "video/webm" }))).toBe("video");
    expect(detectMediaType(new File([], "track.mp3", { type: "audio/mpeg" }))).toBe("audio");
    expect(detectMediaType(new File([], "voice.wav", { type: "audio/wav" }))).toBe("audio");
  });

  it("detects media type by file extension when MIME is empty or generic", () => {
    // Empty MIME (common on Windows file drag-and-drop)
    expect(detectMediaType(new File([], "photo.jpg", { type: "" }))).toBe("image");
    expect(detectMediaType(new File([], "photo.jpeg", { type: "" }))).toBe("image");
    expect(detectMediaType(new File([], "shot.mov", { type: "" }))).toBe("video");
    expect(detectMediaType(new File([], "shot.mkv", { type: "" }))).toBe("video");
    expect(detectMediaType(new File([], "theme.m4a", { type: "" }))).toBe("audio");
    expect(detectMediaType(new File([], "score.flac", { type: "" }))).toBe("audio");

    // Generic binary MIME
    expect(detectMediaType(new File([], "render.png", { type: "application/octet-stream" }))).toBe("image");
    expect(detectMediaType(new File([], "take.mp4", { type: "application/octet-stream" }))).toBe("video");
    expect(detectMediaType(new File([], "fx.wav", { type: "application/octet-stream" }))).toBe("audio");
  });

  it("returns null for unsupported file types", () => {
    // SVG is scriptable and never accepted as project media
    expect(detectMediaType(new File([], "asset.svg", { type: "" }))).toBeNull();
    expect(detectMediaType(new File([], "vector.svg", { type: "image/svg+xml" }))).toBeNull();
    expect(detectMediaType(new File([], "script.pdf", { type: "application/pdf" }))).toBeNull();
    expect(detectMediaType(new File([], "notes.txt", { type: "text/plain" }))).toBeNull();
    expect(detectMediaType(new File([], "archive.zip", { type: "application/zip" }))).toBeNull();
    expect(detectMediaType(new File([], "unknown", { type: "" }))).toBeNull();
  });
});

describe("normalizeFileMime", () => {
  it("preserves valid specific MIME type", () => {
    const file = new File(["data"], "test.png", { type: "image/png" });
    const normalized = normalizeFileMime(file, "image");
    expect(normalized.type).toBe("image/png");
  });

  it("synthesizes valid MIME from extension for empty or generic types", () => {
    const emptyImage = new File(["data"], "hero.jpg", { type: "" });
    expect(normalizeFileMime(emptyImage, "image").type).toBe("image/jpeg");

    const genericVideo = new File(["data"], "clip.mov", { type: "application/octet-stream" });
    expect(normalizeFileMime(genericVideo, "video").type).toBe("video/quicktime");

    const emptyAudio = new File(["data"], "track.mp3", { type: "" });
    expect(normalizeFileMime(emptyAudio, "audio").type).toBe("audio/mpeg");
  });

  it("falls back to default kind MIME when extension is unrecognized", () => {
    const noExtImage = new File(["data"], "unnamed", { type: "" });
    expect(normalizeFileMime(noExtImage, "image").type).toBe("image/png");

    const noExtVideo = new File(["data"], "unnamed", { type: "" });
    expect(normalizeFileMime(noExtVideo, "video").type).toBe("video/mp4");

    const noExtAudio = new File(["data"], "unnamed", { type: "" });
    expect(normalizeFileMime(noExtAudio, "audio").type).toBe("audio/mpeg");
  });
});

describe("uploadMediaFiles", () => {
  const originalFetch = globalThis.fetch;
  const calls: { url: string; formData: FormData }[] = [];

  beforeEach(() => {
    calls.length = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, formData: init?.body as FormData });
      return new Response(JSON.stringify({ ok: true, id: "created-id" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("routes dropped image, video, and audio to their respective canonical endpoints", async () => {
    const imageFile = new File(["img-content"], "character.png", { type: "image/png" });
    const videoFile = new File(["vid-content"], "scene.mp4", { type: "video/mp4" });
    const audioFile = new File(["aud-content"], "voiceover.wav", { type: "audio/wav" });

    const result = await uploadMediaFiles([imageFile, videoFile, audioFile], {
      projectId: "proj-123",
      focusAssetId: "asset-456",
      focusShotId: "shot-789",
    });

    expect(result.counts.image).toBe(1);
    expect(result.counts.video).toBe(1);
    expect(result.counts.audio).toBe(1);
    expect(result.uploaded).toHaveLength(3);
    expect(result.failed).toHaveLength(0);

    // Verify 3 fetch calls made to the correct endpoints
    expect(calls).toHaveLength(3);

    // Image routed to asset images endpoint
    const imageCall = calls.find((c) => c.url.includes("/images"));
    expect(imageCall).toBeDefined();
    expect(imageCall?.url).toBe("/api/projects/proj-123/assets/asset-456/images");
    expect(imageCall?.formData.get("file")).toBeDefined();

    // Video routed to project videos endpoint with shotId attached
    const videoCall = calls.find((c) => c.url.includes("/videos"));
    expect(videoCall).toBeDefined();
    expect(videoCall?.url).toBe("/api/projects/proj-123/videos");
    expect(videoCall?.formData.get("shotId")).toBe("shot-789");

    // Audio routed to project audio endpoint with shotId attached
    const audioCall = calls.find((c) => c.url.includes("/audio"));
    expect(audioCall).toBeDefined();
    expect(audioCall?.url).toBe("/api/projects/proj-123/audio");
    expect(audioCall?.formData.get("shotId")).toBe("shot-789");
  });

  it("routes image to reference-upload when no focusAssetId is provided", async () => {
    const imageFile = new File(["img"], "sketch.jpg", { type: "image/jpeg" });

    const result = await uploadMediaFiles([imageFile], {
      projectId: "proj-123",
    });

    expect(result.counts.image).toBe(1);
    expect(result.uploaded).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/projects/proj-123/assets/reference-upload");
  });

  it("records unsupported file types as failed without attempting upload", async () => {
    const docFile = new File(["text"], "script.pdf", { type: "application/pdf" });

    const result = await uploadMediaFiles([docFile], {
      projectId: "proj-123",
    });

    expect(result.counts.image).toBe(0);
    expect(result.counts.video).toBe(0);
    expect(result.counts.audio).toBe(0);
    expect(result.uploaded).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].file.name).toBe("script.pdf");
    expect(result.failed[0].error).toContain("is not a recognized");
    expect(calls).toHaveLength(0);
  });

  it("handles network failure gracefully and reports in failed array", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: "Disk full" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    const imageFile = new File(["img"], "photo.png", { type: "image/png" });

    const result = await uploadMediaFiles([imageFile], {
      projectId: "proj-123",
    });

    expect(result.uploaded).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].file.name).toBe("photo.png");
    expect(result.failed[0].error).toContain("Disk full");
  });
});

describe("Next.js body size limit for large media uploads", () => {
  it("configures middlewareClientMaxBodySize to allow video uploads up to 1 GB", () => {
    expect(nextConfig.experimental).toBeDefined();
    expect(nextConfig.experimental?.middlewareClientMaxBodySize).toBeDefined();

    const value = nextConfig.experimental?.middlewareClientMaxBodySize;
    if (typeof value === "string") {
      const match = value.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/i);
      expect(match).not.toBeNull();
      const num = parseFloat(match![1]);
      const unit = match![2].toLowerCase();
      let bytes = 0;
      if (unit === "gb") bytes = num * 1024 * 1024 * 1024;
      else if (unit === "mb") bytes = num * 1024 * 1024;
      else bytes = num;

      // Must be at least 1 GB (1024 MB) so videos up to 1 GB are not truncated by middleware
      expect(bytes).toBeGreaterThanOrEqual(1024 * 1024 * 1024);
    } else if (typeof value === "number") {
      expect(value).toBeGreaterThanOrEqual(1024 * 1024 * 1024);
    } else {
      throw new Error("Invalid middlewareClientMaxBodySize type");
    }
  });
});

