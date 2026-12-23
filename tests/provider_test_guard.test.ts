import { describe, it, expect, vi, afterEach } from "vitest";
import { generateImageWithFal } from "../src/server/fal/client";
import { fal } from "@fal-ai/client";

vi.mock("@fal-ai/client", () => ({
  fal: {
    config: vi.fn(),
    storage: {
      upload: vi.fn().mockResolvedValue("https://storage.fal.example/test.png"),
    },
    subscribe: vi.fn().mockResolvedValue({
      data: { images: [{ url: "https://fal.example/image.png" }] },
    }),
  },
}));

describe("FAL endpoint agreement and provider guards", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("rejects edit endpoint with zero reference images", async () => {
    await expect(
      generateImageWithFal({
        modelId: "openai/gpt-image-2.6/sunburst/edit",
        prompt: "A concept still",
        referenceImagePaths: [],
        falKey: "test-fal-key",
      }),
    ).rejects.toThrow("FAL edit endpoint requires at least one reference image");
  });

  it("rejects text-to-image endpoint with reference images", async () => {
    await expect(
      generateImageWithFal({
        modelId: "openai/gpt-image-2.6/sunburst/text-to-image",
        prompt: "A concept still",
        referenceImagePaths: ["/path/to/ref.png"],
        falKey: "test-fal-key",
      }),
    ).rejects.toThrow("FAL text-to-image endpoint does not accept reference images");
  });

  it("permits text-to-image with zero reference images", async () => {
    const result = await generateImageWithFal({
      modelId: "openai/gpt-image-2.6/sunburst/text-to-image",
      prompt: "A concept still",
      falKey: "test-fal-key",
    });
    expect(result).toBe("https://fal.example/image.png");
    expect(fal.config).toHaveBeenCalledWith({ credentials: "test-fal-key" });
  });

  it("sends GPT Image 2.6 sides in multiples of 16, low reasoning and the picked quality", async () => {
    await generateImageWithFal({
      modelId: "openai/gpt-image-2.6/sunburst/text-to-image",
      prompt: "A concept still",
      aspectRatio: "16:9",
      resolution: "1080p",
      quality: "medium",
      falKey: "test-fal-key",
    });
    const [endpoint, call] = (fal.subscribe as any).mock.calls[0];
    expect(endpoint).toBe("openai/gpt-image-2.6/sunburst/text-to-image");
    expect(call.input).toMatchObject({ image_size: { width: 1920, height: 1072 }, quality: "medium", reasoning_effort: "low" });
  });
});
