import { describe, it, expect, afterEach, vi } from "vitest";
import { collectAvailableFiles, probeModalVolume, loadModelManifest } from "../src/server/comfy/preflight";

/**
 * The Modal status probe reports what is on the Volume, on CPU, without waking
 * the GPU container. The saving is real; the hazard is that a cheap answer to a
 * narrow question gets dressed up as a full preflight.
 *
 * A previous version returned `missing_nodes: []`, a hardcoded 48 GB GPU and a
 * literal "Modal Serverless (CPU Check)" version string — so the doctor page
 * reported healthy nodes and a healthy GPU on a backend it had never contacted.
 * These tests exist to keep invented data out of the report.
 */

const MODAL_URL = "https://example-ws--valryn-studio-proxy.modal.run";

function mockVolumeResponse(
  models: Array<{ id: string; present: boolean }>,
  bootRecord?: unknown
) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    json: async () => ({
      ok: true,
      scope: "volume-only",
      boot_record: bootRecord,
      models,
      present_count: models.filter((m) => m.present).length,
      total_count: models.length,
      all_models_present: models.every((m) => m.present),
    }),
  } as any);
}

/*
  These drive `probeModalVolume` directly. They used to go through
  `runPreflight`, a second model-preflight implementation whose only route
  (`/api/models`) had lost its UI; the live check is now
  `app/api/backends/test`, which calls this probe. Same guarantees, tested on
  the path that actually ships.
*/
describe("the Modal volume probe", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never claims nodes are verified when only the Volume was checked", async () => {
    mockVolumeResponse([{ id: "h3-ref2va", present: true }]);

    const report = (await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    }))!;

    expect(report.source).toBe("modal-volume");
    expect(report.nodes_verified).toBe(false);
    // Empty because nothing was checked — a consumer must read nodes_verified
    // rather than infer health from the length of this array.
    expect(report.missing_nodes).toEqual([]);
  });

  /*
    The GPU container writes its node list to the Volume at boot, so the CPU
    probe can report a measurement instead of a shrug. It is still a past
    measurement, and it has to arrive with the timestamp that says so.
  */
  it("reports the node list the GPU container recorded at boot, with its age", async () => {
    mockVolumeResponse(
      [{ id: "h3-ref2va", present: true }],
      {
        recorded_at: "2026-08-19T02:00:00.000Z",
        boot_seconds: 17.42,
        comfyui_version: "0.3.60",
        nodes: [
          "MiniMaxH3ReferenceToVideo",
          "MiniMaxH3ImageToVideo",
          "UNETLoader",
          "CLIPLoader",
          "VAELoader",
          "VAEDecode",
          "VAEDecodeAudio",
          "CreateVideo",
          "SaveVideo",
          "KSamplerSelect",
          "SamplerCustomAdvanced",
          "BasicScheduler",
          "BasicGuider",
          "RandomNoise",
        ],
      }
    );

    const report = (await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    }))!;

    expect(report.source).toBe("modal-volume");
    expect(report.nodes_verified).toBe(true);
    expect(report.nodes_verified_at).toBe("2026-08-19T02:00:00.000Z");
    expect(report.boot_seconds).toBe(17.42);
    expect(report.comfyui_version).toBe("0.3.60");
    expect(report.missing_nodes).toEqual([]);
    // Still never woken, so still no live GPU telemetry.
    expect(report.gpu).toBeUndefined();
  });

  it("names the nodes a recorded boot was missing", async () => {
    mockVolumeResponse(
      [{ id: "h3-ref2va", present: true }],
      { recorded_at: "2026-08-19T02:00:00.000Z", nodes: ["UNETLoader"] }
    );

    const report = (await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    }))!;

    expect(report.nodes_verified).toBe(true);
    expect(report.missing_nodes).toContain("MiniMaxH3ReferenceToVideo");
    // No version in the record means no version in the report.
    expect(report.comfyui_version).toBeUndefined();
  });

  it("invents no GPU and no ComfyUI version for a container it never woke", async () => {
    mockVolumeResponse([{ id: "h3-ref2va", present: true }]);

    const report = (await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    }))!;

    expect(report.gpu).toBeUndefined();
    expect(report.comfyui_version).toBeUndefined();
  });

  /*
    Both directions, deliberately. The previous version of this asserted only
    that an absent file reads absent, which is true of any lookup that never
    matches anything — so it stayed green when the presence map was rekeyed and
    stopped matching at all.
  */
  it("reports what the Volume has as present and what it lacks as missing", async () => {
    mockVolumeResponse([
      { id: "h3-ref2va", present: true },
      { id: "qwen-image-2.1", present: false },
    ]);

    const report = (await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    }))!;

    expect(report.models.find((m) => m.id === "h3-ref2va")?.present).toBe(true);
    expect(report.models.find((m) => m.id === "qwen-image-2.1")?.present).toBe(false);
    expect(report.ok).toBe(false);
  });

  /*
    All three Qwen3-TTS folders prove themselves with a file called
    `model.safetensors`. Keyed by filename, staging any one of them reported all
    three present, and a speech render then failed inside the node on a folder
    the report had called installed.
  */
  it("keeps the three Qwen3-TTS folders apart, which share one key filename", async () => {
    mockVolumeResponse([
      { id: "qwen3-tts-tokenizer-12hz", present: true },
      { id: "qwen3-tts-12hz-1.7b-base", present: false },
      { id: "qwen3-tts-12hz-1.7b-voicedesign", present: false },
    ]);

    const report = (await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    }))!;

    const tts = report.models.filter((m) => m.pack === "speech");
    expect(tts.filter((m) => m.present).map((m) => m.id)).toEqual(["qwen3-tts-tokenizer-12hz"]);
    expect(new Set(tts.map((m) => m.filename)).size).toBe(1);
  });

  it("authenticates the status probe with Modal's two headers and nothing else", async () => {
    const fetchSpy = mockVolumeResponse([]);

    await probeModalVolume(MODAL_URL, loadModelManifest(), { modalTokenId: "wk-test", modalTokenSecret: "ws-test" });

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example-ws--valryn-studio-job-control.modal.run/status");
    expect(init.headers).toEqual({ "Modal-Key": "wk-test", "Modal-Secret": "ws-test" });
  });

  it("does not wake the GPU container when the status endpoint is gone", async () => {
    // A 404 means the app was deployed without check-status. Falling through to
    // ComfyUI would cold-start a GPU costing dollars an hour to answer a status
    // read nobody asked for, so an incidental caller gets an honest failure.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: false, status: 404 } as any);

    const report = await probeModalVolume(MODAL_URL, loadModelManifest(), {
      modalTokenId: "wk-test",
      modalTokenSecret: "ws-test",
    });

    // Null, not a fabricated report — the caller reports the failure.
    expect(report).toBeNull();
    // Exactly one call: the CPU probe. Nothing reached for the GPU container.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  /*
    Two cases moved out of this file with `runPreflight`:

    - A wrong-kind Modal credential is now named by `app/api/backends/test`
      before any request leaves, covered in `backend_availability.test.ts`.
    - The `allowGpuWake` cold-start escape hatch is gone. Nothing in the app
      may wake a GPU to answer a status read, so there is no longer a flag to
      test.
  */
});

describe("the model files a backend lists", () => {
  it("reads a loader's files in ComfyUI's newer COMBO form as well as the older list", () => {
    // ComfyUI 0.38 lists BiRefNet's file as ["COMBO", {options}]; read as the older form, every local cutout was refused at preflight.
    const files = collectAvailableFiles({
      LoadBackgroundRemovalModel: { input: { required: { bg_removal_name: ["COMBO", { multiselect: false, options: ["birefnet.safetensors"] }] } } },
      VAELoader: { input: { required: { vae_name: [["qwen_image_vae.safetensors"], {}] } } },
    });
    expect(files.has("birefnet.safetensors")).toBe(true);
    expect(files.has("qwen_image_vae.safetensors")).toBe(true);
  });
});
