"use client";

import React, { useState, useEffect, useRef } from "react";
import {
  DEFAULT_DURATION_S,
  defaultImageSettings,
  resolveDuration,
  type AspectRatio,
  type AssetImageRole,
  type ImageQuality,
  type VideoQuality,
} from "@/src/server/comfy/dims";
import { AudioSettingsPopover, type AudioCreateKind } from './create-bar/AudioSettingsPopover';
import { Icon, ICON_STROKE } from "../ui/icons";
import { fetchActiveJobs } from "../ui/queue-state";
import { checkedFetch } from "../ui/request";
import { queueGeneration } from "../ui/ops";
import { useDismiss } from "../ui/useDismiss";
import { draftKey, readDraft, saveDraft, clearDraft } from "./prompt-drafts";
import { generatorKindForMode, type GeneratorKind } from "@/src/prompt/shot-mode";
import type { VoiceAge, VoiceSex } from "@/src/prompt/voice-traits";
import {
  activeAssetFor,
  anchorFromPath,
  destinationLabel,
  draftAssetPrompt,
  draftShotPrompt,
  type AttachedReference,
  type GeneratorMode,
} from "./create-bar/model";
import { barLayout, generatorModeForAsset, modelChipLabel, promptPlaceholderKey, providerRouting, tabDefaults, type ProviderEntry, type ProviderKind } from "./create-bar/gating";
import { sfxLongestDuration, sourceTakeReference, unvoicedReason, type AudioTrigger, type SourceTake, type VoiceLanguage } from "./create-bar/audio";
import { speechEnginesOffered, turboApplies, workflowChoice, type VideoWorkflowOption } from "./create-bar/video-workflows";
import type { SpeechEngine, StillsModel } from "@/src/server/providers/fixtures";
import { attachStagedReferences, audioGenerationRequest, prepareShot, queueImage, queueShotVideo, saveAuthoredReferencePrompt } from "./create-bar/submit";
import { useCreateBarPrices, useOutsidePress, usePromptBoxHeight, useSpeakerVoices, useWorkflowPlugins, useWriteQueue } from "./create-bar/hooks";
import { useAudioComposer } from "./create-bar/useAudioComposer";
import { useShotReferences } from "./create-bar/useShotReferences";
import { FramePair } from "./create-bar/FrameSlot";
import { ReferenceStrip } from "./create-bar/ReferenceStrip";
import { AudioSlot, type GuideAudio } from "./create-bar/AudioSlot";
import { SpeechControls, TakePicker, VoiceDesignControls } from "./create-bar/AudioModeControls";
import { PromptFields } from "./create-bar/PromptFields";
import { BarNotices } from "./create-bar/BarNotices";
import { ModelChip, RunOnSelect, SettingsPill } from "./create-bar/GeneratorOptions";
import { GenerateSettingsPopover } from "./create-bar/GenerateSettingsPopover";
import { ProviderNotice, providerBlockReason } from "./create-bar/ProviderNotice";
import { AddReferenceButton, DestinationPill, SendButton, SendPrice } from "./create-bar/SendRow";
import { CreateBarPickers } from "./create-bar/CreateBarPickers";
import voiceLibrary from "@/config/voices.json";
import { useT } from "@/src/i18n";

export type { SourceTake } from "./create-bar/audio";

interface CreateBarProps {
  projectId: string;
  projectAspectRatio?: AspectRatio;
  projectVideoQuality?: VideoQuality;
  projectImageQuality?: ImageQuality;
  projectStylePreset?: string;
  onProjectChange?: () => void;
  activeTab: "images" | "videos" | "characters" | "locations" | "objects" | "scenes" | string;
  generationProvider?: { provider: ProviderKind; connection_id: string } | null;
  providers?: ProviderEntry[];
  onOpenSettingsConnections?: () => void;
  selectedShot: any | null;
  selectedAsset: any | null;
  allAssets: any[];
  onCreated: () => void;
  /** Shots with their scene and shot numbers, to name the shot a track lands in. */
  audioShots?: Array<{ id: string; scene_number?: number | null; shot_number?: number | null }>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  externalTrigger?: (AudioTrigger & {
    mode: GeneratorMode;
    prompt?: string;
    targetAssetId?: string;
    targetShotId?: string;
    attachedRefs?: AttachedReference[];
    locked?: boolean;
  }) | null;
  /** Use the persistent library layout inside a filtered media folder. */
  docked?: boolean;
  /** Put this speech clip in the open shot's Audio slot (reuse from an audio card). */
  guideAudioRequest?: (GuideAudio & { shotId: string; nonce: number }) | null;
}


