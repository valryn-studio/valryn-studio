import { describe, it, expect } from "vitest";
import { resolveImageDestination, IMAGE_DESTINATION_ERROR } from "../src/server/queue/destination";
import { validateWorkerDispatch } from "../src/server/queue/dispatch-rules";
import { localOutputFilename } from "../src/server/queue/outputs";

/**
 * A still names its library before it is generated.
 *
 * `asset_id` files it under an asset; `sketch: true` files it into the unsorted
 * Media library, which is a destination chosen on purpose. Neither is a bug,
 * and it has to be caught in two places for two different reasons: at the API
 * so it never costs GPU seconds, and at the worker so no other caller can slip
 * past it. Both call this one function, and this test is what keeps the second
 * enforcement point from quietly becoming decorative.
 */
describe("image destination", () => {
  it("binds to an asset when one is named", () => {
    expect(resolveImageDestination({ asset_id: "asset-1" })).toEqual({
      asset_id: "asset-1",
      media_library: false,
      role: "view",
    });
  });

  it("binds to the Media library on an explicit opt-in", () => {
    expect(resolveImageDestination({ sketch: true })).toEqual({
      asset_id: null,
      media_library: true,
      role: "view",
    });
  });

  it("refuses a job that named neither", () => {
    expect(resolveImageDestination({})).toBeNull();
    expect(resolveImageDestination({ asset_id: null, sketch: false })).toBeNull();
  });

  it("never invents an asset from a prompt", () => {
    // The fallback that named an asset from the first characters of a prompt is
    // worse than leaving the still unsorted, because it looks filed.
    const prompt = "Elaine at the window";
    expect(resolveImageDestination({ sketch: true, prompt } as never)?.asset_id).toBeNull();
    expect(resolveImageDestination({ prompt } as never)).toBeNull();
  });

  it("is behaviorally enforced by the worker before dispatch", () => {
    const fal = (model_id: string) => ({ schema_version: 2, provider: "fal", model_id });
    expect(() => validateWorkerDispatch("image_generate", {}, "local")).toThrow(IMAGE_DESTINATION_ERROR);
    expect(() =>
      validateWorkerDispatch("image_generate", { sketch: true, routing: fal("openai/gpt-image-2.6/sunburst/text-to-image") }, "fal"),
    ).not.toThrow();
    expect(() =>
      validateWorkerDispatch("video_generate", { mode: "Ref2VA", routing: fal("minimax/h3/reference-to-video") }, "fal"),
    ).toThrow(/only with a workflow plugin/);
    expect(() => validateWorkerDispatch("video_generate", { mode: "Ref2VA" }, "fal")).toThrow(/no routing/);
  });

  it("reduces backend-controlled names to a generated basename and safe extension", () => {
    for (const hostile of ["x_/../../../../package.json", "..\\..\\secret.png", "C:\\Windows\\file.jpg", "\\\\host\\share\\clip.webm"]) {
      const name = localOutputFilename(hostile);
      expect(name).toMatch(/^[0-9a-f-]+\.(bin|png|jpg|webm)$/);
      expect(name).not.toContain("/");
      expect(name).not.toContain("\\");
      expect(name).not.toContain("..");
    }
  });

  it("keeps ComfyUI SaveAudio's FLAC, so audio lands as audio and not as an unknown image", () => {
    expect(localOutputFilename("Valryn_Speech_00001_.flac")).toMatch(/^[0-9a-f-]+\.flac$/);
  });
});
