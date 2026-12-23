import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const transport = vi.hoisted(() => ({ config: vi.fn(), subscribe: vi.fn(), storage: { upload: vi.fn() } }));
vi.mock("@fal-ai/client", () => ({ fal: transport }));
const { generateAudioWithFal, generateReferenceVideoWithFal, generateVideoWithFal } = await import("../src/server/fal/client");
const { FAL_ENDPOINTS } = await import("../src/providers/fixtures");
const { estimateFalAudioCost } = await import("../src/providers/fal-cost");
let root: string;
beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "valryn-audio-transport-"));
  transport.subscribe.mockResolvedValue({ data: { audio: { url: "https://fal.media/output.wav" } } });
  transport.storage.upload.mockResolvedValue("https://fal.media/source.mp4");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("Lyria 3.5 is sent the authored prompt byte-for-byte and nothing else, at one price a piece", async () => {
  const prompt = "  A 3-minute instrumental. [0:00-0:40] Intro: piano\nsoft  ";
  await generateAudioWithFal({
    kind: "music",
    endpoint: FAL_ENDPOINTS.audioMusic,
    prompt,
    lyrics: "",
    seed: 42,
    durationS: 180,
    falKey: "test-key",
  });
  expect(transport.subscribe).toHaveBeenCalledWith(FAL_ENDPOINTS.audioMusic, expect.objectContaining({ input: { prompt } }));
  expect(transport.storage.upload).not.toHaveBeenCalled();
  expect(estimateFalAudioCost("music", 180).totalUsd).toBe(0.1);
  expect(estimateFalAudioCost("music", 20).totalUsd).toBe(0.1);
  expect(estimateFalAudioCost("sfx", 10).totalUsd).toBe(0.01);
  expect(estimateFalAudioCost("sfx", NaN).totalUsd).toBeNull();
  // Foley bills by the 10 seconds of video; a started block is counted whole.
  expect(estimateFalAudioCost("sfx", 10, true).totalUsd).toBe(0.1);
  expect(estimateFalAudioCost("sfx", 12.5, true).totalUsd).toBe(0.2);
});

test("standalone SFX uses MMAudio while sound for a take uploads it to Hunyuan Foley and returns its new video", async () => {
  await generateAudioWithFal({
    kind: "sfx",
    endpoint: FAL_ENDPOINTS.audioSfx,
    prompt: "  footsteps  ",
    seed: 3,
    durationS: 10,
    falKey: "test-key",
  });
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    FAL_ENDPOINTS.audioSfx,
    expect.objectContaining({ input: { prompt: "  footsteps  ", seed: 3, duration: 10 } }),
  );
  const video = join(root, "source.mp4");
  await writeFile(video, "source-video-bytes");
  transport.subscribe.mockResolvedValue({ data: { video: { url: "https://fal.media/synced.mp4" } } });
  const readWhole = vi.spyOn(fs, "readFileSync");
  const result = await generateAudioWithFal({
    kind: "sfx",
    endpoint: FAL_ENDPOINTS.audioSyncSfx,
    sourceVideoPath: video,
    prompt: "wind",
    seed: 3,
    durationS: 10,
    falKey: "test-key",
  });
  expect(await transport.storage.upload.mock.calls[0][0].text()).toBe("source-video-bytes");
  // The take is streamed from disk, never read whole on the server's thread.
  expect(readWhole.mock.calls.some(([file]) => String(file) === video)).toBe(false);
  readWhole.mockRestore();
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    FAL_ENDPOINTS.audioSyncSfx,
    expect.objectContaining({ input: { text_prompt: "wind", seed: 3, video_url: "https://fal.media/source.mp4" } }),
  );
  expect(result.videoUrl).toBe("https://fal.media/synced.mp4");
});

test("cancellation during source upload prevents the paid submit and mismatched routing fails before upload", async () => {
  const video = join(root, "source.mp4");
  await writeFile(video, "source-video-bytes");
  const opts = {
    kind: "sfx" as const,
    endpoint: FAL_ENDPOINTS.audioSyncSfx,
    sourceVideoPath: video,
    prompt: "wind",
    seed: 3,
    durationS: 10,
    falKey: "test-key",
  };
  await expect(
    generateAudioWithFal({
      ...opts,
      beforeSubmit: () => {
        throw new Error("canceled");
      },
    }),
  ).rejects.toThrow("canceled");
  expect(transport.subscribe).not.toHaveBeenCalled();
  transport.storage.upload.mockClear();
  await expect(generateAudioWithFal({ ...opts, endpoint: FAL_ENDPOINTS.audioMusic })).rejects.toThrow(/immutable routing/);
  expect(transport.storage.upload).not.toHaveBeenCalled();
});

test("a missing reference refuses the render rather than renumbering the rest", async () => {
  const present = join(root, "hero.png");
  await writeFile(present, "hero");
  await expect(
    generateReferenceVideoWithFal({
      prompt: "<Picture 1> meets <Picture 2>",
      referenceImagePaths: [join(root, "gone.png"), present],
      falKey: "test-key",
    }),
  ).rejects.toThrow(/missing: gone\.png/);
  expect(transport.subscribe).not.toHaveBeenCalled();
});

test("text-to-video switches FAL prompt expansion off; image-to-video cannot", async () => {
  transport.subscribe.mockResolvedValue({ data: { video: { url: "https://fal.media/out.mp4" } } });
  await generateVideoWithFal({ modelId: FAL_ENDPOINTS.videoText, prompt: "exact words", falKey: "test-key" });
  expect(transport.subscribe.mock.calls[0][1].input).toMatchObject({ prompt: "exact words", prompt_expansion_mode: "disabled" });
  const frame = join(root, "start.png");
  await writeFile(frame, "frame");
  await generateVideoWithFal({ modelId: FAL_ENDPOINTS.videoFrames, prompt: "exact words", startFramePath: frame, falKey: "test-key" });
  expect(transport.subscribe.mock.calls[1][1].input).toMatchObject({ prompt_expansion_mode: "balanced" });
});
