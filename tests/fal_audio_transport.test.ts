import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const transport = vi.hoisted(() => ({ config: vi.fn(), subscribe: vi.fn(), storage: { upload: vi.fn() } }));
vi.mock("@fal-ai/client", () => ({ fal: transport }));
const {
  cloneVoiceWithFal,
  designVoiceWithFal,
  generateAudioWithFal,
  generateImageWithFal,
  generateImageWithFalWorkflow,
  generateSpeechWithFal,
  generateVideoWithFalWorkflow,
} = await import("../src/server/fal/client");
const { FAL_ENDPOINTS } = await import("../src/providers/fixtures");
const { getWorkflowPlugin } = await import("../src/server/workflows/plugins");
const { estimateFalAudioCost } = await import("../src/providers/fal-cost");
/** A shipped FAL plugin's endpoints, as a queued job carries them. */
function shipped(id: string) {
  const runtime = getWorkflowPlugin(id)!.runtime;
  if (runtime.type !== "fal") throw new Error(`${id} is not a FAL plugin`);
  const { text, frames, references } = runtime.endpoints;
  const sent = (entry: typeof text) => ({ endpoint: entry?.endpoint ?? "", body: entry?.input ?? {} });
  return { text: sent(text), frames: sent(frames), references: sent(references) };
}
const happyWan = shipped("happywan");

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
    generateVideoWithFalWorkflow({
      ...happyWan.references,
      values: { prompt: "<Picture 1> meets <Picture 2>", duration_s: 5, resolution: "480p" },
      referenceImagePaths: [join(root, "gone.png"), present],
      falKey: "test-key",
    }),
  ).rejects.toThrow(/missing: gone\.png/);
  expect(transport.subscribe).not.toHaveBeenCalled();
});

test("HappyWan is sent the authored prompt byte-for-byte, its frames uploaded and nothing it was not given", async () => {
  transport.subscribe.mockResolvedValue({ data: { video: { url: "https://fal.media/out.mp4" } } });
  const values = { prompt: "  exact words\n", seed: 7, duration_s: 2, resolution: "480p", aspect_ratio: "16:9" };
  await generateVideoWithFalWorkflow({ ...happyWan.text, values, falKey: "test-key" });
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    "alibaba/happy-wan/text-to-video",
    expect.objectContaining({
      input: { prompt: "  exact words\n", duration: 2, resolution: "480p", aspect_ratio: "16:9", audio: true },
    }),
  );
  const frame = join(root, "start.png");
  await writeFile(frame, "frame");
  transport.storage.upload.mockResolvedValue("https://fal.media/start.png");
  await generateVideoWithFalWorkflow({ ...happyWan.frames, values, startFramePath: frame, falKey: "test-key" });
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    "alibaba/happy-wan/image-to-video",
    expect.objectContaining({
      input: {
        prompt: "  exact words\n",
        start_image_url: "https://fal.media/start.png",
        duration: 2,
        resolution: "480p",
        audio: true,
      },
    }),
  );
});

test("MiniMax H3 is sent the authored prompt with FAL's rewriting off, and its clips uploaded as video references", async () => {
  const h3 = shipped("minimax-h3");
  transport.subscribe.mockResolvedValue({ data: { video: { url: "https://fal.media/out.mp4" } } });
  const values = { prompt: "  exact words\n", seed: 7, duration_s: 5, resolution: "480P", aspect_ratio: "16:9" };
  const sent = { prompt: "  exact words\n", seed: 7, duration: 5, resolution: "480P", prompt_expansion_mode: "disabled" };
  await generateVideoWithFalWorkflow({ ...h3.text, values, falKey: "test-key" });
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    "minimax/h3/text-to-video",
    expect.objectContaining({ input: { ...sent, aspect_ratio: "16:9" } }),
  );
  const file = join(root, "clip.mp4");
  await writeFile(file, "clip");
  transport.storage.upload.mockResolvedValue("https://fal.media/file");
  await generateVideoWithFalWorkflow({ ...h3.frames, values, startFramePath: file, endFramePath: file, falKey: "test-key" });
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    "minimax/h3/image-to-video",
    expect.objectContaining({ input: { ...sent, image_url: "https://fal.media/file", end_image_url: "https://fal.media/file" } }),
  );
  await generateVideoWithFalWorkflow({
    ...h3.references,
    values,
    referenceImagePaths: [file],
    referenceVideoPaths: [file],
    falKey: "test-key",
  });
  expect(transport.subscribe).toHaveBeenLastCalledWith(
    "minimax/h3/reference-to-video",
    expect.objectContaining({
      input: {
        ...sent,
        aspect_ratio: "16:9",
        reference_image_urls: ["https://fal.media/file"],
        reference_video_urls: ["https://fal.media/file"],
      },
    }),
  );
});

test("Nano Banana 3 edits from uploaded references and returns the cost FAL reports, or none", async () => {
  const reference = join(root, "hero.png");
  await writeFile(reference, "hero");
  transport.storage.upload.mockResolvedValue("https://fal.media/hero.png");
  transport.subscribe.mockResolvedValue({ data: { images: [{ url: "https://fal.media/still.png" }], usage: { cost: 0.0432 } } });
  const render = () =>
    generateImageWithFalWorkflow({
      ...shipped("nano-banana-3").references,
      values: { prompt: " exact\n", seed: 9, resolution: "1K", aspect_ratio: "16:9" },
      referenceImagePaths: [reference],
      falKey: "test-key",
    });
  expect(await render()).toEqual({ imageUrl: "https://fal.media/still.png", costUsd: 0.0432 });
  expect(transport.subscribe).toHaveBeenCalledWith(
    "google/nano-banana-3/edit",
    expect.objectContaining({
      input: {
        prompt: " exact\n",
        image_urls: ["https://fal.media/hero.png"],
        resolution: "1K",
        aspect_ratio: "16:9",
        seed: 9,
        num_images: 1,
        output_format: "png",
      },
    }),
  );
  transport.subscribe.mockResolvedValue({ data: { images: [{ url: "https://fal.media/still.png" }] } });
  expect((await render()).costUsd).toBeNull();
});

test("a job canceled while its files upload is never sent to FAL, whatever it makes", async () => {
  const file = join(root, "input.png");
  await writeFile(file, "input");
  const stop = {
    falKey: "test-key",
    beforeSubmit: () => {
      throw new Error("canceled");
    },
  };
  const values = { prompt: "p", seed: 1, resolution: "480p", aspect_ratio: "16:9" };
  const calls = {
    clone: () => cloneVoiceWithFal({ samplePath: file, transcript: "t", ...stop }),
    speech: () => generateSpeechWithFal({ text: "t", embeddingPath: file, transcript: "t", ...stop }),
    design: () => designVoiceWithFal({ text: "t", description: "d", ...stop }),
    still: () => generateImageWithFal({ prompt: "p", referenceImagePaths: [file], ...stop }),
    "workflow still": () =>
      generateImageWithFalWorkflow({ ...shipped("nano-banana-3").references, values, referenceImagePaths: [file], ...stop }),
    "workflow take": () =>
      generateVideoWithFalWorkflow({ ...happyWan.frames, values: { ...values, duration_s: 5 }, startFramePath: file, ...stop }),
  };
  for (const [name, call] of Object.entries(calls)) await expect(call(), name).rejects.toThrow("canceled");
  expect(transport.storage.upload).toHaveBeenCalledTimes(5);
  expect(transport.subscribe).not.toHaveBeenCalled();
});
