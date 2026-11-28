import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { buildH3BaseGraph } from "../src/server/comfy/graphs/h3_base";
import { buildH3Ref2VAGraph } from "../src/server/comfy/graphs/h3_ref2va";
import { buildQwenImageGraph } from "../src/server/comfy/graphs/qwen_image";
import { buildYuE2Graph } from "../src/server/comfy/graphs/yue2";
import { buildHunyuanFoleyGraph } from "../src/server/comfy/graphs/hunyuan_foley";
import { buildQwenTtsGraph } from "../src/server/comfy/graphs/qwen_tts";

const root = path.resolve(__dirname, "..");

function manifestFilenames(): string[] {
  const data = JSON.parse(fs.readFileSync(path.join(root, "config/models.json"), "utf-8"));
  // Only `file` entries have a filename; a folder is identified by its directory.
  return data.models.filter((m: any) => m.kind === "file").map((m: any) => m.filename as string);
}

/**
 * Every weight file a graph names, taken from the graphs themselves.
 *
 * Read out of built graphs rather than listed beside the assertion, so adding a
 * loader to a builder puts the file in scope here automatically. A constant
 * repeated next to the test is the thing it is meant to catch.
 */
function dispatchedFilenames(graph: Record<string, any>): string[] {
  const keys = ["unet_name", "clip_name", "vae_name", "ckpt_name", "lora_name", "model_name", "synchformer_name"];
  const found: string[] = [];
  for (const node of Object.values(graph) as any[]) {
    for (const key of keys) {
      const value = node?.inputs?.[key];
      if (typeof value === "string" && value.endsWith(".safetensors")) found.push(value);
    }
  }
  return [...new Set(found)];
}

