import { describe, it, expect } from "vitest";
import { loadManifest, modelUrl } from "../src/server/comfy/manifest";

/*
  Every weight has to come from a repository we have actually vetted. The
  manifest no longer stores a URL — it stores `repo`, `revision` and
  `repo_path`, and the URL is derived from them — so the allowlist is checked
  against the repo owner and against the derived URL, which is what the
  downloader will really fetch.
*/
const ALLOWED_REPO_PREFIXES = [
  // Breeze TTS 2 as one safetensors per build, from the repo of the ComfyUI node that loads them. Pinned by revision.
  "drbaph/Breeze-TTS-2-comfyui",
  // Fish Audio Drama 3, the official FP8 checkpoint from Fish Audio's own repo, which ComfyUI-RH-Drama-3 loads. Pinned by revision.
  "fishaudio/drama-3",
  // Its W4A8 build and codec for Local, which ComfyUI-Drama3 loads, from that node's author. Pinned by revision and sha256.
  "PedroMarinhoDev/Drama-3-ComfyUI",
  "Comfy-Org/",
  "black-forest-labs/",
  "Qwen/",
  "Kijai/",
  // MiniMax H3's Frames Turbo LoRA, from lightx2v's own repo, as ComfyUI's official H3 templates link it.
  "lightx2v/Minimax-h3-Turbo",
  // BigVGAN v2, the 44 kHz vocoder MMAudio's node loads from NVIDIA's own repo.
  "nvidia/bigvgan_v2_",
  // AuK base, for Clean voice, from Tencent Hunyuan's own repo; its encoder is Qwen's.
  "tencent/AuK",
  // Hunyuan Video Foley as safetensors (fp8 model, VAE, Synchformer), from the repo of the ComfyUI node that loads them;
  // Tencent's own repo has only .pth files. Pinned by revision and sha256.
  "phazei/HunyuanVideo-Foley",
];

describe("Model Manifest Security Allowlist", () => {
  const manifest = loadManifest();

  it("only points to canonical upstream repositories", () => {
    expect(manifest.models.length).toBeGreaterThan(0);
    for (const model of manifest.models) {
      const allowed = ALLOWED_REPO_PREFIXES.some((prefix) => model.repo.startsWith(prefix));
      if (!allowed) {
        throw new Error(
          `Security violation: model ${model.id} names repository "${model.repo}", ` +
            "which is not on the approved list.",
        );
      }
    }
  });

  /*
    The URL is derived, so the allowlist above only means something if the
    derivation cannot reach anywhere else. A `repo` of `Qwen/x/../../evil`
    passes a prefix test and resolves elsewhere once it is pasted into a path.
  */
  it("derives a huggingface.co URL and nothing else", () => {
    for (const model of manifest.models) {
      if (model.kind !== "file") continue;
      const url = new URL(modelUrl(model));
      expect(url.protocol, model.id).toBe("https:");
      expect(url.hostname, model.id).toBe("huggingface.co");
      expect(url.username, model.id).toBe("");
      // No traversal survived into the resolved path.
      expect(url.pathname, model.id).not.toContain("..");
      expect(url.pathname.startsWith(`/${model.repo}/resolve/${model.revision}/`), model.id).toBe(true);
    }
  });

  it("pins every repository to a revision, never a moving branch", () => {
    for (const model of manifest.models) {
      expect(model.revision, model.id).not.toBe("main");
      expect(model.revision, model.id).toMatch(/^[a-f0-9]{12,40}$/);
    }
  });
});
