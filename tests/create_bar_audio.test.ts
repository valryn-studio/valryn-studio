import { describe, expect, it } from "vitest";
import {
  kindDuration,
  reusedDuration,
  reusedVoice,
  sfxDuration,
  sfxLongestDuration,
  sourceTakeReference,
  unvoicedReason,
} from "@/components/workspace/create-bar/audio";
import { audioGenerationRequest } from "@/components/workspace/create-bar/submit";
import { AUDIO_GENERATION } from "@/src/providers/fixtures";
import { FOLEY_DURATION_RANGE_S } from "@/src/media/dims";

describe("audio lengths", () => {
  it("caps a sound at the provider's longest: Foley off FAL, FAL's endpoint on it", () => {
    expect(sfxLongestDuration("local")).toBe(FOLEY_DURATION_RANGE_S[1]);
    expect(sfxLongestDuration("fal")).toBe(AUDIO_GENERATION.sfx.fixture.supportedParams.durationRangeS![1]);
  });

  it("runs a sound as long as its take, up to the longest, else the default", () => {
    expect(sfxDuration({ id: "t", name: "t", duration_s: 3 }, "local")).toBe(3);
    expect(sfxDuration({ id: "t", name: "t", duration_s: 10_000 }, "local")).toBe(FOLEY_DURATION_RANGE_S[1]);
    expect(sfxDuration(null, "local")).toBe(AUDIO_GENERATION.sfx.defaultDuration);
    expect(kindDuration("music", { id: "t", name: "t", duration_s: 3 }, "local")).toBe(AUDIO_GENERATION.music.defaultDuration);
    expect(kindDuration("sfx", { id: "t", name: "t", duration_s: 3 }, "local")).toBe(3);
  });

  it("reuses what a track asked for, else its take's length, else the default", () => {
    expect(reusedDuration({ durationS: 12, sourceTake: { id: "t", name: "t", duration_s: 4 } }, "sfx")).toBe(12);
    expect(reusedDuration({ sourceTake: { id: "t", name: "t", duration_s: 4 } }, "sfx")).toBe(4);
    expect(reusedDuration({}, "music")).toBe(AUDIO_GENERATION.music.defaultDuration);
  });
});

describe("reusedVoice", () => {
  it("keeps the labels the chips offer and drops the rest", () => {
    expect(reusedVoice({ name: "Low", language: "English", sex: "female", age: "60+" })).toMatchObject({
      name: "Low",
      language: "English",
      sex: "female",
      age: "60+",
    });
    expect(reusedVoice({ name: "X", language: "French", sex: "robot", age: "ancient" })).toEqual({
      name: "X",
      language: null,
      sex: null,
      age: null,
    });
  });
});

describe("unvoicedReason", () => {
  const base = { isAudioMode: true, audioKind: "speech" as const, speaker: null, narratorVoice: null };

  it("blocks speech without a voice to read it", () => {
    expect(unvoicedReason(base)).toBe("Choose the narrator's voice in the speaker list");
    expect(unvoicedReason({ ...base, speaker: { id: "c", name: "Anna" } })).toBe("Choose a voice for Anna in the speaker list");
  });

  it("lets a voiced speaker or the narrator speak, and never blocks other kinds", () => {
    expect(unvoicedReason({ ...base, narratorVoice: { id: "n" } })).toBeNull();
    expect(unvoicedReason({ ...base, speaker: { id: "c", name: "Anna", qwen_voice: { id: "v" } as any } })).toBeNull();
    expect(unvoicedReason({ ...base, audioKind: "music" })).toBeNull();
    expect(unvoicedReason({ ...base, isAudioMode: false })).toBeNull();
  });
});

describe("sourceTakeReference", () => {
  it("draws the take a sound follows as a video reference", () => {
    expect(sourceTakeReference({ id: "take", name: "Take 1", duration_s: 4 })).toEqual({
      id: "take",
      name: "Take 1",
      url: "",
      filePath: "take",
      kind: "video",
      thumbUrl: undefined,
      duration_s: 4,
    });
  });
});

describe("audioGenerationRequest", () => {
  const base = {
    kind: "speech" as const,
    prompt: "  Hello there.  ",
    speechEngine: "qwen" as const,
    speakerId: null,
    shotId: null,
    voice: { name: "", language: "English" as const, sex: null, age: null },
    promptOnly: false,
    durationS: 30,
    seed: "",
    instrumental: true,
    lyrics: "la la",
    sourceTakeId: null,
  };

  it("sends speech as the trimmed line, naming only what is set", () => {
    expect(audioGenerationRequest(base)).toEqual({ op: "generate_speech", input: { text: "Hello there." } });
    expect(audioGenerationRequest({ ...base, provider: "local", speechEngine: "breeze", speakerId: "c", shotId: "s" })).toEqual({
      op: "generate_speech",
      input: { text: "Hello there.", provider: "local", engine: "breeze", character: "c", shot: "s" },
    });
    expect(audioGenerationRequest({ ...base, provider: "modal", speechEngine: "drama" })).toEqual({
      op: "generate_speech",
      input: { text: "Hello there.", provider: "modal", engine: "drama" },
    });
  });

  it("sends a designed voice with its language and labels, never a shot", () => {
    const request = audioGenerationRequest({
      ...base,
      kind: "voice",
      shotId: "s",
      voice: { name: " Low ", language: "Chinese", sex: "female", age: "60+" },
    });
    expect(request).toEqual({
      op: "generate_voice",
      input: { description: "Hello there.", language: "Chinese", name: "Low", sex: "female", age: "60+" },
    });
  });

  it("sends music with its length and seed, and lyrics only with words", () => {
    expect(audioGenerationRequest({ ...base, kind: "music", seed: "7", shotId: "s" })).toEqual({
      op: "generate_music",
      input: { prompt: "  Hello there.  ", duration_s: 30, seed: 7, instrumental: true, shot_id: "s" },
    });
    expect(audioGenerationRequest({ ...base, kind: "music", instrumental: false }).input).toEqual({
      prompt: "  Hello there.  ",
      duration_s: 30,
      instrumental: false,
      lyrics: "la la",
    });
  });

  it("sends a prompt-only model the prompt and nothing it would ignore", () => {
    expect(audioGenerationRequest({ ...base, kind: "music", promptOnly: true, seed: "7", provider: "fal" }).input).toEqual({
      prompt: "  Hello there.  ",
      provider: "fal",
    });
  });

  it("sends a sound with the take it follows", () => {
    expect(audioGenerationRequest({ ...base, kind: "sfx", sourceTakeId: "take" })).toEqual({
      op: "generate_sfx",
      input: { prompt: "  Hello there.  ", duration_s: 30, source_take_id: "take" },
    });
  });
});
