import { describe, expect, it } from "vitest";
import { buildQwenImageGraph, QWEN_IMAGE_MAX_REFERENCE_IMAGES, QWEN_IMAGE_MODEL } from "../src/server/comfy/graphs/qwen_image";
import { reseedGraph } from "../src/server/comfy/reseed";
import { draftPanelPrompt } from "../src/prompt/panel-draft";
import { validateGraph } from "../src/server/comfy/preflight";

/*
  TextEncodeQwenImage21 as ComfyUI's /object_info reports it: `images` is a
  required autogrow input with a template whose minimum is zero.
*/
const QWEN_ENCODER_INFO = {
  TextEncodeQwenImage21: {
    input: {
      required: {
        clip: ["CLIP", {}],
        prompt: ["STRING", { multiline: true }],
        negative_prompt: ["STRING", { multiline: true }],
        resolution: ["INT", { default: 1024 }],
        images: [
          "COMFY_AUTOGROW_V3",
          { template: { input: { required: { image: ["IMAGE", {}] } }, names: ["image_1", "image_2"], min: 0 } },
        ],
      },
      optional: { vae: ["VAE"] },
    },
  },
};

describe("preflight of the Qwen encoder", () => {
  const encoderIssues = (graph: Record<string, any>, info: Record<string, any> = QWEN_ENCODER_INFO) =>
    validateGraph({ "20": graph["20"] }, info).filter((issue) => issue.node_id === "20");

  it("accepts a text-only still, whose autogrow input has no slots", () => {
    expect(encoderIssues(buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024 }))).toEqual([]);
  });

  it("accepts references supplied per slot", () => {
    const graph = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, referenceImages: ["/a.png", "/b.png"] });
    expect(encoderIssues(graph)).toEqual([]);
  });

  it("still enforces an autogrow minimum above zero", () => {
    const strict = structuredClone(QWEN_ENCODER_INFO) as any;
    strict.TextEncodeQwenImage21.input.required.images[1].template.min = 1;
    const issues = encoderIssues(buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024 }), strict);
    expect(issues.map((issue) => issue.detail)).toEqual(['"TextEncodeQwenImage21" needs at least 1 "images" input; got 0.']);
  });
});

const nodesOf = (graph: Record<string, any>, type: string) => Object.entries(graph).filter(([, node]) => node.class_type === type);

describe("Qwen Image 2.1 graph", () => {
  it("renders at the requested frame from an empty latent, never from the first reference", () => {
    const graph = buildQwenImageGraph({ prompt: "p", width: 1344, height: 768, referenceImages: ["/a.png"] });
    const [[, latent]] = nodesOf(graph, "EmptyLatentImage");
    expect(latent.inputs).toMatchObject({ width: 1344, height: 768 });
    const [[latentId]] = nodesOf(graph, "EmptyLatentImage");
    const [[, sampler]] = nodesOf(graph, "SamplerCustomAdvanced");
    expect(sampler.inputs.latent_image).toEqual([latentId, 0]);
  });

  it("wires references into the encoder's autogrow input in prompt order", () => {
    const graph = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, referenceImages: ["/a.png", "/b.png"] });
    const [[, encoder]] = nodesOf(graph, "TextEncodeQwenImage21");
    const loads = Object.fromEntries(nodesOf(graph, "LoadImage").map(([id, node]) => [id, node.inputs.image]));
    expect(loads[encoder.inputs["images.image_1"][0]]).toBe("/a.png");
    expect(loads[encoder.inputs["images.image_2"][0]]).toBe("/b.png");
    expect(encoder.inputs["images.image_3"]).toBeUndefined();
  });

  it("sends the prompt exactly as given", () => {
    const prompt = "  <image1> 母亲 sits by the lamp.\n\nNo text.  ";
    const graph = buildQwenImageGraph({ prompt, width: 1024, height: 1024 });
    const [[, encoder]] = nodesOf(graph, "TextEncodeQwenImage21");
    expect(encoder.inputs.prompt).toBe(prompt);
  });

  it("keeps its seed on noise_seed so a batch reseeds like every other graph", () => {
    const graph = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, seed: 1 });
    const reseeded = reseedGraph(graph, 99);
    const [[, noise]] = nodesOf(reseeded, "RandomNoise");
    expect(noise.inputs.noise_seed).toBe(99);
    expect(nodesOf(graph, "KSampler")).toHaveLength(0);
  });

  it("loads the Qwen checkpoint through its cache node", () => {
    const graph = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024 });
    const [[unetId, unet]] = nodesOf(graph, "UNETLoader");
    expect(unet.inputs.unet_name).toBe(QWEN_IMAGE_MODEL);
    const [[cacheId, cache]] = nodesOf(graph, "QwenImage21Cache");
    expect(cache.inputs.model).toEqual([unetId, 0]);
    const [[, guider]] = nodesOf(graph, "CFGGuider");
    expect(guider.inputs.model).toEqual([cacheId, 0]);
    expect(guider.inputs.cfg).toBe(1);
  });

  it("samples the base weights with no LoRA on the 40-step schedule", () => {
    const graph = buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, seed: 7, referenceImages: ["/a.png"] });
    expect(nodesOf(graph, "UNETLoader")[0][1].inputs.unet_name).toBe(QWEN_IMAGE_MODEL);
    expect(nodesOf(graph, "LoraLoaderModelOnly")).toHaveLength(0);
    expect(nodesOf(graph, "ManualSigmas")).toHaveLength(0);
    expect(nodesOf(graph, "QwenImage21Cache")[0][1].inputs.model).toEqual(["10", 0]);
    expect(nodesOf(graph, "BasicScheduler")[0][1].inputs.steps).toBe(40);
  });

  it("refuses more references than the model takes instead of trimming", () => {
    const refs = Array.from({ length: QWEN_IMAGE_MAX_REFERENCE_IMAGES + 1 }, (_, i) => `/r${i}.png`);
    expect(() => buildQwenImageGraph({ prompt: "p", width: 1024, height: 1024, referenceImages: refs })).toThrow(/at most 10/);
  });

  it("refuses a frame off the 32-pixel grid", () => {
    expect(() => buildQwenImageGraph({ prompt: "p", width: 1920, height: 1080 })).toThrow(/multiples of 32/);
  });
});

