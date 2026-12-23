import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { buildQwenImageGraph, QWEN_IMAGE_MODEL, QWEN_IMAGE_MAX_REFERENCE_IMAGES } from "../src/server/comfy/graphs/qwen_image";
import { buildH3BaseGraph } from "../src/server/comfy/graphs/h3_base";
import { buildH3Ref2VAGraph } from "../src/server/comfy/graphs/h3_ref2va";
import { buildYuE2Graph, buildYuE2PlanGraph, YUE2_CHECKPOINT, YUE2_PLAN_NODE } from "../src/server/comfy/graphs/yue2";
import { buildAceMusicFlashGraph, ACE_MUSIC_CHECKPOINT, ACE_MUSIC_MAX_DURATION_S } from "../src/server/comfy/graphs/ace_music_flash";
import { validateGraph } from "../src/server/comfy/preflight";
import { H3_VIDEO_QUALITIES, isValidFrameLength, resolveImageDimensions, resolveVideoDimensions } from "../src/media/dims";

/**
 * The vendor workflow export is the ground truth for node input names. These
 * tests read it directly, so a future ComfyUI rename fails here rather than in
 * a two-minute render.
 */
/**
 * Every node in a vendor export, top level and inside subgraph definitions.
 *
 * The T2V and I2V templates wrap the whole pipeline in one subgraph, so a
 * reader that only walked `data.nodes` found a SaveVideo, a ResolutionSelector
 * and three MarkdownNotes and none of the nodes the graph is actually made of.
 */
function vendorNodes(fileName: string): any[] {
  const file = path.resolve(__dirname, `../workflow/${fileName}`);
  const data = JSON.parse(fs.readFileSync(file, "utf-8"));
  const subgraphs = data.definitions?.subgraphs || [];
  return [...(data.nodes || []), ...subgraphs.flatMap((sg: any) => sg.nodes || [])];
}

/*
  Input names as a live ComfyUI reports them (/object_info, captured into
  tests/fixtures/comfy-object-info.json with its version). Current template
  exports list only the inputs a link or the subgraph reaches, so a plain
  widget such as ref_image_size or weight_dtype is in `widgets_values` but not
  named; the capture names every input of the node types our builders use.
*/
const LIVE_INPUTS: Record<string, { required: string[]; optional: string[] }> = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "fixtures/comfy-object-info.json"), "utf-8"),
).nodes;

/** The inputs a node type takes: what the template names, and the live names of any it leaves out. */
function declaredInputs(node: any): string[] {
  const live = LIVE_INPUTS[node.type];
  return [...(node.inputs || []).map((i: any) => i.name), ...(live ? [...live.required, ...live.optional] : [])];
}

function vendorNodeInputs(type: string, fileName = "Minimax H3 Reference to Video.json"): string[] {
  const node = vendorNodes(fileName).find((n: any) => n.type === type);
  if (!node) throw new Error(`${type} not present in ${fileName}`);
  return declaredInputs(node);
}

