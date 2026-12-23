import { describe, expect, it } from "vitest";
import {
  barLayout,
  generatorModeForAsset,
  modelChipLabel,
  promptPlaceholderKey,
  providerRouting,
  tabDefaults,
  type ProviderEntry,
} from "@/components/workspace/create-bar/gating";
import { activeAssetFor, destinationLabel, draftAssetPrompt, draftShotPrompt } from "@/components/workspace/create-bar/model";
import { DEFAULT_DURATION_S } from "@/src/media/dims";
import { REFERENCE_SLOTS } from "@/src/prompt/shot-mode";

const providers: ProviderEntry[] = [
  { provider: "runninghub", id: "rh", name: "RunningHub", status: "available" },
  { provider: "local", id: "local", name: "Local", status: "available" },
  { provider: "fal", id: "fal", name: "FAL", status: "not_setup" as ProviderEntry["status"], statusDetail: "no key" },
];

describe("providerRouting", () => {
  it("follows the selected provider and names none in the call", () => {
    const routing = providerRouting({ selected: { provider: "runninghub" }, providers, runOn: null });
    expect(routing.currentProviderKind).toBe("runninghub");
    expect(routing.callProvider).toBeUndefined();
    expect(routing.isProviderAvailable).toBe(true);
  });

  it("names another provider in the call only when this bar runs there", () => {
    expect(providerRouting({ selected: { provider: "runninghub" }, providers, runOn: "local" }).callProvider).toBe("local");
    expect(providerRouting({ selected: { provider: "runninghub" }, providers, runOn: "runninghub" }).callProvider).toBeUndefined();
  });

  it("defaults to Local, lists only ready providers, and reports the current one's status", () => {
    const routing = providerRouting({ selected: null, providers, runOn: "fal" });
    expect(routing.selectedProviderKind).toBe("local");
    expect(routing.runnable.map((p) => p.provider)).toEqual(["runninghub", "local"]);
    expect(routing.isProviderAvailable).toBe(false);
    expect(routing.providerDetail).toBe("no key");
  });

  it("is unavailable when the provider is not listed", () => {
    expect(providerRouting({ selected: { provider: "modal" }, providers: undefined, runOn: null }).isProviderAvailable).toBe(false);
  });
});

describe("barLayout", () => {
  const base = {
    activeTab: "scenes",
    mode: "shot" as const,
    isAudioMode: false,
    generatorKind: "frames" as const,
    docked: false,
    referenceCount: 0,
  };

  it("shows Frames' slots or References' row, never both", () => {
    expect(barLayout(base)).toMatchObject({ isVideoMode: true, showFrameSlots: true, showReferenceRow: false });
    expect(barLayout({ ...base, generatorKind: "references" })).toMatchObject({ showFrameSlots: false, showReferenceRow: true });
  });

  it("shows the reference row for stills and nothing of either for audio", () => {
    expect(barLayout({ ...base, mode: "face" })).toMatchObject({
      isImageMode: true,
      isAssetMode: true,
      showReferenceRow: true,
      showFrameSlots: false,
    });
    expect(barLayout({ ...base, mode: "media" }).isAssetMode).toBe(false);
    expect(barLayout({ ...base, isAudioMode: true })).toMatchObject({
      isVideoMode: false,
      isImageMode: false,
      showReferenceRow: false,
      showFrameSlots: false,
    });
  });

  it("docks on the media libraries or when asked, and is summoned on Scenes", () => {
    expect(barLayout(base).isDocked).toBe(false);
    for (const activeTab of ["images", "videos", "audio"]) expect(barLayout({ ...base, activeTab }).isDocked).toBe(true);
    expect(barLayout({ ...base, docked: true }).isDocked).toBe(true);
  });

  it("fills a video's reference slots at the limit", () => {
    expect(barLayout({ ...base, referenceCount: REFERENCE_SLOTS - 1 }).referenceSlotsFull).toBe(false);
    expect(barLayout({ ...base, referenceCount: REFERENCE_SLOTS }).referenceSlotsFull).toBe(true);
    expect(barLayout({ ...base, mode: "media", referenceCount: REFERENCE_SLOTS }).referenceSlotsFull).toBe(false);
  });
});

describe("tabDefaults", () => {
  it("sets each tab's generator and the frame or length it starts from", () => {
    expect(tabDefaults("images", "9:16")).toEqual({ mode: "media", imageQuality: "1080p", imageAspect: "9:16" });
    expect(tabDefaults("videos", "9:16")).toEqual({ mode: "shot", duration: DEFAULT_DURATION_S });
    expect(tabDefaults("scenes", "9:16")).toEqual({ mode: "shot", duration: DEFAULT_DURATION_S });
    expect(tabDefaults("characters", "9:16")).toEqual({ mode: "face", imageQuality: "1080p", imageAspect: "16:9" });
    expect(tabDefaults("locations", undefined)).toEqual({ mode: "location", imageQuality: "1080p", imageAspect: "16:9" });
    expect(tabDefaults("objects", "9:16")).toEqual({ mode: "object", imageQuality: "1080p", imageAspect: "9:16" });
  });

  it("leaves the bar as it is on any other tab", () => {
    expect(tabDefaults("audio", "16:9")).toBeNull();
  });
});

