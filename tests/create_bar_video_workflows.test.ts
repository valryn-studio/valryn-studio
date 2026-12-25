import { describe, it, expect } from "vitest";
import {
  musicEnginesOffered,
  speechEnginesOffered,
  selectedVideoWorkflow,
  videoWorkflowOptions,
  workflowChoice,
} from "../components/workspace/create-bar/video-workflows";

const kling = {
  id: "kling-4-5",
  name: "Kling 4.5",
  runtime: "fal" as const,
  conditioning: ["frames", "references"] as Array<"frames" | "references">,
};

describe("Create bar video workflow menu", () => {
  it("offers each H3 generator followed by its Turbo build, and neither on FAL", () => {
    expect(videoWorkflowOptions("local", []).map((o) => [o.name, o.generatorKind, !!o.turbo])).toEqual([
      ["MiniMax H3 Reference to Video", "references", false],
      ["MiniMax H3 Turbo Reference to Video", "references", true],
      ["MiniMax H3 Image to Video", "frames", false],
      ["MiniMax H3 Turbo Image to Video", "frames", true],
    ]);
    // FAL has no H3: only its plugins.
    expect(videoWorkflowOptions("fal", [])).toEqual([]);
  });

  it("selects the Turbo entry only for the built-in model", () => {
    const options = videoWorkflowOptions("local", [{ ...kling, runtime: "comfyui" as const }]);
    expect(selectedVideoWorkflow(options, { workflowId: null, generatorKind: "frames", turbo: true })?.key).toBe("h3:frames:turbo");
    expect(selectedVideoWorkflow(options, { workflowId: null, generatorKind: "frames", turbo: false })?.key).toBe("h3:frames");
    expect(selectedVideoWorkflow(options, { workflowId: "kling-4-5", generatorKind: "frames", turbo: true })?.turbo).toBeFalsy();
  });

  it("offers a plugin once per generator it has", () => {
    const options = videoWorkflowOptions("fal", [kling]);
    expect(options.filter((o) => o.workflowId === "kling-4-5").map((o) => [o.name, o.generatorKind])).toEqual([
      ["Kling 4.5 Reference to Video", "references"],
      ["Kling 4.5 Image to Video", "frames"],
    ]);
  });

  it("follows the bar's state, so a reopened References shot shows its workflow", () => {
    const options = videoWorkflowOptions("modal", []);
    expect(selectedVideoWorkflow(options, { workflowId: null, generatorKind: "references" })?.name).toBe("MiniMax H3 Reference to Video");
    expect(selectedVideoWorkflow(options, { workflowId: null, generatorKind: "frames" })?.name).toBe("MiniMax H3 Image to Video");
  });
});

describe("Create bar speech engines", () => {
  it("offers Breeze and Drama 3 for speech on every ComfyUI provider, Modal included", () => {
    for (const provider of ["local", "modal", "runninghub"]) {
      expect(speechEnginesOffered({ audioKind: "speech", provider }), provider).toEqual(["breeze", "drama"]);
    }
  });

  it("offers only Breeze for voice design: Drama 3 clones a voice but designs none", () => {
    for (const provider of ["local", "modal", "runninghub"]) {
      expect(speechEnginesOffered({ audioKind: "voice", provider }), provider).toEqual(["breeze"]);
    }
  });

  it("offers neither on FAL, which has no endpoint for them, or for music and sound", () => {
    expect(speechEnginesOffered({ audioKind: "speech", provider: "fal" })).toEqual([]);
    expect(speechEnginesOffered({ audioKind: "music", provider: "local" })).toEqual([]);
    expect(speechEnginesOffered({ audioKind: "sfx", provider: "modal" })).toEqual([]);
  });
});