/** A minimal /object_info shaped from the vendor workflow, for validateGraph. */
function objectInfoFromVendor(): Record<string, any> {
  const info: Record<string, any> = {};

  for (const node of [...vendorNodes("Minimax H3 Reference to Video.json"), ...vendorNodes("Minimax H3 Image to Video.json")]) {
    if (!node.type || info[node.type]) continue;
    const required: Record<string, any> = {};
    const optional: Record<string, any> = {};
    const live = LIVE_INPUTS[node.type];
    for (const name of declaredInputs(node)) {
      // Dynamic reference groups are declared under the group name, and are
      // optional — a Ref2VA job may legitimately supply no video or audio.
      if (String(name).includes(".")) {
        optional[String(name).split(".")[0]] = [[]];
      } else if (live?.optional.includes(name)) {
        optional[name] = [[]];
      } else {
        required[name] = [[]];
      }
    }
    info[node.type] = { input: { required, optional } };
  }

  // Loaders advertise the files present on the backend.
  info["UNETLoader"] = {
    input: {
      required: {
        unet_name: [["minimax_h3_ref2va_pruned_int8_convrot.safetensors", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"]],
        weight_dtype: [["default"]],
      },
      optional: {},
    },
  };
  info["CLIPLoader"] = {
    input: {
      required: {
        clip_name: [["qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"]],
        type: [["minimax"]],
        device: [["default"]],
      },
      optional: {},
    },
  };
  info["VAELoader"] = {
    input: {
      required: {
        vae_name: [["minimax_h3_video_vae_int8_convrot.safetensors", "minimax_h3_audio_vae_fp32.safetensors"]],
      },
      optional: {},
    },
  };
  info["LoadImage"] = { input: { required: { image: [[]] }, optional: {} } };
  info["LoadAudio"] = { input: { required: { audio: [[]] }, optional: {} } };
  info["VAEDecodeAudio"] = { input: { required: { samples: [[]], vae: [[]] }, optional: {} } };
  info["VAEDecode"] = { input: { required: { samples: [[]], vae: [[]] }, optional: {} } };

  return info;
}

describe("H3 Ref2VA graph", () => {
  it("anchors the shot's speech without requiring a frame or consuming a reference slot", () => {
    const guided = buildH3Ref2VAGraph({ prompt: "Speak", imageReferences: [], guideAudioFilename: "/data/assets/p1/speech.mp3" });
    expect(guided["82"]).toMatchObject({ class_type: "LoadAudio", inputs: { audio: "/data/assets/p1/speech.mp3" } });
    expect(guided["36"]).toMatchObject({ class_type: "MiniMaxH3AddGuide", inputs: { audio: ["82", 0], frame_idx: 0 } });
    expect(guided["35"].inputs.conditioning).toEqual(["36", 0]);
    expect(guided["40"].inputs.latent_image).toEqual(["30", 1]);
  });
  const graph = buildH3Ref2VAGraph({
    prompt: "<Subject 1> Elaine steps onto the platform.",
    duration_s: 6,
    seed: 42,
    imageReferences: [
      { filename: "elaine_face.png", role: "face", labelIndex: 1 },
      { filename: "elaine_body.png", role: "full_body", labelIndex: 2 },
      { filename: "station.png", role: "location", labelIndex: 3 },
    ],
  });

  it("uses the node input names the vendor workflow declares", () => {
    const declared = vendorNodeInputs("MiniMaxH3ReferenceToVideo");
    for (const key of Object.keys(graph["30"].inputs)) {
      expect(declared).toContain(key);
    }
  });

  it("feeds the H3 node both VAEs, not only the decoders", () => {
    expect(graph["30"].inputs.vae).toEqual(["12", 0]);
    expect(graph["30"].inputs.audio_vae).toEqual(["13", 0]);
  });

  it("wires reference images to zero-indexed dotted inputs", () => {
    expect(graph["30"].inputs["ref_images.ref_image_0"]).toEqual(["100", 0]);
    expect(graph["30"].inputs["ref_images.ref_image_1"]).toEqual(["101", 0]);
    expect(graph["30"].inputs["ref_images.ref_image_2"]).toEqual(["102", 0]);
    expect(graph["100"].inputs.image).toBe("elaine_face.png");
  });

  it("names the scheduler input 'scheduler', not 'scheduler_name'", () => {
    expect(graph["21"].inputs.scheduler).toBeDefined();
    expect(graph["21"].inputs.scheduler_name).toBeUndefined();
  });

  it("snaps length to the 17k+5 grid", () => {
    expect(isValidFrameLength(graph["30"].inputs.length)).toBe(true);
    expect(graph["30"].inputs.length).toBe(158);
  });

  it("accepts every supported video frame and rejects anything else", () => {
    for (const aspect of ["16:9", "9:16"] as const) {
      for (const quality of H3_VIDEO_QUALITIES) {
        const dims = resolveVideoDimensions(aspect, quality);
        const built = buildH3Ref2VAGraph({
          prompt: "x",
          width: dims.width,
          height: dims.height,
          imageReferences: [],
        });
        expect(built["30"].inputs.width).toBe(dims.width);
      }
    }
    expect(() => buildH3Ref2VAGraph({ prompt: "x", width: 1280, height: 720, imageReferences: [] })).toThrow(/multiples of 32/);
  });

  it("emits legal dimensions", () => {
    expect(graph["30"].inputs.width % 32).toBe(0);
    expect(graph["30"].inputs.height % 32).toBe(0);
  });

  it("retains the audio branch through to the muxed file", () => {
    expect(graph["51"].class_type).toBe("VAEDecodeAudio");
    expect(graph["60"].inputs.audio).toEqual(["51", 0]);
    expect(graph["70"].class_type).toBe("SaveVideo");
  });

  it("passes preflight validation against the vendor node schemas", () => {
    const issues = validateGraph(graph, objectInfoFromVendor());
    expect(issues).toEqual([]);
  });

  it("refuses to exceed the 12-file reference budget", () => {
    expect(() =>
      buildH3Ref2VAGraph({
        prompt: "x",
        imageReferences: Array.from({ length: 9 }, (_, i) => ({
          filename: `img${i}.png`,
          role: "face" as const,
          labelIndex: i + 1,
        })),
        audioReferences: Array.from({ length: 3 }, (_, i) => ({ filename: `a${i}.wav`, labelIndex: i + 1 })),
        videoReferences: [{ filename: "v.mp4", labelIndex: 1 }],
      }),
    ).toThrow(/budget exceeded/i);
  });
});

describe("H3 base graph", () => {
  /**
   * Captured from a live ComfyUI /object_info. This node differs from the
   * Ref2VA node in two ways that are easy to get wrong: it takes no audio_vae,
   * and its anchors are first_frame / last_frame.
   */
  const IMAGE_TO_VIDEO_CONTRACT = {
    required: ["clip", "vae", "prompt", "width", "height", "length"],
    optional: ["first_frame", "last_frame"],
  };

  it("uses the node input names the vendored I2V template declares", () => {
    const declared = vendorNodeInputs("MiniMaxH3ImageToVideo", "Minimax H3 Image to Video.json");
    const graph = buildH3BaseGraph({
      prompt: "x",
      mode: "FL2VA",
      startFrameFilename: "start.png",
      endFrameFilename: "end.png",
    });
    for (const key of Object.keys(graph["30"].inputs)) {
      expect(declared).toContain(key);
    }
    // And the hand-written contract above has not drifted from the export.
    for (const key of [...IMAGE_TO_VIDEO_CONTRACT.required, ...IMAGE_TO_VIDEO_CONTRACT.optional]) {
      expect(declared).toContain(key);
    }
  });

  it("uses the node input names the vendored T2V template declares", () => {
    const declared = vendorNodeInputs("MiniMaxH3ImageToVideo", "Minimax H3 Text to Video.json");
    const graph = buildH3BaseGraph({ prompt: "The platform empties.", mode: "T2VA" });
    for (const key of Object.keys(graph["30"].inputs)) {
      expect(declared).toContain(key);
    }
    // T2VA supplies no anchors, which is what distinguishes it from FL2VA.
    expect(graph["30"].inputs.first_frame).toBeUndefined();
    expect(graph["30"].inputs.last_frame).toBeUndefined();
  });

  it("uses only inputs the node actually declares", () => {
    const graph = buildH3BaseGraph({
      prompt: "The platform empties.",
      mode: "FL2VA",
      startFrameFilename: "start.png",
      endFrameFilename: "end.png",
    });

    const declared = [...IMAGE_TO_VIDEO_CONTRACT.required, ...IMAGE_TO_VIDEO_CONTRACT.optional];
    for (const key of Object.keys(graph["30"].inputs)) {
      expect(declared).toContain(key);
    }
    for (const key of IMAGE_TO_VIDEO_CONTRACT.required) {
      expect(graph["30"].inputs[key]).toBeDefined();
    }
  });

  it("names the anchors first_frame and last_frame", () => {
    const graph = buildH3BaseGraph({
      prompt: "x",
      mode: "FL2VA",
      startFrameFilename: "start.png",
      endFrameFilename: "end.png",
    });

    /*
      Each anchor goes straight from its LoadImage into the node, with nothing
      resizing it on the way. The node calls `common_upscale` itself, per slot
      and asymmetrically — stretch for the geometry anchor, cover-crop for the
      follower — so anything here would resample twice and flatten that choice.
    */
    const first = graph["30"].inputs.first_frame;
    const last = graph["30"].inputs.last_frame;
    expect(graph[first[0]].class_type).toBe("LoadImage");
    expect(graph[last[0]].class_type).toBe("LoadImage");
    expect(graph[first[0]].inputs.image).toBe("start.png");
    expect(graph[last[0]].inputs.image).toBe("end.png");
    const scalers = Object.values(graph).filter((n: any) => n.class_type === "ImageScale");
    expect(scalers).toEqual([]);
    expect(graph["30"].inputs.start_image).toBeUndefined();
    expect(graph["30"].inputs.end_image).toBeUndefined();
  });

  it("passes no audio_vae to the node but still decodes audio downstream", () => {
    const graph = buildH3BaseGraph({ prompt: "x", duration_s: 8 });

    expect(graph["30"].inputs.audio_vae).toBeUndefined();
    expect(graph["51"].class_type).toBe("VAEDecodeAudio");
    expect(graph["51"].inputs.vae).toEqual(["13", 0]);
    expect(graph["60"].inputs.audio).toEqual(["51", 0]);
    expect(isValidFrameLength(graph["30"].inputs.length)).toBe(true);
  });

  it("anchors guide audio and the opening frame together at frame zero", () => {
    const graph = buildH3BaseGraph({
      prompt: "Mother speaks naturally.",
      mode: "I2VA",
      startFrameFilename: "opening.png",
      guideAudioFilename: "voice.mp3",
    });

    expect(graph["30"].inputs.first_frame).toBeUndefined();
    expect(graph["36"]).toMatchObject({
      class_type: "MiniMaxH3AddGuide",
      inputs: {
        positive: ["30", 0],
        vae: ["12", 0],
        audio_vae: ["13", 0],
        latent: ["30", 1],
        image: ["80", 0],
        audio: ["82", 0],
        frame_idx: 0,
      },
    });
    expect(graph["35"].inputs.conditioning).toEqual(["36", 0]);
    expect(graph["82"]).toEqual({ class_type: "LoadAudio", inputs: { audio: "voice.mp3" } });
  });

  it("requires an opening frame when guide audio is configured", () => {
    expect(() => buildH3BaseGraph({ prompt: "x", guideAudioFilename: "voice.mp3" })).toThrow(
      "MiniMax H3 guide audio requires an opening frame anchor.",
    );
  });

  it("emits no anchors at all in T2VA", () => {
    const graph = buildH3BaseGraph({ prompt: "x", mode: "T2VA" });
    expect(graph["30"].inputs.first_frame).toBeUndefined();
    expect(graph["30"].inputs.last_frame).toBeUndefined();
  });
});

describe("Qwen Image graph", () => {
  /*
    Checked against the vendored template like the H3 graphs, so a ComfyUI
    rename in the stills pipeline fails the build rather than a render.
  */
  it("uses the node input names the vendored Qwen template declares", () => {
    const graph = buildQwenImageGraph({ prompt: "portrait of Elaine", width: 1344, height: 768, referenceImages: ["face_ref.png"] });
    const vendorTypes = new Map<string, string[]>();
    for (const node of vendorNodes("Qwen 2.1 Reference to Image.json")) {
      if (!node.type || vendorTypes.has(node.type)) continue;
      vendorTypes.set(node.type, declaredInputs(node));
    }

    let checked = 0;
    for (const node of Object.values(graph) as any[]) {
      const declared = vendorTypes.get(node.class_type);
      if (!declared) continue;
      for (const key of Object.keys(node.inputs || {})) {
        // Autogrow slots ("images.image_1") are declared by their group name.
        const group = key.split(".")[0];
        expect(
          declared.includes(key) || declared.includes(group) || declared.some((d) => d.startsWith(`${group}.`)),
          `${node.class_type}.${key}`,
        ).toBe(true);
      }
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  it("loads the Qwen Image 2.1 checkpoint", () => {
    const graph = buildQwenImageGraph({ prompt: "x", width: 1024, height: 1024 });
    const unet = Object.values(graph).find((n: any) => n.class_type === "UNETLoader") as any;
    expect(unet.inputs.unet_name).toBe(QWEN_IMAGE_MODEL);
    expect(QWEN_IMAGE_MODEL).toBe("qwen_image_2.1_int8_convrot.safetensors");
  });

  it("refuses off-grid dimensions instead of silently rounding them", () => {
    expect(() => buildQwenImageGraph({ prompt: "x", width: 1000, height: 1500 })).toThrow(/multiples of 32/);
  });

  it("accepts every supported image and video frame", () => {
    for (const aspect of ["16:9", "9:16"] as const) {
      const frames = [
        ...(["1080p", "2K"] as const).map((q) => resolveImageDimensions(aspect, q)),
        ...H3_VIDEO_QUALITIES.map((q) => resolveVideoDimensions(aspect, q)),
      ];
      for (const dims of frames) {
        const graph = buildQwenImageGraph({ prompt: "x", width: dims.width, height: dims.height });
        expect(graph["40"].inputs.width).toBe(dims.width);
        expect(graph["40"].inputs.height).toBe(dims.height);
      }
    }
  });
});

describe("no negative prompt text anywhere", () => {
  it("never routes text into a negative conditioning slot", () => {
    const graphs = [buildH3BaseGraph({ prompt: "a" }), buildH3Ref2VAGraph({ prompt: "a", imageReferences: [] })];

    for (const graph of graphs) {
      for (const node of Object.values(graph) as any[]) {
        const negative = node.inputs?.negative;
        if (negative === undefined) continue;

        // CFGGuider structurally requires the slot. It may only ever be fed a
        // zeroed tensor — never an encoded string.
        expect(Array.isArray(negative)).toBe(true);
        const source = graph[negative[0]];
        expect(source.class_type).toBe("ConditioningZeroOut");
      }
    }
  });

  it("encodes exactly one text prompt in the Qwen graph, with an empty and inert negative", () => {
    const graph = buildQwenImageGraph({ prompt: "portrait", width: 1024, height: 1024 });
    const encoders = Object.values(graph).filter((n: any) => n.class_type === "TextEncodeQwenImage21");
    expect(encoders).toHaveLength(1);
    expect((encoders[0] as any).inputs.prompt).toBe("portrait");
    // The encoder's negative output feeds the guider only structurally: its
    // text is empty and cfg 1 skips it.
    expect((encoders[0] as any).inputs.negative_prompt).toBe("");
    const guider = Object.values(graph).find((n: any) => n.class_type === "CFGGuider") as any;
    expect(guider.inputs.cfg).toBe(1);
  });

  it("exposes no guidance_scale on any H3 node", () => {
    const graphs = [buildH3BaseGraph({ prompt: "a" }), buildH3Ref2VAGraph({ prompt: "a", imageReferences: [] })];
    for (const graph of graphs) {
      for (const node of Object.values(graph) as any[]) {
        for (const key of Object.keys(node.inputs || {})) {
          expect(key).not.toMatch(/guidance|negative/i);
        }
      }
    }
  });
});

describe("Ref2VA refuses more references than it can wire", () => {
  /*
    The per-kind limits used to be `.slice(0, MAX)`. Ten pictures wired nine and
    dropped the tenth silently, while the prompt — sent byte-for-byte — still
    said `<Picture 10>`: a paid render answering a question about a picture the
    model never received. Refusing is the only honest option, because the
    builder may not edit the prompt to match what it managed to wire.
  */
  const pictures = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      filename: `img${i + 1}.png`,
      role: "character" as const,
      labelIndex: i + 1,
    }));

  it("wires every picture when the count is within the cap", () => {
    const graph = buildH3Ref2VAGraph({
      prompt: "x",
      width: 1344,
      height: 768,
      imageReferences: pictures(9),
    });
    const wired = Object.keys(graph["30"].inputs).filter((k) => k.startsWith("ref_images."));
    expect(wired).toHaveLength(9);
  });

  it("refuses a tenth picture instead of dropping it", () => {
    expect(() => buildH3Ref2VAGraph({ prompt: "<Picture 10>", width: 1344, height: 768, imageReferences: pictures(10) })).toThrow(
      /at most 9 image references; got 10/,
    );
  });

  it("refuses a fourth reference video and a fourth reference audio", () => {
    expect(() =>
      buildH3Ref2VAGraph({
        prompt: "x",
        width: 1344,
        height: 768,
        imageReferences: [],
        videoReferences: Array.from({ length: 4 }, (_, i) => ({ filename: `v${i}.mp4`, labelIndex: i + 1 })),
      }),
    ).toThrow(/at most 3 video references; got 4/);

    expect(() =>
      buildH3Ref2VAGraph({
        prompt: "x",
        width: 1344,
        height: 768,
        imageReferences: [],
        audioReferences: Array.from({ length: 4 }, (_, i) => ({ filename: `a${i}.wav`, labelIndex: i + 1 })),
      }),
    ).toThrow(/at most 3 audio references; got 4/);
  });
});

describe("Qwen gives every reference image its own loader", () => {
  const refs = (n: number) => Array.from({ length: n }, (_, i) => `ref${i + 1}.png`);

  it.each([1, 4, QWEN_IMAGE_MAX_REFERENCE_IMAGES])("wires each of %i references exactly once", (count) => {
    const graph = buildQwenImageGraph({ prompt: "x", width: 1344, height: 768, referenceImages: refs(count) });
    const loads = Object.entries(graph).filter(([, node]: any) => node.class_type === "LoadImage");
    expect(loads).toHaveLength(count);
    const encoder = Object.values(graph).find((n: any) => n.class_type === "TextEncodeQwenImage21") as any;
    const slots = Object.keys(encoder.inputs).filter((key) => key.startsWith("images."));
    expect(slots).toHaveLength(count);
    // No node referenced by another is missing.
    for (const [, node] of Object.entries(graph) as any) {
      for (const value of Object.values(node.inputs || {})) {
        if (Array.isArray(value) && typeof value[0] === "string") {
          expect(graph[value[0]], `dangling reference to ${value[0]}`).toBeTruthy();
        }
      }
    }
  });

  it("refuses one reference past the cap instead of dropping it", () => {
    expect(() =>
      buildQwenImageGraph({ prompt: "x", width: 1344, height: 768, referenceImages: refs(QWEN_IMAGE_MAX_REFERENCE_IMAGES + 1) }),
    ).toThrow(/at most 10 reference images; got 11/);
  });
});

describe("H3 steps", () => {
  it("leaves a full render without a LoRA at 20 steps", () => {
    for (const graph of [buildH3BaseGraph({ prompt: "x" }), buildH3Ref2VAGraph({ prompt: "x", imageReferences: [] })]) {
      expect(Object.values(graph).some((n: any) => n.class_type === "LoraLoaderModelOnly")).toBe(false);
      const scheduler: any = Object.values(graph).find((n: any) => n.class_type === "BasicScheduler");
      expect(scheduler.inputs).toMatchObject({ model: ["10", 0], steps: 20 });
    }
  });
});

/*
  YuE2 samples as its vendored template does. The music builder
  once sampled at cfg 4 on the normal schedule against its template's 1.7 on
  simple, and every cue came out clipped (-5.6 LUFS, +2.8 dBFS peaks) with
  nothing failing.
*/
describe("audio graphs sample as their vendored templates do", () => {
  const widgets = (fileName: string, type: string) => {
    const node = vendorNodes(fileName).find((n: any) => n.type === type);
    if (!node) throw new Error(`${type} not present in ${fileName}`);
    return node.widgets_values as any[];
  };
  const yue2 = "YuE2 Text to Music.json";

  it("YuE2: the checkpoint, the ABC planner's and the music's sampling, and the KSampler", () => {
    const [ckpt] = widgets(yue2, "CheckpointLoaderSimple");
    const [, , , , abcMode, maxAbcTokens, abcTemperature, abcTopP, abcTopK, abcPenalty, penaltyWindow] = widgets(yue2, "YuE2GenerateABC");
    const [, , , , , musicMode, , temperature, topP, topK, penalty] = widgets(yue2, "YuE2GenerateMusic");
    const [, , steps, cfg, sampler, scheduler, denoise] = widgets(yue2, "KSampler");
    const graph = buildYuE2Graph({ style: "x", lyrics: "", seed: 1 });
    expect(ckpt).toBe(YUE2_CHECKPOINT);
    expect(graph["15"]).toEqual({ class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } });
    expect(graph["24"].inputs).toMatchObject({
      mode: abcMode,
      max_abc_tokens: maxAbcTokens,
      temperature: abcTemperature,
      top_p: abcTopP,
      top_k: abcTopK,
      repetition_penalty: abcPenalty,
      penalty_window: penaltyWindow,
    });
    expect(graph["25"].inputs).toMatchObject({ mode: musicMode, temperature, top_p: topP, top_k: topK, repetition_penalty: penalty });
    expect(graph["8"].inputs).toMatchObject({ steps, cfg, sampler_name: sampler, scheduler, denoise });
  });

  it("YuE2: wired as the template's ABC-planning path, one seed throughout, saved by the template's node as MP3", () => {
    // The template's links by node type, leaving out its UI-only nodes; the ABC
    // reaches the music through a switch and a preview there, directly here.
    const passthrough = new Set([
      "PreviewAny",
      "ComfySwitchNode",
      "PrimitiveBoolean",
      "PrimitiveString",
      "PrimitiveStringMultiline",
      "SeedNode",
    ]);
    const sub = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../workflow/${yue2}`), "utf-8")).definitions.subgraphs[0];
    const types = new Map<number, any>(sub.nodes.map((n: any) => [n.id, n]));
    const expected = new Set<string>();
    for (const link of sub.links) {
      const from = types.get(link.origin_id);
      const to = types.get(link.target_id);
      if (!from || !to || passthrough.has(from.type) || passthrough.has(to.type)) continue;
      expected.add(`${from.type}.${link.origin_slot}->${to.type}.${to.inputs[link.target_slot].name}`);
    }
    expected.add("YuE2GenerateABC.0->YuE2GenerateMusic.abc");
    // The template saves outside its subgraph, from the subgraph's audio output.
    expected.add("VAEDecodeAudio.0->SaveAudioAdvanced.audio");

    const graph = buildYuE2Graph({ style: "x", lyrics: "[Intro]\n[Outro]", seed: 7 });
    const built = new Set<string>();
    for (const node of Object.values(graph) as any[]) {
      for (const [name, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value)) built.add(`${graph[value[0] as string].class_type}.${value[1]}->${node.class_type}.${name}`);
      }
    }
    expect(built).toEqual(expected);
    expect([graph["24"].inputs.seed, graph["25"].inputs.seed, graph["8"].inputs.seed]).toEqual([7, 7, 7]);
    const [, templateFormat] = widgets(yue2, "SaveAudioAdvanced");
    // The template saves FLAC; Valryn saves MP3 so audio-capable models can listen to the file (save-audio.ts).
    expect(templateFormat).toBe("flac");
    expect(graph["10"]).toEqual({
      class_type: "SaveAudioAdvanced",
      inputs: { audio: ["9", 0], filename_prefix: "Valryn_Music", format: "mp3", "format.quality": "320k" },
    });
  });

  const ace = "ACE Music Flash Text to Music.json";

  it("ACE Music Flash: the checkpoint, the plan's, score's and music's sampling, and the KSampler, as its template sets them", () => {
    const [ckpt] = widgets(ace, "CheckpointLoaderSimple");
    // Widgets in the template's order: caption, lyrics, duration, seed, its control, then the node's own.
    const [
      ,
      ,
      ,
      ,
      ,
      maxAbcTokens,
      planMode,
      planTemperature,
      planTopK,
      planTopP,
      planPenalty,
      planWindow,
      abcTemperature,
      abcTopK,
      abcTopP,
      abcPenalty,
      abcWindow,
      abcLoops,
    ] = widgets(ace, "AceMusicFlashGenerateABC");
    const [, , , , , useAbc, musicPlanMode, , , musicTemperature, musicTopK, musicTopP, musicPenalty, musicWindow, , , , , , musicLoops] =
      widgets(ace, "TextEncodeAceMusicFlash");
    const [, , steps, cfg, sampler, scheduler, denoise] = widgets(ace, "KSampler");
    const graph = buildAceMusicFlashGraph({ caption: "x", lyrics: "", seed: 1 });
    expect(ckpt).toBe(ACE_MUSIC_CHECKPOINT);
    expect(graph["1"]).toEqual({ class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } });
    expect(graph["6"].inputs).toMatchObject({
      max_abc_tokens: maxAbcTokens,
      plan_mode: planMode,
      "plan_mode.plan_temperature": planTemperature,
      "plan_mode.plan_top_k": planTopK,
      "plan_mode.plan_top_p": planTopP,
      "plan_mode.plan_repetition_penalty": planPenalty,
      "plan_mode.plan_penalty_window": planWindow,
      abc_temperature: abcTemperature,
      abc_top_k: abcTopK,
      abc_top_p: abcTopP,
      abc_repetition_penalty: abcPenalty,
      abc_penalty_window: abcWindow,
      loop_depth: abcLoops,
    });
    expect(graph["7"].inputs).toMatchObject({
      use_abc: useAbc,
      plan_mode: musicPlanMode,
      music_temperature: musicTemperature,
      music_top_k: musicTopK,
      music_top_p: musicTopP,
      music_repetition_penalty: musicPenalty,
      music_penalty_window: musicWindow,
      abc_temperature: abcTemperature,
      abc_top_k: abcTopK,
      abc_top_p: abcTopP,
      abc_repetition_penalty: abcPenalty,
      abc_penalty_window: abcWindow,
      loop_depth: musicLoops,
    });
    expect(graph["10"].inputs).toMatchObject({ steps, cfg, sampler_name: sampler, scheduler, denoise });
  });

  it("ACE Music Flash: wired as its template, the plan and score fed to the music, one seed throughout, saved as MP3", () => {
    const passthrough = new Set(["PrimitiveStringMultiline", "PrimitiveFloat", "SeedNode", "MarkdownNote", "PreviewAny"]);
    const template = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../workflow/${ace}`), "utf-8"));
    const types = new Map<number, any>(template.nodes.map((n: any) => [n.id, n]));
    const expected = new Set<string>();
    for (const [, originId, originSlot, targetId, targetSlot] of template.links) {
      const from = types.get(originId);
      const to = types.get(targetId);
      if (!from || !to || passthrough.has(from.type) || passthrough.has(to.type)) continue;
      expected.add(`${from.type}.${originSlot}->${to.type}.${to.inputs[targetSlot].name}`);
    }
    expect(expected.has("AceMusicFlashGenerateABC.1->TextEncodeAceMusicFlash.plan_mode.plan")).toBe(true);

    const graph = buildAceMusicFlashGraph({ caption: "x", lyrics: "[Verse]\nla", seed: 7 });
    const built = new Set<string>();
    for (const node of Object.values(graph) as any[]) {
      for (const [name, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value)) built.add(`${graph[value[0] as string].class_type}.${value[1]}->${node.class_type}.${name}`);
      }
    }
    expect(built).toEqual(expected);
    expect([graph["6"].inputs.seed, graph["7"].inputs.seed, graph["10"].inputs.seed]).toEqual([7, 7, 7]);
    const [, templateFormat] = widgets(ace, "SaveAudioAdvanced");
    // The template saves MP3 V0; Valryn saves MP3 at 320k like every music file (save-audio.ts).
    expect(templateFormat).toBe("mp3");
    expect(graph["13"]).toEqual({
      class_type: "SaveAudioAdvanced",
      inputs: { audio: ["11", 0], filename_prefix: "Valryn_Music", format: "mp3", "format.quality": "320k" },
    });
  });

  it("ACE Music Flash: sends the caption and lyrics as written, empty lyrics for an instrumental, and the duration as the maximum", () => {
    const caption = "  Epic trailer score, no vocals.\n";
    const lyrics = "[intro]\n[chorus]\n";
    const graph = buildAceMusicFlashGraph({ caption, lyrics, duration: 75, seed: 1 });
    for (const id of ["6", "7"]) expect(graph[id].inputs).toMatchObject({ caption, lyrics, duration: 75 });
    const instrumental = buildAceMusicFlashGraph({ caption, lyrics: "" });
    for (const id of ["6", "7"]) expect(instrumental[id].inputs.lyrics).toBe("");
    expect(() => buildAceMusicFlashGraph({ caption: "  ", lyrics: "" })).toThrow();
    expect(() => buildAceMusicFlashGraph({ caption, lyrics: "", duration: ACE_MUSIC_MAX_DURATION_S + 1 })).toThrow(/600/);
  });

  it("YuE2: sends the style and lyrics as written, and the duration as the music's maximum", () => {
    const style = "  Epic trailer score, no vocals.\n";
    const lyrics = "[intro]\n[chorus]\n";
    const graph = buildYuE2Graph({ style, lyrics, duration: 75, seed: 1 });
    for (const id of ["24", "25"]) expect(graph[id].inputs).toMatchObject({ style, lyrics });
    expect(graph["25"].inputs.max_duration).toBe(75);
    expect(() => buildYuE2Graph({ style: "  ", lyrics: "" })).toThrow();
  });

  it("YuE2 instrumental: the planner alone, read back through the template's PreviewAny", () => {
    const plan = buildYuE2PlanGraph({ style: "x", lyrics: "", seed: 7 });
    const full = buildYuE2Graph({ style: "x", lyrics: "", seed: 7 });
    expect(Object.keys(plan).sort()).toEqual(["15", "24", YUE2_PLAN_NODE].sort());
    expect(plan["15"]).toEqual(full["15"]);
    expect(plan["24"]).toEqual(full["24"]);
    expect(vendorNodes(yue2).some((n: any) => n.type === "PreviewAny")).toBe(true);
    expect(plan[YUE2_PLAN_NODE]).toEqual({ class_type: "PreviewAny", inputs: { source: ["24", 0] } });
  });

  it("YuE2 instrumental: renders a supplied score in place of the planner, at the score's mode", () => {
    const graph = buildYuE2Graph({ style: "x", lyrics: "", duration: 30, seed: 7, abc: { score: "X:1", mode: "melody" } });
    const full = buildYuE2Graph({ style: "x", lyrics: "", duration: 30, seed: 7 });
    expect(graph["24"]).toBeUndefined();
    expect(graph["25"].inputs).toEqual({ ...full["25"].inputs, abc: "X:1", mode: "melody" });
    for (const id of ["15", "18", "5", "8", "9", "10"]) expect(graph[id]).toEqual(full[id]);
    expect(() => buildYuE2Graph({ style: "x", lyrics: "", abc: { score: " ", mode: "full" } })).toThrow();
  });
});