describe("storyboard prompt draft", () => {
  const references = [
    { role: "character" as const, name: "母亲" },
    { role: "location" as const, name: "老屋卧房" },
  ];

  it("names each reference by tag for Qwen and keeps asset names verbatim", () => {
    const prompt = draftPanelPrompt({
      slot: "start",
      description: "母亲 sits on the bed holding the baby.",
      references,
      referenceStyle: "tagged",
      aspectRatio: "16:9",
      shotSize: "medium",
      styleId: "cinematic",
    });
    expect(prompt).toContain("<image1> is the character 母亲");
    expect(prompt).toContain("<image2> is the location 老屋卧房");
    expect(prompt).toContain("母亲 sits on the bed holding the baby.");
    expect(prompt).toContain("Medium shot: the people are framed from the waist up.");
    // The camera leads: it comes before the references and the action.
    expect(prompt.indexOf("Medium shot")).toBeLessThan(prompt.indexOf("<image1> is the character"));
    expect(prompt).toContain("reference-sheet layout");
  });

  it("names references by position for models without tags", () => {
    const prompt = draftPanelPrompt({
      slot: "start",
      description: "d",
      references,
      referenceStyle: "ordinal",
      aspectRatio: "16:9",
    });
    expect(prompt).toContain("The first reference image is the character 母亲");
    expect(prompt).not.toContain("<image");
  });

  it("draws the closing frame as the same shot as the approved opening frame, keeping its framing", () => {
    const prompt = draftPanelPrompt({
      slot: "end",
      description: "She looks up at the lamp.",
      references: [{ role: "start_frame" }],
      referenceStyle: "tagged",
      aspectRatio: "16:9",
      shotSize: "close-up",
    });
    expect(prompt).toContain("The same shot as <image1>, moments later");
    expect(prompt).toContain("Keep the same location, camera position, lens, framing, lighting, and wardrobe as <image1>.");
    expect(prompt).toContain("The people are exactly the people in <image1>, each appearing once.");
    expect(prompt).not.toContain("is the character");
    expect(prompt).not.toContain("Close-up:");
  });

  it("tells a close shot's opening frame what fills the frame", () => {
    const prompt = draftPanelPrompt({
      slot: "start",
      description: "d",
      references,
      referenceStyle: "tagged",
      aspectRatio: "16:9",
      shotSize: "close-up",
    });
    expect(prompt).toContain("Close-up: the subject fills the frame.");
  });

  it("ends a moving shot's closing frame where the camera movement ends", () => {
    const draft = (cameraMotion: string) =>
      draftPanelPrompt({
        slot: "end",
        description: "d",
        references: [{ role: "start_frame" }],
        referenceStyle: "tagged",
        aspectRatio: "16:9",
        cameraMotion,
      });
    expect(draft("push in")).toContain("The camera has pushed in from <image1>");
    expect(draft("pull out")).toContain("framed noticeably wider");
    expect(draft("static")).toContain("Keep the same location, camera position");
  });
});
