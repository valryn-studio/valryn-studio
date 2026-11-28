import { describe, it, expect } from "vitest";
import { partitionNodeOutput } from "../src/server/queue/outputs";
import { thumbnailPathFor } from "../src/server/media/video-thumb";
import { hasAlpha } from "../src/server/media/probe";

/**
 * Standing test: a finished clip must reach the branch that writes its
 * `generations` row.
 *
 * The payload below is copied verbatim from a real local ComfyUI /history
 * response for a Ref2VA render. H3 files the MP4 under `images` with a parallel
 * `animated: [true]`. The worker read only `videos`/`gifs`, so the clip was
 * fetched, written to data/assets, and then dropped by the still-image
 * destination check — file on disk, no DB row, shot stuck at `running`, job
 * reported `done`. Every video the queue ever produced was lost that way.
 */
describe("ComfyUI output classification", () => {
  it("treats an H3 animated image entry as a clip, not a still", () => {
    const { stills, clips } = partitionNodeOutput({
      images: [{ filename: "Valryn_H3_Ref2VA_00002_.mp4", subfolder: "valryn", type: "output" }],
      animated: [true],
    });

    expect(clips).toHaveLength(1);
    expect(clips[0].filename).toBe("Valryn_H3_Ref2VA_00002_.mp4");
    // Critically: it must NOT also arrive as a still, or it is stored twice and
    // then rejected for having no asset_id.
    expect(stills).toEqual([]);
  });

  it("still routes ordinary Qwen stills to the image branch", () => {
    const { stills, clips } = partitionNodeOutput({
      images: [{ filename: "Valryn_QwenImage_00001_.png", subfolder: "valryn", type: "output" }],
      animated: [false],
    });

    expect(stills).toHaveLength(1);
    expect(clips).toEqual([]);
  });

  it("catches a video by extension when the save node omits the animated flag", () => {
    const { stills, clips } = partitionNodeOutput({
      images: [{ filename: "clip.mp4" }, { filename: "frame.png" }],
    });

    expect(clips.map((c) => c.filename)).toEqual(["clip.mp4"]);
    expect(stills.map((s) => s.filename)).toEqual(["frame.png"]);
  });

  it("keeps reading the videos and gifs keys other save nodes use", () => {
    const { clips } = partitionNodeOutput({
      videos: [{ filename: "a.mp4" }],
      gifs: [{ filename: "b.webp" }],
    });

    expect(clips.map((c) => c.filename)).toEqual(["a.mp4", "b.webp"]);
  });

  it("mixed output separates cleanly and loses nothing", () => {
    const { stills, clips } = partitionNodeOutput({
      images: [{ filename: "poster.png" }, { filename: "take.mp4" }],
      animated: [false, true],
    });

    expect(stills).toHaveLength(1);
    expect(clips).toHaveLength(1);
  });

  it("routes SaveAudio output and audio extensions to the audio branch", () => {
    const { stills, clips, audios } = partitionNodeOutput({
      audio: [{ filename: "speech.wav" }],
      images: [{ filename: "music.mp3" }, { filename: "poster.png" }],
    });

    expect(audios.map((a) => a.filename)).toEqual(["speech.wav", "music.mp3"]);
    expect(stills.map((s) => s.filename)).toEqual(["poster.png"]);
    expect(clips).toEqual([]);
  });

  it("skips the take LoadVideo previews as an input, so a sound for a take lands alone", () => {
    // From a real local ComfyUI /history response for a Hunyuan Foley render from a take.
    const loaded = partitionNodeOutput({
      images: [{ filename: "cde6c8a0.mp4", subfolder: "valryn", type: "input" }],
      animated: [true],
    });
    expect(loaded).toEqual({ stills: [], clips: [], audios: [] });
    const saved = partitionNodeOutput({ audio: [{ filename: "Valryn_SFX_00013.flac", subfolder: "", type: "output" }] });
    expect(saved.audios.map((a) => a.filename)).toEqual(["Valryn_SFX_00013.flac"]);
  });

  it("returns empty lists for a node with no media rather than throwing", () => {
    expect(partitionNodeOutput({})).toEqual({ stills: [], clips: [], audios: [] });
    expect(partitionNodeOutput(null)).toEqual({ stills: [], clips: [], audios: [] });
  });
});

describe("a take's thumbnail never lands on the take", () => {
  /*
    `relativePath.replace(/\.mp4$/i, "_thumb.jpg")` was a no-op for the other two
    extensions ingest accepts, so the extraction wrote its JPEG over the clip and
    then recorded that JPEG as both file_path and thumb_path. `generations` is
    append-only; the clip was not coming back.
  */
  it("derives a distinct path for every extension ingest accepts", () => {
    for (const ext of ["mp4", "MP4", "webm", "mov"]) {
      const video = `/data/assets/p1/take.${ext}`;
      const thumb = thumbnailPathFor(video);
      expect(thumb).not.toBe(video);
      expect(thumb).toBe(`/data/assets/p1/take_thumb.jpg`);
    }
  });

  it("refuses rather than colliding when there is no extension to swap", () => {
    expect(thumbnailPathFor("/data/assets/p1/take")).toBeNull();
  });
});

describe("transparency is measured, not inferred", () => {
  /*
    The pixel format alone is wrong for the one transparent format this app
    produces: VP9 in WebM keeps alpha in a second layer the native decoder does
    not surface, so a cutout written with `-pix_fmt yuva420p` probes back as
    `yuv420p`. Only the container's `alpha_mode` tag tells the truth, and a
    checkerboard that never appears is how that mistake would have shipped.
  */
  it("reads alpha from the container tag when the pixel format hides it", () => {
    expect(hasAlpha({ pix_fmt: "yuv420p", tags: { alpha_mode: "1" } })).toBe(true);
  });

  it("reads alpha from the pixel format when the container says nothing", () => {
    expect(hasAlpha({ pix_fmt: "yuva420p" })).toBe(true);
    expect(hasAlpha({ pix_fmt: "rgba" })).toBe(true);
    expect(hasAlpha({ pix_fmt: "argb" })).toBe(true);
  });

  it("does not call an opaque clip transparent", () => {
    expect(hasAlpha({ pix_fmt: "yuv420p" })).toBe(false);
    // The one a looser regex catches: no alpha anywhere in it.
    expect(hasAlpha({ pix_fmt: "yuv444p" })).toBe(false);
    expect(hasAlpha({ pix_fmt: "yuv420p", tags: { alpha_mode: "0" } })).toBe(false);
    expect(hasAlpha(undefined)).toBe(false);
  });
});
