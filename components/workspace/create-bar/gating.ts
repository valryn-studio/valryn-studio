import { DEFAULT_DURATION_S, type AspectRatio, type ImageQuality } from "@/src/media/dims";
import { REFERENCE_SLOTS, type GeneratorKind } from "@/src/prompt/shot-mode";
import { getProviderAudioModelLabel, getProviderModelLabel } from "@/src/providers/labels";
import type { MessageKey } from "@/src/i18n";
import type { AudioCreateKind } from "./AudioSettingsPopover";
import { isAssetMode, type GeneratorMode } from "./model";
import type { ProviderStatus } from "./ProviderNotice";

/**
 * Which controls the create bar shows for what it is making, and where its
 * render runs. Pure: the bar passes its state in and draws what comes out.
 */

export type ProviderKind = "fal" | "local" | "modal" | "runninghub";

/** A connection as the bar lists it. */
export interface ProviderEntry {
  provider: ProviderKind;
  id: string;
  name: string;
  status: ProviderStatus;
  statusDetail?: string;
}

/**
 * Where this bar's renders run: the selected provider, or another ready one
 * picked for this bar only (`runOn`). `callProvider` is what the op is told,
 * and only when it differs from the selection; the server resolves the rest.
 */
export function providerRouting(opts: {
  selected: { provider: ProviderKind } | null | undefined;
  providers: ProviderEntry[] | undefined;
  runOn: ProviderKind | null;
}) {
  const selectedProviderKind = opts.selected?.provider || "local";
  const currentProviderKind = opts.runOn ?? selectedProviderKind;
  const current = (opts.providers || []).find((p) => p.provider === currentProviderKind);
  return {
    selectedProviderKind,
    currentProviderKind,
    callProvider: opts.runOn && opts.runOn !== selectedProviderKind ? opts.runOn : undefined,
    runnable: (opts.providers || []).filter((p) => p.status === "available"),
    providerStatus: current?.status,
    providerDetail: current?.statusDetail,
    isProviderAvailable: current?.status === "available",
  };
}

/** What the bar is making, and so which of its controls it shows. */
export function barLayout(opts: {
  activeTab: string;
  mode: GeneratorMode;
  isAudioMode: boolean;
  generatorKind: GeneratorKind;
  docked: boolean;
  /** References the request already carries: the shot's own, its gaps, and those staged in the bar. */
  referenceCount: number;
}) {
  const isVideoMode = opts.mode === "shot" && !opts.isAudioMode;
  return {
    isVideoMode,
    isImageMode: !isVideoMode && !opts.isAudioMode,
    isAssetMode: isAssetMode(opts.mode),
    /*
      Docked on the media libraries; summoned everywhere else.

      On Scenes the bar is the *generate* step, opened from a shot card, so it
      arrives over a scrim with the shot's prompt in it and leaves when the job is
      queued. Leaving it docked under the scene made it a permanent second copy of
      whichever shot happened to be selected.
    */
    isDocked: opts.activeTab === "images" || opts.activeTab === "videos" || opts.activeTab === "audio" || opts.docked,
    /*
      The two generators, and what each one is allowed to show.

      `showFrameSlots` puts the reference row away rather than disabling it: the
      two are mutually exclusive at the checkpoint, so showing both would be the
      two-fillable-panels UI the model contract rules out.
    */
    showFrameSlots: !opts.isAudioMode && isVideoMode && opts.generatorKind === "frames",
    showReferenceRow: !opts.isAudioMode && (!isVideoMode || opts.generatorKind === "references"),
    /*
      Four slots. Not H3's budget — that is nine images and three videos, and the
      graph builder holds it — but how much one request is asked to be about.
    */
    referenceSlotsFull: isVideoMode && opts.referenceCount >= REFERENCE_SLOTS,
  };
}

/** What opening a tab sets the bar to: its generator, and the frame or length that generator starts from. */
export function tabDefaults(
  activeTab: string,
  projectAspectRatio: AspectRatio | undefined,
): {
  mode: GeneratorMode;
  imageQuality?: ImageQuality;
  imageAspect?: AspectRatio;
  duration?: number;
} | null {
  switch (activeTab) {
    case "images":
      return { mode: "media", imageQuality: "1080p", imageAspect: projectAspectRatio || "16:9" };
    case "videos":
      return { mode: "shot", duration: DEFAULT_DURATION_S };
    case "characters":
      return { mode: "face", imageQuality: "1080p", imageAspect: "16:9" };
    case "locations":
      return { mode: "location", imageQuality: "1080p", imageAspect: projectAspectRatio || "16:9" };
    case "objects":
      return { mode: "object", imageQuality: "1080p", imageAspect: projectAspectRatio || "16:9" };
    case "scenes":
      return { mode: "shot", duration: DEFAULT_DURATION_S };
    default:
      return null;
  }
}

/** The generator an open asset makes: a character's sheet, a location or object still, else a still for Media. */
export function generatorModeForAsset(kind: string | null | undefined): GeneratorMode {
  return kind === "character" ? "face" : kind === "location" ? "location" : kind === "object" ? "object" : "media";
}

/** The provider's built-in model for what the bar makes; the model menu adds Turbo, Breeze and plugins beside it. */
export function modelChipLabel(opts: {
  isAudioMode: boolean;
  isVideoMode: boolean;
  provider: ProviderKind;
  audioKind: AudioCreateKind;
}): string {
  return opts.isAudioMode
    ? getProviderAudioModelLabel(opts.provider, opts.audioKind)
    : getProviderModelLabel(opts.provider, opts.isVideoMode ? "video" : "image");
}

/** What the prompt box asks for. */
export function promptPlaceholderKey(opts: { isAudioMode: boolean; audioKind: AudioCreateKind; activeTab: string }): MessageKey {
  if (opts.isAudioMode) {
    return opts.audioKind === "speech"
      ? "createBar.placeholder.speech"
      : opts.audioKind === "voice"
        ? "createBar.placeholder.voice"
        : opts.audioKind === "music"
          ? "createBar.placeholder.music"
          : "createBar.placeholder.sfx";
  }
  return opts.activeTab === "images"
    ? "createBar.placeholder.image"
    : opts.activeTab === "videos"
      ? "createBar.placeholder.video"
      : "createBar.placeholder.default";
}