describe("generatorModeForAsset", () => {
  it("makes a character's sheet, a location or object still, else a Media still", () => {
    expect(["character", "location", "object", "prop", null].map(generatorModeForAsset)).toEqual([
      "face",
      "location",
      "object",
      "media",
      "media",
    ]);
  });
});

describe("modelChipLabel and promptPlaceholderKey", () => {
  it("names the provider's built-in speech model, never Breeze, which is a menu entry", () => {
    expect(modelChipLabel({ isAudioMode: true, isVideoMode: false, provider: "local", audioKind: "speech" })).not.toBe("Breeze TTS 2");
  });

  it("asks for what the bar is making", () => {
    expect(promptPlaceholderKey({ isAudioMode: true, audioKind: "music", activeTab: "videos" })).toBe("createBar.placeholder.music");
    expect(promptPlaceholderKey({ isAudioMode: true, audioKind: "sfx", activeTab: "audio" })).toBe("createBar.placeholder.sfx");
    expect(promptPlaceholderKey({ isAudioMode: false, audioKind: "speech", activeTab: "videos" })).toBe("createBar.placeholder.video");
    expect(promptPlaceholderKey({ isAudioMode: false, audioKind: "speech", activeTab: "characters" })).toBe(
      "createBar.placeholder.default",
    );
  });
});

describe("activeAssetFor", () => {
  const anna = { id: "a", name: "Anna" };
  const room = { id: "r", name: "Room" };

  it("binds an asset mode to the named target, else the open asset", () => {
    expect(activeAssetFor({ mode: "face", externalTargetAssetId: "r", allAssets: [anna, room], selectedAsset: anna })).toBe(room);
    expect(activeAssetFor({ mode: "face", externalTargetAssetId: null, allAssets: [anna, room], selectedAsset: anna })).toBe(anna);
  });

  it("binds Media to nothing, whatever is selected", () => {
    expect(activeAssetFor({ mode: "media", externalTargetAssetId: "r", allAssets: [anna, room], selectedAsset: anna })).toBeNull();
  });
});

describe("destinationLabel", () => {
  const base = {
    isAudioMode: false,
    audioKind: "speech" as const,
    audioShot: null,
    speaker: null,
    mode: "shot" as const,
    activeAsset: null,
    selectedShot: null,
  };

  it("names the shot, the asset's reference, or nothing for Media", () => {
    expect(destinationLabel({ ...base, selectedShot: { scene_number: 2, shot_number: 3 } })).toBe("Scene 2 - Shot 3");
    expect(destinationLabel({ ...base, mode: "location", activeAsset: { name: "Roof" } })).toBe("Roof · Reference");
    expect(destinationLabel({ ...base, mode: "media", selectedShot: { scene_number: 2, shot_number: 3 } })).toBeNull();
  });

  it("files audio in Voices, the track's shot, or the speaker's folder", () => {
    const audio = { ...base, isAudioMode: true };
    expect(destinationLabel({ ...audio, audioKind: "voice", audioShot: { scene_number: 1, shot_number: 1 } })).toBe("Voices");
    expect(destinationLabel({ ...audio, audioShot: { scene_number: 1, shot_number: 4 }, speaker: { name: "Anna" } })).toBe(
      "Scene 1 - Shot 4",
    );
    expect(destinationLabel({ ...audio, speaker: { name: "Anna" } })).toBe("Anna");
    expect(destinationLabel({ ...audio, audioKind: "music", speaker: { name: "Anna" } })).toBeNull();
  });
});

describe("drafts", () => {
  it("drafts nothing for a shot that says nothing yet", () => {
    expect(draftShotPrompt({ description: "" }, "cinematic")).toBe("");
  });

  it("drafts a shot from its description and framing", () => {
    const draft = draftShotPrompt({ description: "She opens the door.", intent: { shot_size: "close-up" } }, "cinematic");
    expect(draft).toContain("She opens the door.");
    expect(draft.toLowerCase()).toContain("close-up");
  });

  it("drafts an asset's reference, keeps an authored one, and has none for other kinds", () => {
    const asset = { kind: "character", name: "Anna", description: "a tall woman" };
    expect(draftAssetPrompt(asset, "cinematic")).toContain("a tall woman");
    expect(draftAssetPrompt({ ...asset, reference_prompt: "my words", reference_prompt_source: "authored" }, "cinematic")).toBe("my words");
    expect(draftAssetPrompt({ ...asset, reference_prompt: "old draft", reference_prompt_source: "drafted" }, "cinematic")).not.toBe(
      "old draft",
    );
    expect(draftAssetPrompt({ ...asset, kind: "media" }, "cinematic")).toBeNull();
  });
});
