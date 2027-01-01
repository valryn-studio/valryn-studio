import { describe, expect, it } from "vitest";
import { createBarPrices, measuredEstimateKey, type CreateBarPriceInput } from "@/components/workspace/create-bar/pricing";

const base: CreateBarPriceInput = {
  provider: "runninghub",
  isAudioMode: false,
  isVideoMode: true,
  speechEngine: "qwen",
  audioKind: "speech",
  audioDuration: 30,
  audioInstrumental: true,
  audioSourceId: null,
  promptText: "  a line  ",
  voicePassage: "passage",
  projectAspectRatio: "16:9",
  projectVideoQuality: "480p" as CreateBarPriceInput["projectVideoQuality"],
  imageAspect: "9:16",
  imageQuality: "1K" as CreateBarPriceInput["imageQuality"],
  duration: 5,
  generatorKind: "frames",
  referenceCount: 3,
  attachedReferences: 3,
  batchCount: 2,
  turbo: false,
  videoWorkflow: null,
  imageWorkflow: null,
  falImageResolution: "1080p",
  falImageQuality: "low",
};

const query = (key: string | null) => new URLSearchParams(key ?? "");

describe("measuredEstimateKey", () => {
  it("asks only for providers priced from measured jobs", () => {
    expect(measuredEstimateKey({ ...base, provider: "fal" })).toBeNull();
    expect(measuredEstimateKey({ ...base, provider: "local" })).toBeNull();
    expect(measuredEstimateKey({ ...base, provider: "modal" })).not.toBeNull();
  });

  it("counts references only where the render uses them", () => {
    expect(query(measuredEstimateKey(base)).get("references")).toBe("0");
    expect(query(measuredEstimateKey({ ...base, generatorKind: "references" })).get("references")).toBe("3");
    expect(query(measuredEstimateKey({ ...base, isVideoMode: false })).get("references")).toBe("3");
  });

  it("names the music engine, so ACE and YuE2 are each priced from their own runs", () => {
    const music = { ...base, provider: "modal", isAudioMode: true, isVideoMode: false, audioKind: "music" as const };
    expect(query(measuredEstimateKey({ ...music, musicEngine: "ace" })).get("engine")).toBe("ace");
    expect(query(measuredEstimateKey({ ...music, musicEngine: "yue2" })).get("engine")).toBe("yue2");
    expect(query(measuredEstimateKey({ ...music, audioKind: "sfx", musicEngine: "ace" })).has("engine")).toBe(false);
  });

  it("names Turbo only when it is on", () => {
    expect(query(measuredEstimateKey(base)).has("turbo")).toBe(false);
    expect(query(measuredEstimateKey({ ...base, turbo: true })).get("turbo")).toBe("1");
  });

  it("measures speech by what is read: the trimmed line, or a voice's passage", () => {
    const audio = { ...base, isAudioMode: true, isVideoMode: false };
    expect(query(measuredEstimateKey(audio)).get("characters")).toBe("6");
    expect(query(measuredEstimateKey({ ...audio, audioKind: "voice" })).get("characters")).toBe("7");
    expect(query(measuredEstimateKey({ ...audio, audioKind: "music" })).get("duration_s")).toBe("30");
  });

  it("names the speech engine, so the forecast is that model's and not Qwen3-TTS's", () => {
    const audio = { ...base, isAudioMode: true, isVideoMode: false };
    expect(query(measuredEstimateKey(audio)).has("engine")).toBe(false);
    expect(query(measuredEstimateKey({ ...audio, speechEngine: "breeze" })).get("engine")).toBe("breeze");
    expect(query(measuredEstimateKey({ ...audio, speechEngine: "breeze", audioKind: "voice" })).get("engine")).toBe("breeze");
    expect(query(measuredEstimateKey({ ...audio, speechEngine: "drama", provider: "modal" })).get("engine")).toBe("drama");
  });
});