export function CreateBar({
  projectId,
  projectAspectRatio = "16:9",
  projectVideoQuality = "768p",
  projectImageQuality = "1080p",
  projectStylePreset = "cinematic",
  onProjectChange,
  activeTab,
  generationProvider,
  providers = [],
  onOpenSettingsConnections,
  selectedShot,
  selectedAsset,
  allAssets,
  onCreated,
  open,
  onOpenChange,
  externalTrigger,
  docked = false,
  guideAudioRequest = null,
  audioShots = [],
}: CreateBarProps) {
  const t = useT();
  const isAudioMode = activeTab === "audio" || !!externalTrigger?.audioKind;
  const {
    audioKind, audioDuration, setAudioDuration, audioSeed, setAudioSeed, audioLyrics, setAudioLyrics,
    audioInstrumental, setAudioInstrumental, audioSource, showTakePicker, setShowTakePicker,
    speakerId, setSpeakerId, voiceName, setVoiceName, voiceLanguage, voiceSex, setVoiceSex, voiceAge, setVoiceAge,
    changeKind, changeSource, changeVoiceTraits,
  } = useAudioComposer(externalTrigger, selectedAsset);
  /*
    A track lands in the shot it is generated from (an open shot, or a take's
    "Generate sound"); anything else is a free generation into Unassigned.
    There is no destination picker, as there is none for images and videos.
  */
  const audioShotId: string | null = isAudioMode ? externalTrigger?.targetShotId ?? selectedShot?.id ?? null : null;
  // The project's shot list carries the scene and shot numbers the label needs.
  const audioShot = audioShotId ? audioShots.find((shot) => shot.id === audioShotId) ?? (selectedShot?.id === audioShotId ? selectedShot : null) : null;

  const promptKey = draftKey(
    projectId,
    // One draft per audio kind: choosing where a track lands never swaps out what was typed.
    isAudioMode ? `audio:${audioKind}` : selectedShot?.id || selectedAsset?.id || externalTrigger?.targetShotId || externalTrigger?.targetAssetId || activeTab
  );
  const activePromptKey = useRef(promptKey);
  activePromptKey.current = promptKey;

  const [mode, setMode] = useState<GeneratorMode>("shot");
  const [falImageResolution, setFalImageResolution] = useState<"1080p" | "2K">("1080p");
  const [falImageQuality, setFalImageQuality] = useState<"low" | "medium" | "high">("low");
  const [prompt, setPrompt] = useState("");
  /*
    Whether the user has touched the box since it was last drafted.

    The draft is derived - project style, the shot's description and framing,
    and the reference labels the composer allocated - so it is rewritten
    whenever any of those change. That redraft must never eat an edit in
    progress, and it did: the effect keyed on `shots.updated_at`, and attaching
    a reference bumps `updated_at`, so adding a picture halfway through writing
    a prompt replaced the prompt.
  */
  const [promptDirty, setPromptDirty] = useState(false);
  /*
    The shot's one-line description.

    Deliberately its own field rather than the prompt's first sentence. The
    prompt is 400 words of staging and dialogue; this is the line the spine
    shows, and deriving it produced card headlines like "Pitch black." and
    "subject_reference".
  */
  const [shotDescription, setShotDescription] = useState("");
  const [externalTargetAssetId, setExternalTargetAssetId] = useState<string | null>(null);
  const appliedExternalTriggerRef = useRef<any>(null);
  const [showSettings, setShowSettings] = useState(false);
  const settingsContainerRef = useRef<HTMLDivElement | null>(null);

  /** The picked plugin; null renders with the provider's built-in model. */
  const [showWorkflowDropdown, setShowWorkflowDropdown] = useState(false);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(null);
  const [selectedImageWorkflowId, setSelectedImageWorkflowId] = useState<string | null>(null);
  /** This bar's renders on another provider than the selected one (the op's `provider`); null follows the selection. */
  const [runOn, setRunOn] = useState<ProviderKind | null>(null);
  const workflowContainerRef = useRef<HTMLDivElement | null>(null);

  useDismiss(showWorkflowDropdown, workflowContainerRef, () => setShowWorkflowDropdown(false), { escape: true });
  useDismiss(showSettings, settingsContainerRef, () => setShowSettings(false), { escape: true });
  const [imageAspect, setImageAspect] = useState<AspectRatio>("16:9");
  const [imageQuality, setImageQuality] = useState<ImageQuality>(projectImageQuality);
  const [duration, setDuration] = useState<number>(DEFAULT_DURATION_S);
  /*
    Which video generator the bar is pointed at — Frames or References.

    Google Flow calls these Frames and Ingredients; the second is renamed for
    what it holds, the first is Flow's own word and stays. It was briefly
    "Images", which was wrong on the one surface that also has an Images library
    and an image generator — three meanings of the word within a few pixels, and
    the toggle read as an instruction to generate a picture.

    They are not two fillable panels: the reference checkpoint has no storyboard
    inputs and the frame-anchored node has no reference slots, so picking one
    puts the other's inputs away rather than greying them out. `resolveShotMode`
    turns this plus the anchors into the schema's five modes, and the server
    derives the same answer from the same inputs.
  */
  const [generatorKind, setGeneratorKind] = useState<GeneratorKind>("frames");
  const [frameStart, setFrameStart] = useState<AttachedReference | null>(null);
  const [frameEnd, setFrameEnd] = useState<AttachedReference | null>(null);
  const [framePickerSlot, setFramePickerSlot] = useState<"start" | "end" | null>(null);
  const [generating, setGenerating] = useState(false);
  /** The Turbo builds of H3 video and Qwen stills, not on FAL; off unless switched on. */
  const [turbo, setTurbo] = useState(false);
  /** Krea 2 Turbo for stills, not on FAL; off unless picked. */
  const [stillsModel, setStillsModel] = useState<StillsModel | null>(null);
  /** Speech and voice design with Breeze TTS 2 or Drama 3 instead of Qwen3-TTS; Qwen3-TTS unless picked. */
  const [pickedSpeechEngine, setPickedSpeechEngine] = useState<SpeechEngine>("qwen");
  const [error, setError] = useState<string | null>(null);
  const { pendingWrites, pendingWritesRef, runWrite } = useWriteQueue();
  const transientShotIdRef = useRef<string | null>(null);
  const [batchCount, setBatchCount] = useState<1 | 2 | 3 | 4>(1);
  // Sync draft when promptKey changes
  useEffect(() => {
    const saved = readDraft(promptKey);
    if (saved !== undefined) {
      setPrompt(saved);
      setPromptDirty(false);
    } else if (isAudioMode && externalTrigger?.prompt === undefined) {
      setPrompt('');
      setPromptDirty(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the draft slot alone; the prompt and mode it reads are not reasons to reload it.
  }, [promptKey]);

  const {
    attachedRefs, setAttachedRefs, shotRefs, setShotRefs, shotGaps, setShotGaps, stagedRefs, referenceCount, pickerIds,
    availableProjectImages, showRefPicker, setShowRefPicker,
    loadShotRefs, detachShotAsset, addPickedReference, uploadRefFile, removeAttachedRef, openRefPicker,
  } = useShotReferences({
    projectId, selectedShot, mode, isAudioMode, promptKey, activePromptKey, externalPrompt: externalTrigger?.prompt,
    runWrite, onProjectChange, setPrompt, setError,
  });
  const [guideAudio, setGuideAudio] = useState<GuideAudio | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);

  /*
    Sync mode when the active tab changes.

    An external trigger (Generate Portrait Only, Generate) sets the refs and
    the target, and it can land in the same commit as a selection change — so
    this clears them only when nothing was handed in, or the trigger's payload
    is wiped the moment it arrives.
  */
  useEffect(() => {
    if (externalTrigger) return;
    setPrompt("");
    setPromptDirty(false);
    setShotDescription("");
    setAttachedRefs([]);
    setShotRefs([]);
    setShotGaps([]);
    setFrameStart(null);
    setFrameEnd(null);
    setGuideAudio(null);
    setGeneratorKind("frames");
    setExternalTargetAssetId(null);
    setShowSettings(false);

    const defaults = tabDefaults(activeTab, projectAspectRatio);
    if (!defaults) return;
    setMode(defaults.mode);
    if (defaults.imageQuality) setImageQuality(defaults.imageQuality);
    if (defaults.imageAspect) setImageAspect(defaults.imageAspect);
    if (defaults.duration !== undefined) setDuration(defaults.duration);
  }, [activeTab, externalTrigger, projectAspectRatio, setAttachedRefs, setShotRefs, setShotGaps]);

  // Clear any stale errors when navigating tabs, changing modes, or switching shots/assets
  useEffect(() => {
    setError(null);
  }, [activeTab, externalTrigger, mode, externalTargetAssetId, selectedAsset?.id, selectedShot?.id]);

  // Handle external triggers from AssetsView and the media libraries
  useEffect(() => {
    if (!externalTrigger) {
      appliedExternalTriggerRef.current = null;
      return;
    }
    if (appliedExternalTriggerRef.current === externalTrigger) return;
    appliedExternalTriggerRef.current = externalTrigger;

    onOpenChange(true);
    setMode(externalTrigger.mode);
    setExternalTargetAssetId(externalTrigger.targetAssetId ?? null);
    if (externalTrigger.prompt !== undefined) {
      // A reused prompt is the user's own text arriving from a past take, so
      // it is an edit, not a draft: nothing may redraft over it.
      setPrompt(externalTrigger.prompt);
      saveDraft(promptKey, externalTrigger.prompt);
      // The kind may change in this same commit, which moves the draft key; the line follows it.
      if (externalTrigger.audioKind) saveDraft(draftKey(projectId, `audio:${externalTrigger.audioKind}`), externalTrigger.prompt);
      setPromptDirty(true);
    }
    if (externalTrigger.attachedRefs) setAttachedRefs(externalTrigger.attachedRefs);
    setTimeout(() => promptInputRef.current?.focus(), 100);
  }, [externalTrigger, onOpenChange, promptKey, projectId, setAttachedRefs]);

  // Default framing per role
  useEffect(() => {
    if (mode === "shot") return;
    const defaults = defaultImageSettings(mode as AssetImageRole);
    setImageAspect(defaults.aspect);
    setImageQuality(defaults.quality);
  }, [mode]);

  // Duration sync
  useEffect(() => {
    if (!selectedShot) return;
    setDuration(selectedShot?.duration_s ?? DEFAULT_DURATION_S);
  }, [selectedShot]);

  /*
    An open shot loads its prompt into the bar, combining project style, camera framing,
    movement, and shot description.
  */
  useEffect(() => {
    if (!selectedShot) return;
    setMode("shot");
    setShotDescription(selectedShot.description || "");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the shot's id and description; other shot fields must not reset the bar.
  }, [selectedShot?.id, selectedShot?.description]);

  useEffect(() => {
    if (!selectedShot) return;
    setAttachedRefs([]);
    setGuideAudio(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs only when another shot opens.
  }, [selectedShot?.id]);

  // Declared after the shot reset above so a request for the shot just opened survives it.
  useEffect(() => {
    if (!guideAudioRequest || guideAudioRequest.shotId !== selectedShot?.id) return;
    setGuideAudio({ id: guideAudioRequest.id, name: guideAudioRequest.name, file_path: guideAudioRequest.file_path });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- each request is taken once, by its nonce.
  }, [guideAudioRequest?.nonce, selectedShot?.id]);

  /*
    Reopening a shot reopens the generator it was written for.

    The mode column says which checkpoint, and `generatorKindForMode` is the one
    place that maps the five modes back onto the two the user sees — so a shot
    saved as I2VA comes back with its opening still in the slot rather than as a
    Ref2VA shot with an invisible anchor.
  */
  useEffect(() => {
    if (!selectedShot || pendingWritesRef.current > 0) return;
    const anchors = selectedShot.intent?.frame_anchors || {};
    setFrameStart(anchors.start ? anchorFromPath(anchors.start) : null);
    setFrameEnd(anchors.end ? anchorFromPath(anchors.end) : null);
    setGeneratorKind(generatorKindForMode(selectedShot.mode));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the fields that set the frames; pendingWrites holds it while the bar's own writes land.
  }, [selectedShot?.id, selectedShot?.mode, selectedShot?.intent?.frame_anchors?.start, selectedShot?.intent?.frame_anchors?.end, pendingWrites]);

  // FAL runs MiniMax H3 for Frames (text- or image-to-video) and References.

  /*
    The shot's draft, redrawn from what it is made of.

    Project style, the shot's own description, its framing and movement, and the
    labels the composer allocated for its references. Nothing is stored: the
    text belongs to the generation that used it, and the box is a draft of the
    next one. `promptDirty` stops this from redrawing over an edit in progress -
    which is what attaching a reference used to do, because attaching one bumps
    the shot's `updated_at`.
  */
  const lastDraftedShotIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (isAudioMode) return;
    if (!selectedShot) {
      lastDraftedShotIdRef.current = null;
      return;
    }

    const isNewShot = lastDraftedShotIdRef.current !== selectedShot.id;
    if (isNewShot) {
      lastDraftedShotIdRef.current = selectedShot.id;
      setPromptDirty(false);
    } else if (promptDirty) {
      return;
    }

    const saved = readDraft(promptKey);
    if (saved !== undefined || selectedShot.prompt_override != null) {
      setPrompt(saved ?? selectedShot.prompt_override);
      setPromptDirty(true);
      return;
    }
    setPrompt(draftShotPrompt(selectedShot, projectStylePreset));
  }, [
    promptDirty,
    selectedShot?.id,
    selectedShot?.description,
    selectedShot?.prompt_override,
    selectedShot?.intent?.shot_size,
    selectedShot?.intent?.camera?.motion,
    selectedShot,
    projectStylePreset,
    promptKey,
    isAudioMode,
  ]);

  // An open asset binds the bar to it: its reference sheet, or a still for Media.
  useEffect(() => {
    if (!selectedAsset) return;
    setMode(generatorModeForAsset(selectedAsset.kind));
    setExternalTargetAssetId(selectedAsset.id);
  }, [selectedAsset]);

  // And drafts its prompt (`draftAssetPrompt`), never over an edit in progress.
  useEffect(() => {
    if (isAudioMode || !selectedAsset || promptDirty) return;
    const drafted = draftAssetPrompt(selectedAsset, projectStylePreset);
    if (drafted !== null) setPrompt(drafted);
  }, [
    promptDirty,
    selectedAsset?.id,
    selectedAsset?.kind,
    selectedAsset?.name,
    selectedAsset?.reference_prompt,
    selectedAsset?.description,
    selectedAsset?.reference_prompt_source,
    selectedAsset,
    projectStylePreset,
    isAudioMode,
  ]);

  useEffect(() => {
    const saved = readDraft(promptKey);
    if (saved !== undefined && externalTrigger?.prompt === undefined) {
      setPrompt(saved);
      setPromptDirty(true);
    }
  }, [promptKey, activeTab, externalTrigger]);

  useEffect(() => {
    // A destination change starts a new Create session. Retain a newly made
    // shot only while its own prompt destination remains active, so a failed
    // retry cannot create a second empty shot.
    transientShotIdRef.current = null;
  }, [promptKey]);

  useEffect(() => {
    loadShotRefs();
  }, [loadShotRefs]);

  /*
    Authored drafts live in a destination-keyed session cache and survive dismissal.
  */
  const dismiss = () => {
    setError(null);
    onOpenChange(false);
  };

  // What the bar is making, where it runs, and so what it shows.
  const { selectedProviderKind, currentProviderKind, callProvider, runnable, providerStatus, providerDetail, isProviderAvailable } =
    providerRouting({ selected: generationProvider, providers, runOn });
  const isFal = currentProviderKind === "fal";
  const { isVideoMode, isImageMode, isAssetMode, isDocked, showFrameSlots, showReferenceRow, referenceSlotsFull } =
    barLayout({ activeTab, mode, isAudioMode, generatorKind, docked, referenceCount });

  const speechEngines = isAudioMode ? speechEnginesOffered({ audioKind, provider: currentProviderKind }) : [];
  // A picked engine this kind or provider does not offer falls back to the provider's TTS.
  const speechEngine: SpeechEngine = pickedSpeechEngine !== "qwen" && speechEngines.includes(pickedSpeechEngine) ? pickedSpeechEngine : "qwen";
  // The built-in model's name; Breeze, Drama 3 and Turbo are entries in the model menu beside it.
  const modelLabel = modelChipLabel({ isAudioMode, isVideoMode, provider: currentProviderKind, audioKind });

  // Video can render with a workflow plugin instead, and stills with a still plugin.
  const videoWorkflows = useWorkflowPlugins(isVideoMode, currentProviderKind);
  const imageWorkflows = useWorkflowPlugins(isImageMode, currentProviderKind, "image");
  const { activeWorkflow, activeImageWorkflow, options: workflowOptions, selected: selectedOption, chipLabel, showMenu: showWorkflowMenu } = workflowChoice({
    isVideoMode, isImageMode, provider: currentProviderKind, modelLabel, videoWorkflows, imageWorkflows,
    selectedWorkflowId, selectedImageWorkflowId, generatorKind,
    speechEngines, speechEngine, turbo, stillsModel,
  });
  // Turbo is picked in the model menu, which offers it only where it applies.
  const showTurbo = turboApplies({ kind: isAudioMode ? "audio" : isVideoMode ? "video" : "image", provider: currentProviderKind, workflowId: (isVideoMode ? activeWorkflow : activeImageWorkflow)?.id ?? null });
  const effectiveTurbo = showTurbo && turbo;
  const effectiveStillsModel = isImageMode ? selectedOption?.stillsModel ?? null : null;

  const { speakerCharacters, projectVoices, narratorVoice, assignSpeakerVoice } = useSpeakerVoices(projectId, allAssets, isAudioMode);
  const speaker = speakerCharacters.find((character) => character.id === speakerId) ?? null;
  /** Why this line cannot be voiced yet, or null. */
  const speechVoiceBlock = unvoicedReason({ isAudioMode, audioKind, speaker, narratorVoice });
  const voicePassage = (voiceLibrary.passages as Record<string, string>)[voiceLanguage];

  const activeAsset = activeAssetFor({ mode, externalTargetAssetId, allAssets, selectedAsset });
  const destination = destinationLabel({ isAudioMode, audioKind, audioShot, speaker, mode, activeAsset, selectedShot });
  const clip = resolveDuration(duration);

  const { videoQualities, musicPromptOnly, audioCost, audioPill, generatePrice, settingsPill, sendPrice } = useCreateBarPrices({
    provider: currentProviderKind,
    isAudioMode,
    isVideoMode,
    speechEngine,
    audioKind,
    audioDuration,
    audioInstrumental,
    audioSourceId: audioSource?.id ?? null,
    promptText: prompt,
    voicePassage,
    projectAspectRatio,
    projectVideoQuality,
    imageAspect,
    imageQuality,
    duration,
    generatorKind,
    referenceCount,
    attachedReferences: attachedRefs.length,
    batchCount,
    turbo: effectiveTurbo,
    stillsModel: effectiveStillsModel,
    videoWorkflow: activeWorkflow,
    imageWorkflow: activeImageWorkflow,
    falImageResolution,
    falImageQuality,
  });

  // A docked bar minimizes to its Generate pill on a press anywhere outside it.
  const markPointerInside = useOutsidePress(open && isDocked, dismiss);

  const { maxHeight: PROMPT_MAX_PX, fit: adjustTextareaHeight } = usePromptBoxHeight(promptInputRef, [prompt, open, selectedShot?.id]);

  const changeAudioKind = (kind: AudioCreateKind) => {
    changeKind(kind, currentProviderKind);
    setError(null);
  };
  const changeAudioSource = (source: SourceTake | null) => changeSource(source, currentProviderKind);

  const patchProject = async (patch: Record<string, string>) => {
    try {
      await runWrite(() => checkedFetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      }).then(() => undefined));
      onProjectChange?.();
    } catch (err: any) { setError(err.message || t("createBar.saveFailed")); }
  };

  const persistDuration = async (seconds: number) => {
    try {
      if (!selectedShot?.id) return;
      await runWrite(() => checkedFetch(`/api/projects/${projectId}/shots/${selectedShot.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ duration_s: seconds }),
      }).then(() => undefined));
      onProjectChange?.();
    } catch (err: any) { setError(err.message || t("createBar.saveDurationFailed")); }
  };

  /** The audio op the film agent calls too; the click is the consent. Says why nothing was queued, or null. */
  const queueAudio = async (): Promise<string | null> => {
    if (speechVoiceBlock) return t("createBar.voiceBlockBefore", { reason: speechVoiceBlock });
    const request = audioGenerationRequest({
      kind: audioKind,
      prompt,
      provider: callProvider,
      speechEngine,
      speakerId: speaker?.id ?? null,
      shotId: audioShotId,
      voice: { name: voiceName, language: voiceLanguage, sex: voiceSex, age: voiceAge },
      promptOnly: musicPromptOnly,
      durationS: audioDuration,
      seed: audioSeed,
      instrumental: audioInstrumental,
      lyrics: audioLyrics,
      sourceTakeId: audioSource?.id ?? null,
    });
    await queueGeneration(projectId, request.op, request.input);
    return null;
  };

  /** Make or move the shot onto the generator showing, attach what References staged, and queue its takes. */
  const queueShot = async (): Promise<string | null> => {
    const prepared = await prepareShot({
      projectId,
      shotId: selectedShot?.id || transientShotIdRef.current,
      selectedShot,
      generatorKind,
      frameStart,
      frameEnd,
      duration,
      shotDescription,
      prompt,
      onShotCreated: (id) => {
        transientShotIdRef.current = id;
      },
    });
    if (prepared.error !== null) return prepared.error;

    if (generatorKind === "references") {
      await attachStagedReferences({
        projectId,
        shotId: prepared.shotId,
        attachedRefs,
        knownProjectImages: availableProjectImages,
      });
    }

    const queued = await queueShotVideo({
      projectId,
      shotId: prepared.shotId,
      prompt,
      batchCount,
      aspectRatio: projectAspectRatio,
      videoQuality: projectVideoQuality,
      generatorKind,
      attachedRefs,
      guideAudioId: guideAudio?.id ?? null,
      workflow: activeWorkflow?.id ?? null,
      turbo: effectiveTurbo,
      provider: callProvider,
    });
    if (queued.error !== null) return queued.error;
    transientShotIdRef.current = null;
    return null;
  };

  /** Queue a still for the asset the bar is bound to, or for Media; an edited asset prompt is kept as the asset's own. */
  const queueStill = async (): Promise<string | null> => {
    const targetAssetId = isAssetMode ? activeAsset?.id || null : null;

    if (isAssetMode && !targetAssetId) return t("createBar.pickAsset");

    if (isAssetMode && targetAssetId && promptDirty) {
      await saveAuthoredReferencePrompt(projectId, targetAssetId, prompt);
    }

    const queued = await queueImage({
      projectId,
      targetAssetId,
      prompt,
      batchCount,
      aspectRatio: imageAspect,
      imageQuality,
      fal: isFal ? { quality: falImageQuality, resolution: falImageResolution } : undefined,
      attachedRefs,
      turbo: effectiveTurbo,
      model: effectiveStillsModel,
      workflow: activeImageWorkflow?.id ?? null,
      provider: callProvider,
    });
    return queued.error;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || generating) return;
    if (pendingWritesRef.current > 0) {
      setError(t("createBar.waitForSaves"));
      return;
    }

    setGenerating(true);
    setError(null);

    try {
      const refused = isAudioMode ? await queueAudio() : mode === "shot" ? await queueShot() : await queueStill();
      if (refused !== null) {
        setError(refused);
        return;
      }

      /*
        A shot keeps its prompt: it is the shot's text, not a one-off request,
        and clearing the box after Render would read as the shot being emptied.
        Every other mode clears, because there the prompt was the request.
      */
      if (mode === "shot" && selectedShot) {
        /*
          The shot's text is saved on the row, so the overlay closes rather than
          sitting over the scene it just queued work for.
        */
        onOpenChange(false);
        /*
          Refs picked in the bar became attachments on the shot, so they come
          back as labelled shot references rather than staying as a second,
          unlabelled copy of themselves.
        */
        setAttachedRefs([]);
        loadShotRefs();
      }

      if (!(mode === "shot" && selectedShot)) {
        clearDraft(promptKey);
        setPrompt("");
        setVoiceName("");
        setVoiceSex(null);
        setVoiceAge(null);
        setPromptDirty(false);
        setAttachedRefs([]);
        onOpenChange(false);
      }
      fetchActiveJobs(projectId);
      onCreated();
    } catch (err: any) {
      console.error("Generation failed:", err);
      setError(err?.message || t("common.serverUnreachable"));
    } finally {
      setGenerating(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (prompt.trim() && !generating) {
        handleSubmit(e as any);
      }
    }
  };

  const handlePromptChange = (value: string) => {
    setPrompt(value);
    saveDraft(promptKey, value);
    setPromptDirty(true);
    adjustTextareaHeight();
    if (error) setError(null);
  };

  /** Sex, age and language write their words into the description, which is sent as shown. */
  const setVoiceTraits = (sex: VoiceSex | null, age: VoiceAge | null, language: VoiceLanguage) => {
    const next = changeVoiceTraits(sex, age, language, prompt);
    if (next !== prompt) handlePromptChange(next);
  };

  const clearFrameSlot = (slot: "start" | "end") => (slot === "start" ? setFrameStart : setFrameEnd)(null);
  const swapFrames = () => {
    const previous = frameStart;
    setFrameStart(frameEnd);
    setFrameEnd(previous);
  };

  /** In video the menu picks the workflow, and with it Frames or References; for stills, the model or plugin. */
  const pickWorkflow = (option: VideoWorkflowOption) => {
    if (isAudioMode) {
      setPickedSpeechEngine(option.speechEngine ?? "qwen");
      setShowWorkflowDropdown(false);
      return;
    }
    setTurbo(!!option.turbo);
    setStillsModel(option.stillsModel ?? null);
    if (isVideoMode) {
      setSelectedWorkflowId(option.workflowId);
      setGeneratorKind(option.generatorKind);
    } else {
      setSelectedImageWorkflowId(option.workflowId);
    }
    setShowWorkflowDropdown(false);
  };

  /** Another provider for this bar's renders, or the selection again; a plugin picked for the last one is dropped. */
  const changeRunOn = (next: ProviderKind) => {
    setRunOn(next === selectedProviderKind ? null : next);
    setSelectedWorkflowId(null);
    setSelectedImageWorkflowId(null);
  };

  if (!open) return null;

  return (
    <div className="contents" onPointerDown={markPointerInside}>
      {!isDocked && <div className="fixed inset-0 z-30" onClick={dismiss} />}

      <div
        className="absolute bottom-6 left-1/2 -translate-x-1/2 w-full px-4 z-40 transition-all max-w-3xl"
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,video/*,audio/*"
          onChange={uploadRefFile}
          className="hidden"
        />
        <form
          onSubmit={handleSubmit}
          className="w-full bg-surface-1 border border-hairline rounded-2xl shadow-2xl p-3 flex flex-col gap-2 relative transition-all"
          onKeyDown={(e) => {
            // The page's single-letter keys stay out of the prompt; the command palette (Ctrl/Cmd+K) still opens from it.
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") return;
            e.stopPropagation();
          }}
        >
          {/* Top Reference Previews Row + Close Button */}
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-3 min-w-0">
            {isAudioMode ? (
              /* An SFX follows at most one take, drawn like any other reference. */
              audioKind === "sfx" && audioSource ? (
                <ReferenceStrip
                  shotRefs={[]}
                  shotGaps={[]}
                  stagedRefs={[sourceTakeReference(audioSource)]}
                  onDetachShotAsset={() => {}}
                  onRemoveStaged={() => changeAudioSource(null)}
                />
              ) : (
                <div />
              )
            ) : showFrameSlots ? (
              <FramePair start={frameStart} end={frameEnd} aspectRatio={projectAspectRatio} onPick={setFramePickerSlot} onClear={clearFrameSlot} onSwap={swapFrames} />
            ) : (stagedRefs.length > 0 || shotRefs.length > 0 || shotGaps.length > 0) ? (
              <ReferenceStrip
                shotRefs={shotRefs}
                shotGaps={shotGaps}
                stagedRefs={stagedRefs}
                onDetachShotAsset={detachShotAsset}
                onRemoveStaged={removeAttachedRef}
              />
            ) : (
              <div />
            )}
            {isVideoMode && (
              <div className="pb-1">
                <AudioSlot projectId={projectId} shotId={selectedShot?.id ?? null} value={guideAudio} onChange={setGuideAudio} />
              </div>
            )}
            </div>

            {/* Top-right dismiss button; every bar minimizes to its Generate pill. */}
            <button
              type="button"
              onClick={dismiss}
              className="p-1 rounded-full text-ink-faint hover:text-ink transition-colors ml-auto"
              title={t("common.close")}
            >
              <Icon.close size={14} strokeWidth={ICON_STROKE} />
            </button>
          </div>

          {isAudioMode && audioKind === "speech" && (
            <SpeechControls
              disabled={!isProviderAvailable}
              characters={speakerCharacters}
              voices={projectVoices}
              narratorVoice={narratorVoice}
              speakerId={speaker?.id ?? null}
              onSpeakerChange={setSpeakerId}
              onAssignVoice={assignSpeakerVoice}
            />
          )}

          {isAudioMode && audioKind === "voice" && (
            <VoiceDesignControls
              disabled={!isProviderAvailable}
              name={voiceName}
              onNameChange={setVoiceName}
              language={voiceLanguage}
              sex={voiceSex}
              age={voiceAge}
              onTraitsChange={setVoiceTraits}
              passage={voicePassage}
            />
          )}

          <PromptFields
            inputRef={promptInputRef}
            value={prompt}
            placeholder={t(promptPlaceholderKey({ isAudioMode, audioKind, activeTab }))}
            onChange={handlePromptChange}
            onKeyDown={handleKeyDown}
            disabled={!isProviderAvailable}
            maxHeight={PROMPT_MAX_PX}
            showLyrics={isAudioMode && audioKind === "music" && !audioInstrumental && !musicPromptOnly}
            lyrics={audioLyrics}
            onLyricsChange={setAudioLyrics}
          />

          <BarNotices error={error} onDismissError={() => setError(null)} saving={pendingWrites > 0} />

          {/* Bottom Controls Toolbar */}
          <div className="flex items-center justify-between pt-1 text-xs">
            {/* Left: Add Ref Button, Destination Pill */}
            <div className="flex items-center gap-2">
              {(isAudioMode ? audioKind === "sfx" : showReferenceRow) && (
                <AddReferenceButton
                  forTake={isAudioMode}
                  hasTake={!!audioSource}
                  full={referenceSlotsFull}
                  onClick={isAudioMode ? () => setShowTakePicker(true) : openRefPicker}
                />
              )}
              {destination && <DestinationPill label={destination} />}
            </div>

            {/* Right: Controls & Submit */}
            <div className="flex items-center gap-2">
              <ModelChip
                showMenu={showWorkflowMenu}
                kind={isAudioMode ? "audio" : isVideoMode ? "video" : "image"}
                modelLabel={modelLabel}
                chipLabel={chipLabel}
                options={workflowOptions}
                selectedKey={selectedOption?.key}
                open={showWorkflowDropdown}
                onToggle={() => setShowWorkflowDropdown((v) => !v)}
                onSelect={pickWorkflow}
                disabled={!isProviderAvailable}
                menuRef={workflowContainerRef}
              />

              {runnable.length > 1 && (
                <RunOnSelect runnable={runnable} value={currentProviderKind} selected={selectedProviderKind} onChange={changeRunOn} />
              )}

              <SettingsPill
                containerRef={settingsContainerRef}
                label={isAudioMode ? audioPill : settingsPill}
                onToggle={() => setShowSettings((v) => !v)}
                disabled={!isProviderAvailable}
              >
                {showSettings && isAudioMode && (
                  <AudioSettingsPopover
                    kind={audioKind}
                    onKindChange={changeAudioKind}
                    instrumental={audioInstrumental}
                    promptOnly={musicPromptOnly}
                    onInstrumentalChange={setAudioInstrumental}
                    duration={audioDuration}
                    maxDuration={audioKind === "sfx" ? audioSource?.duration_s : null}
                    longestDuration={audioKind === "sfx" ? sfxLongestDuration(currentProviderKind) : null}
                    onDurationChange={setAudioDuration}
                    seed={audioSeed}
                    onSeedChange={setAudioSeed}
                    priceText={audioCost}
                  />
                )}
                {showSettings && !isAudioMode && (
                  <GenerateSettingsPopover
                    isVideoMode={isVideoMode}
                    isFal={isFal}
                    providerKind={currentProviderKind}
                    videoQualities={videoQualities}
                    falImageResolution={falImageResolution}
                    onFalImageResolutionChange={setFalImageResolution}
                    falImageQuality={falImageQuality}
                    onFalImageQualityChange={setFalImageQuality}
                    aspectValue={isVideoMode ? projectAspectRatio : imageAspect}
                    onAspectChange={(value) => {
                      if (isVideoMode) patchProject({ aspect_ratio: value as AspectRatio });
                      else setImageAspect(value as AspectRatio);
                    }}
                    qualityValue={isVideoMode ? projectVideoQuality : imageQuality}
                    onQualityChange={(value) => {
                      if (isVideoMode) patchProject({ video_quality: value as VideoQuality });
                      else setImageQuality(value as ImageQuality);
                    }}
                    priceText={generatePrice}
                    duration={duration}
                    frameCount={clip.frames}
                    onDurationChange={(s) => {
                      setDuration(s);
                      persistDuration(s);
                    }}
                    batchCount={batchCount}
                    onBatchCountChange={setBatchCount}
                    workflowDurationS={activeWorkflow?.duration_s ?? null}
                  />
                )}
              </SettingsPill>

              {/* Inline Provider Reason if Not Setup, Unavailable, or Not Tested */}
              <ProviderNotice
                status={providerStatus}
                detail={providerDetail}
                onOpenSettings={onOpenSettingsConnections}
              />

              {/* What Send costs; the FAL pill above already ends with it. */}
              {!isFal && !isAudioMode && <SendPrice text={sendPrice} />}

              <SendButton
                disabled={generating || pendingWrites > 0 || !prompt.trim() || !isProviderAvailable || !!speechVoiceBlock}
                generating={generating}
                title={providerBlockReason(providerStatus, providerDetail) ?? speechVoiceBlock ?? t("common.generate")}
              />
            </div>
          </div>
        </form>
      </div>

      {showTakePicker && (
        <TakePicker projectId={projectId} onClose={() => setShowTakePicker(false)} onPick={changeAudioSource} />
      )}

      <CreateBarPickers
        projectId={projectId}
        framePickerSlot={framePickerSlot}
        onCloseFramePicker={() => setFramePickerSlot(null)}
        onPickFrame={(slot, picked) => {
          (slot === "start" ? setFrameStart : setFrameEnd)(picked);
          setFramePickerSlot(null);
        }}
        showRefPicker={showRefPicker}
        onCloseRefPicker={() => setShowRefPicker(false)}
        isVideoMode={isVideoMode}
        referenceCount={referenceCount}
        initialSelectedIds={pickerIds}
        onAddReference={addPickedReference}
      />
    </div>
  );
}