/*
  The manifest and the Modal spec list are two copies of the same fact, and they
  drifted: FL2VA was dispatched by the graph builder while appearing in neither,
  so a user who ran the downloader got eight files and a ninth 404 at generate
  time. Whatever a builder names has to be a file both halves know how to fetch.
*/
describe("Every checkpoint a graph dispatches is in the manifest", () => {
  const allDispatched = [
    ...dispatchedFilenames(buildH3BaseGraph({ prompt: "x" })),
    ...dispatchedFilenames(buildH3Ref2VAGraph({ prompt: "x", imageReferences: [] })),
    ...dispatchedFilenames(buildQwenImageGraph({ prompt: "x", width: 1024, height: 1024 })),
    ...dispatchedFilenames(buildYuE2Graph({ style: "x", lyrics: "" })),
    ...dispatchedFilenames(buildHunyuanFoleyGraph({ prompt: "x", duration: 5, seed: 1 })),
  ];

  it("finds a weight file in every builder, so an empty sweep cannot pass", () => {
    expect(dispatchedFilenames(buildH3BaseGraph({ prompt: "x" })).length).toBeGreaterThan(0);
    expect(dispatchedFilenames(buildH3Ref2VAGraph({ prompt: "x", imageReferences: [] })).length)
      .toBeGreaterThan(0);
    expect(dispatchedFilenames(buildQwenImageGraph({ prompt: "x", width: 1024, height: 1024 })).length).toBeGreaterThan(0);
    expect(allDispatched).toContain("minimax_h3_fl2va_pruned_int8_convrot.safetensors");
    expect(allDispatched).toContain("hunyuanvideo_foley_fp8_e4m3fn.safetensors");
    expect(allDispatched).toContain("synchformer_state_dict_fp16.safetensors");
    expect(allDispatched).toContain("yue2_3b_int8_convrot.safetensors");
  });

  it("lists every dispatched file in config/models.json", () => {
    const manifest = manifestFilenames();
    const missing = [...new Set(allDispatched)].filter((f) => !manifest.includes(f));
    expect(missing).toEqual([]);
  });

  /*
    flybirdxx's Qwen3-TTS nodes pick a whole model folder under models/qwen-tts/
    by size and kind ("1.7B" + "Base"/"VoiceDesign"), and load the speech
    tokenizer from its own folder beside them, so no graph names a file the
    sweeps above can see. Every folder the nodes would load at the size a graph
    asks for must be in the manifest as a `folder` entry under qwen-tts/.
  */
  it("lists every Qwen3-TTS folder the nodes load", () => {
    const graphs = [
      buildQwenTtsGraph({ mode: "design", text: "x", description: "x", seed: 1 }),
      buildQwenTtsGraph({ mode: "clone", text: "x", referenceAudioPath: "a.wav", referenceText: "x", seed: 1 }),
    ];
    const kinds = graphs.map((graph) => graph["30"].class_type === "FB_Qwen3TTSVoiceDesign" ? "VoiceDesign" : "Base");
    expect(kinds).toEqual(["VoiceDesign", "Base"]);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "config/models.json"), "utf-8")).models;

    const folders = graphs.map((graph, i) => {
      const size = graph["30"].inputs.model_choice as string;
      const match = manifest.find(
        (m: any) => m.kind === "folder" && m.directory.startsWith("qwen-tts/")
          && m.directory.includes(size) && m.directory.endsWith(`-${kinds[i]}`)
      );
      expect(match, `${size} ${kinds[i]}`).toMatchObject({ pack: "speech", kind: "folder" });
      return match.directory as string;
    });

    // The tokenizer is shared by every size and loaded from its own folder, so
    // it needs an entry of its own even though no graph names it.
    for (const directory of [...folders, "qwen-tts/Qwen3-TTS-Tokenizer-12Hz"]) {
      const entry = manifest.find((m: any) => m.directory === directory);
      expect(entry, directory).toMatchObject({ pack: "speech", kind: "folder" });
      // A folder is proven complete by one file; without it nothing can tell a
      // half-staged folder from a finished one.
      expect(typeof entry.key_file, directory).toBe("string");
    }
  });

  /*
    The agreement used to be checked by diffing two lists: the manifest, and
    Modal's own MODEL_SPECS in hf.py. There is now one list — both installers
    read config/models.json — so what has to be guarded is that the second list
    has not come back, and that the container can actually see the file.

    Source assertions, because the behaviour is only observable from Python:
    `modal/tests/test_hf_snapshots.py` covers the reading, and nothing in the
    TypeScript suite can import hf.py to prove it.
  */
  it("keeps Modal reading the one manifest instead of a list of its own", () => {
    const hfPy = fs.readFileSync(path.join(root, "modal/valryn_h3/hf.py"), "utf-8");
    const appPy = fs.readFileSync(path.join(root, "modal/modal_app.py"), "utf-8");

    /*
      No weight filename and no model folder may be written down here again.
      Matched on a quoted name that CARRIES the extension, so the bare
      ".safetensors" the header check compares a suffix against still reads as
      what it is — a file format, not a weight.
    */
    expect(hfPy).not.toMatch(/"[^"]+\.safetensors"/);
    expect(hfPy).not.toMatch(/"[^"]*qwen-tts\//);
    expect(hfPy).not.toMatch(/MODEL_SPECS\s*=\s*\[/);
    expect(hfPy).not.toMatch(/SNAPSHOT_SPECS\s*=\s*\[/);
    // It reads the manifest instead.
    expect(hfPy).toMatch(/from valryn_h3\.manifest import/);

    /*
      And the file reaches the container. Both the staging image and the CPU
      status image read it, and an image that omits it fails at runtime inside
      Modal rather than here.
    */
    expect(appPy).toMatch(/MANIFEST_LOCAL\s*=/);
    const images = appPy.match(/\.add_local_file\(MANIFEST_LOCAL, MANIFEST_REMOTE\)/g) ?? [];
    expect(images.length).toBeGreaterThanOrEqual(2);
  });

  it("stages every dispatched file, because the manifest is what Modal stages", () => {
    const manifest = new Set(manifestFilenames());
    const missing = [...new Set(allDispatched)].filter((file) => !manifest.has(file));
    expect(missing).toEqual([]);
  });
});