describe("Create bar workflow choice", () => {
  const still = { id: "flux-still", name: "Flux Still", runtime: "fal" as const };
  const base = {
    isVideoMode: true,
    isImageMode: false,
    provider: "fal",
    modelLabel: "Built-in",
    videoWorkflows: [kling],
    imageWorkflows: [still],
    selectedWorkflowId: null,
    selectedImageWorkflowId: null,
    generatorKind: "frames" as const,
  };

  it("renders video with the built-in model until a plugin is picked, and on FAL, which has none, with its first plugin", () => {
    const local = workflowChoice({ ...base, provider: "local", videoWorkflows: [{ ...kling, runtime: "comfyui" }] });
    expect(local.activeWorkflow).toBeNull();
    expect(local.chipLabel).toBe("MiniMax H3 Image to Video");
    const onFal = workflowChoice({ ...base, videoWorkflows: [kling, { ...kling, id: "other", name: "Other" }] });
    expect(onFal.activeWorkflow?.id).toBe("kling-4-5");
    expect(onFal.selected?.workflowId).toBe("kling-4-5");
    expect(onFal.chipLabel).toBe("Kling 4.5 Image to Video");
    expect(workflowChoice({ ...base, videoWorkflows: [] }).activeWorkflow).toBeNull();
  });

  it("names the picked plugin for the generator showing", () => {
    const choice = workflowChoice({ ...base, selectedWorkflowId: "kling-4-5", generatorKind: "references" });
    expect(choice.activeWorkflow?.id).toBe("kling-4-5");
    expect(choice.chipLabel).toBe("Kling 4.5 Reference to Video");
  });

  it("offers stills a menu led by the built-in model, with Turbo off FAL", () => {
    const stills = { ...base, isVideoMode: false, isImageMode: true };
    expect(workflowChoice({ ...stills, imageWorkflows: [] })).toMatchObject({
      showMenu: false,
      chipLabel: "Built-in",
      activeImageWorkflow: null,
    });
    const local = workflowChoice({ ...stills, provider: "local", imageWorkflows: [], turbo: true });
    expect(local.options.map((o) => o.name)).toEqual(["Built-in", "Built-in Turbo"]);
    expect(local).toMatchObject({ showMenu: true, chipLabel: "Built-in Turbo" });
    const choice = workflowChoice({ ...stills, selectedImageWorkflowId: "flux-still" });
    expect(choice.options[0].name).toBe("Built-in");
    expect(choice.activeImageWorkflow?.id).toBe("flux-still");
    expect(choice.activeWorkflow).toBeNull();
  });

  it("offers speech and voices their engines in the menu where they apply", () => {
    const speech = { ...base, isVideoMode: false, isImageMode: false, provider: "local", modelLabel: "Qwen3-TTS" };
    expect(workflowChoice({ ...speech, speechEngines: [] })).toMatchObject({ showMenu: false, chipLabel: "Qwen3-TTS" });
    const off = workflowChoice({ ...speech, speechEngines: ["breeze", "drama"], speechEngine: "qwen" });
    expect(off.options.map((o) => o.name)).toEqual(["Qwen3-TTS", "Breeze TTS 2", "Drama 3"]);
    expect(off).toMatchObject({ showMenu: true, chipLabel: "Qwen3-TTS" });
    expect(workflowChoice({ ...speech, speechEngines: ["breeze", "drama"], speechEngine: "breeze" }).chipLabel).toBe("Breeze TTS 2");
    expect(workflowChoice({ ...speech, speechEngines: ["breeze", "drama"], speechEngine: "drama" }).chipLabel).toBe("Drama 3");
    expect(workflowChoice({ ...speech, speechEngines: ["breeze"] }).options.map((o) => o.name)).toEqual(["Qwen3-TTS", "Breeze TTS 2"]);
  });

  it("offers music ACE Music Flash and YuE2 on Local and Modal, and neither on FAL or RunningHub", () => {
    expect(musicEnginesOffered({ audioKind: "music", provider: "local" })).toEqual(["ace", "yue2"]);
    expect(musicEnginesOffered({ audioKind: "music", provider: "modal" })).toEqual(["ace", "yue2"]);
    expect(musicEnginesOffered({ audioKind: "music", provider: "fal" })).toEqual([]);
    expect(musicEnginesOffered({ audioKind: "music", provider: "runninghub" })).toEqual([]);
    expect(musicEnginesOffered({ audioKind: "speech", provider: "local" })).toEqual([]);
    const music = { ...base, isVideoMode: false, isImageMode: false, provider: "local", modelLabel: "ACE Music Flash" };
    const ace = workflowChoice({ ...music, musicEngines: ["ace", "yue2"], musicEngine: "ace" });
    expect(ace.options.map((o) => [o.name, o.musicEngine])).toEqual([
      ["ACE Music Flash", "ace"],
      ["YuE2", "yue2"],
    ]);
    expect(ace).toMatchObject({ showMenu: true, chipLabel: "ACE Music Flash" });
    // The project's YuE2 is where the chip starts.
    expect(workflowChoice({ ...music, musicEngines: ["ace", "yue2"], musicEngine: "yue2" }).chipLabel).toBe("YuE2");
    expect(workflowChoice({ ...music, provider: "modal", musicEngines: ["ace", "yue2"], musicEngine: "ace" })).toMatchObject({
      showMenu: true,
      chipLabel: "ACE Music Flash",
    });
  });

  it("ignores a plugin picked for another kind or provider", () => {
    expect(workflowChoice({ ...base, isVideoMode: false, isImageMode: false, selectedWorkflowId: "kling-4-5" }).activeWorkflow).toBeNull();
    expect(workflowChoice({ ...base, provider: "local", videoWorkflows: [], selectedWorkflowId: "gone" }).activeWorkflow).toBeNull();
  });
});