describe("createBarPrices", () => {
  const key = measuredEstimateKey(base);

  it("multiplies a measured estimate by the batch", () => {
    expect(createBarPrices(base, key, { key: key!, usd: 0.25 }).generatePrice).toBe("~$0.500 (x2)");
  });

  it("charges audio for one track whatever the batch", () => {
    const audio = { ...base, isAudioMode: true, isVideoMode: false };
    const audioKey = measuredEstimateKey(audio);
    expect(createBarPrices(audio, audioKey, { key: audioKey!, usd: 0.25 }).generatePrice).toBe("~$0.250");
  });

  it("says it is still estimating while the answer is for another request", () => {
    expect(createBarPrices(base, key, { key: "older", usd: 1 }).generatePrice).toBe("Estimating…");
  });

  it("keeps an unknown estimate unknown rather than zero", () => {
    expect(createBarPrices(base, key, { key: key!, usd: null }).generatePrice).not.toMatch(/\$/);
  });

  it("does not price a plugin from the built-in model", () => {
    const plugin = { id: "p", name: "P", runtime: "comfyui" as const };
    expect(createBarPrices({ ...base, videoWorkflow: plugin }, key, { key: key!, usd: 0.25 }).generatePrice).not.toMatch(/\$/);
  });

  it("prices a FAL plugin from its own published rate", () => {
    const plugin = { id: "p", name: "P", runtime: "fal" as const, resolutions: { "480p": "480p" }, per_second_usd: { "480p": 0.1 } };
    expect(createBarPrices({ ...base, provider: "fal", videoWorkflow: plugin }, null, null).generatePrice).toBe("~$1.00 (x2)");
    // The project's tier is one this workflow does not render: it is refused, not of unknown cost.
    const other = { ...plugin, resolutions: { "768p": "720p", "1080p": "1080p" } };
    expect(createBarPrices({ ...base, provider: "fal", videoWorkflow: other }, null, null).generatePrice).toBe("Pick 720p / 1080p");
  });

  it("adds the images a FAL plugin bills past those it includes, for references only", () => {
    const plugin = {
      id: "p",
      name: "P",
      runtime: "fal" as const,
      resolutions: { "480p": "480P" },
      per_second_usd: { "480p": 0, "480P": 0.05 },
      extra_images: { included: 5, usd: 0.08 },
    };
    const bar = { ...base, provider: "fal" as const, batchCount: 1 as const, videoWorkflow: plugin, attachedReferences: 7 };
    expect(createBarPrices({ ...bar, generatorKind: "references" }, null, null).generatePrice).toBe("~$0.41");
    expect(createBarPrices(bar, null, null).generatePrice).toBe("~$0.25");
  });

  it("prices a FAL still plugin at its own rate for the tier it sends, as a floor, never at GPT Image's", () => {
    const plugin = {
      id: "p",
      name: "P",
      runtime: "fal" as const,
      resolutions: { "1080p": "1K" },
      per_image_usd: { "1K": 0.04 },
    };
    const still = { ...base, provider: "fal", isVideoMode: false, imageWorkflow: plugin };
    const prices = createBarPrices(still, null, null);
    expect(prices.generatePrice).toBe("≥$0.080 (x2)");
    expect(prices.settingsPill).toBe("1K");
    expect(createBarPrices({ ...still, falImageResolution: "2K" }, null, null).generatePrice).not.toMatch(/\$/);
  });

  it("treats FAL music as prompt only", () => {
    const audio = { ...base, isAudioMode: true, isVideoMode: false, audioKind: "music" as const };
    expect(createBarPrices({ ...audio, provider: "fal" }, null, null).musicPromptOnly).toBe(true);
    expect(createBarPrices(audio, null, null).musicPromptOnly).toBe(false);
  });

  it("prices Send from the measured estimate, Local as free, FAL from its rates, and an unknown provider as unavailable", () => {
    expect(createBarPrices(base, key, { key: key!, usd: 0.25 }).sendPrice).toBe("~$0.500 (x2)");
    expect(createBarPrices({ ...base, provider: "local" }, null, null).sendPrice).toBe("Free");
    expect(createBarPrices(base, key, { key: key!, usd: null }).sendPrice).toBe(
      createBarPrices(base, key, { key: key!, usd: null }).generatePrice,
    );
    // FAL has no built-in video model, so without a workflow there is nothing to price.
    expect(createBarPrices({ ...base, provider: "fal" }, null, null).sendPrice).toBe("Estimate unavailable");
    const hub = { ...base, provider: "runninghub" as const };
    const hubKey = measuredEstimateKey(hub);
    expect(createBarPrices(hub, hubKey, { key: hubKey!, usd: 0.015 }).sendPrice).toBe("~$0.030 (x2)");
    expect(createBarPrices({ ...base, provider: "beam" as never }, null, null).sendPrice).toBe("Estimate unavailable");
  });

  it("states the price beside Send alone, never in the settings pill as well", () => {
    for (const isVideoMode of [true, false])
      expect(createBarPrices({ ...base, provider: "fal", isVideoMode }, null, null).settingsPill).not.toContain("$");
    expect(createBarPrices({ ...base, provider: "fal", isAudioMode: true, isVideoMode: false }, null, null).audioPill).not.toContain("$");
  });
});
