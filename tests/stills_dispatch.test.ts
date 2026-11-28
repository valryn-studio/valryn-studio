import { describe, expect, it } from "vitest";
import { validateWorkerDispatch } from "../src/server/queue/dispatch-rules";

/*
  The worker refuses a queued still whose routing names a model the backend
  does not render: Qwen Image 2.1 and its Turbo build are the ComfyUI stills
  models, and any other name is refused rather than drawn as one of them.
*/
describe("dispatch of a queued still", () => {
  const still = (model_id: string) => ({
    folder: { target_id: null, target_kind: null, subfolder: "images", role: "view" },
    routing: { schema_version: 2, provider: "local", connection_id: "local-default", model_id },
  });

  it("accepts Qwen Image and Qwen Image Turbo on ComfyUI", () => {
    expect(() => validateWorkerDispatch("image_generate", still("qwen-image-2.1"), "local")).not.toThrow();
    expect(() => validateWorkerDispatch("image_generate", still("qwen-image-2.1-turbo"), "local")).not.toThrow();
  });

  it("refuses any other stills model", () => {
    expect(() => validateWorkerDispatch("image_generate", still("qwen-image-3"), "local")).toThrow(/not supported/);
  });
});
