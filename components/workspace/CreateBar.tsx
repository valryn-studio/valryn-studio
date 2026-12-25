"use client";

import React, { useState, useEffect, useRef } from "react";
import { resolveDuration, type AspectRatio, type ImageQuality, type VideoQuality } from "@/src/media/dims";
import { AudioSettingsPopover, type AudioCreateKind } from "./create-bar/AudioSettingsPopover";
import { Icon, ICON_STROKE } from "../ui/icons";
import { checkedFetch } from "../ui/request";
import { useDismiss } from "../ui/useDismiss";
import type { VoiceAge, VoiceSex } from "@/src/prompt/voice-traits";
import { activeAssetFor, destinationLabel } from "./create-bar/model";
import { barLayout, promptPlaceholderKey, type ProviderEntry, type ProviderKind } from "./create-bar/gating";
import { sfxLongestDuration, sourceTakeReference, unvoicedReason, type SourceTake, type VoiceLanguage } from "./create-bar/audio";
import type { ImageEngine, MusicEngine, VideoEngine } from "@/src/providers/fixtures";
import { useCreateBarPrices, useOutsidePress, usePromptBoxHeight, useSpeakerVoices } from "./create-bar/hooks";
import { useAudioComposer } from "./create-bar/useAudioComposer";
import { useBarDraft, type GeneratorTrigger } from "./create-bar/useBarDraft";
import { falImageTierOptions } from "./create-bar/video-workflows";
import { useBarSubmit } from "./create-bar/useBarSubmit";
import { useModelPicker } from "./create-bar/useModelPicker";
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
  /** The project's default models (valryn.json), which the model menu starts on. */
  projectMusicEngine?: MusicEngine;
  projectImageEngine?: ImageEngine;
  projectVideoEngine?: VideoEngine;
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
  externalTrigger?: GeneratorTrigger | null;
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
  projectMusicEngine = "ace",
  projectImageEngine = "qwen",
  projectVideoEngine = "h3",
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
  const audio = useAudioComposer(externalTrigger, selectedAsset);
  const {
    audioKind,
    audioDuration,
    setAudioDuration,
    audioSeed,
    setAudioSeed,
    audioLyrics,
    setAudioLyrics,
    audioInstrumental,
    setAudioInstrumental,
    audioSource,
    showTakePicker,
    setShowTakePicker,
    speakerId,
    setSpeakerId,
    voiceName,
    setVoiceName,
    voiceLanguage,
    voiceSex,
    voiceAge,
    changeKind,
    changeSource,
    changeVoiceTraits,
  } = audio;
  /*
    A track lands in the shot it is generated from (an open shot, or a take's
    "Generate sound"); anything else is a free generation into Unassigned.
    There is no destination picker, as there is none for images and videos.
  */
  const audioShotId: string | null = isAudioMode ? (externalTrigger?.targetShotId ?? selectedShot?.id ?? null) : null;
  // The project's shot list carries the scene and shot numbers the label needs.
  const audioShot = audioShotId
    ? (audioShots.find((shot) => shot.id === audioShotId) ?? (selectedShot?.id === audioShotId ? selectedShot : null))
    : null;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const draft = useBarDraft({
    projectId,
    projectAspectRatio,
    projectImageQuality,
    projectStylePreset,
    onProjectChange,
    activeTab,
    selectedShot,
    selectedAsset,
    isAudioMode,
    audioKind,
    externalTrigger,
    guideAudioRequest,
    onOpenChange,
    promptInputRef,
  });
  const {
    mode,
    prompt,
    editPrompt,
    externalTargetAssetId,
    imageAspect,
    setImageAspect,
    imageQuality,
    setImageQuality,
    duration,
    setDuration,
    generatorKind,
    setGeneratorKind,
    frameStart,
    setFrameStart,
    frameEnd,
    setFrameEnd,
    guideAudio,
    setGuideAudio,
    error,
    setError,
    pendingWrites,
    runWrite,
    references: {
      attachedRefs,
      shotRefs,
      shotGaps,
      stagedRefs,
      referenceCount,
      pickerIds,
      showRefPicker,
      setShowRefPicker,
      detachShotAsset,
      addPickedReference,
      uploadRefFile,
      removeAttachedRef,
      openRefPicker,
    },
  } = draft;

  const [falImageResolution, setFalImageResolution] = useState<"1080p" | "2K">("1080p");
  const [falImageQuality, setFalImageQuality] = useState<"low" | "medium" | "high">("low");
  const [showSettings, setShowSettings] = useState(false);
  const settingsContainerRef = useRef<HTMLDivElement | null>(null);

  useDismiss(showSettings, settingsContainerRef, () => setShowSettings(false), { escape: true });
  useEffect(() => {
    if (!externalTrigger) setShowSettings(false);
  }, [activeTab, externalTrigger, projectAspectRatio]);
  const [framePickerSlot, setFramePickerSlot] = useState<"start" | "end" | null>(null);
  const [batchCount, setBatchCount] = useState<1 | 2 | 3 | 4>(1);
  /** Close the bar; what was typed stays in its draft. */
  const dismiss = () => {
    setError(null);
    onOpenChange(false);
  };

  // What the bar is making, where it runs, and so what it shows.
  const { isVideoMode, isImageMode, isAssetMode, isDocked, showFrameSlots, showReferenceRow, referenceSlotsFull } = barLayout({
    activeTab,
    mode,
    isAudioMode,
    generatorKind,
    docked,
    referenceCount,
  });
  const models = useModelPicker({
    isAudioMode,
    isVideoMode,
    isImageMode,
    audioKind,
    generatorKind,
    setGeneratorKind,
    generationProvider,
    providers,
    projectMusicEngine,
    projectImageEngine,
    projectVideoEngine,
  });
  const {
    currentProviderKind,
    isFal,
    runnable,
    providerStatus,
    providerDetail,
    isProviderAvailable,
    changeRunOn,
    speechEngine,
    musicEngine,
    effectiveTurbo,
    activeWorkflow,
    activeImageWorkflow,
    menu: modelMenu,
  } = models;

  const { speakerCharacters, projectVoices, narratorVoice, assignSpeakerVoice } = useSpeakerVoices(projectId, allAssets, isAudioMode);
  const speaker = speakerCharacters.find((character) => character.id === speakerId) ?? null;
  /** Why this line cannot be voiced yet, or null. */
  const speechVoiceBlock = unvoicedReason({ isAudioMode, audioKind, speaker, narratorVoice });
  const voicePassage = (voiceLibrary.passages as Record<string, string>)[voiceLanguage];

  const activeAsset = activeAssetFor({ mode, externalTargetAssetId, allAssets, selectedAsset });
  const destination = destinationLabel({ isAudioMode, audioKind, audioShot, speaker, mode, activeAsset, selectedShot });
  const clip = resolveDuration(duration);

  const { videoQualities, musicPromptOnly, audioPill, settingsPill, sendPrice } = useCreateBarPrices({
    provider: currentProviderKind,
    isAudioMode,
    isVideoMode,
    speechEngine,
    musicEngine,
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
    turbo: effectiveTurbo === true,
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
      await runWrite(() =>
        checkedFetch(`/api/projects/${projectId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        }).then(() => undefined),
      );
      onProjectChange?.();
    } catch (err: any) {
      setError(err.message || t("createBar.saveFailed"));
    }
  };

  const persistDuration = async (seconds: number) => {
    try {
      if (!selectedShot?.id) return;
      await runWrite(() =>
        checkedFetch(`/api/projects/${projectId}/shots/${selectedShot.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ duration_s: seconds }),
        }).then(() => undefined),
      );
      onProjectChange?.();
    } catch (err: any) {
      setError(err.message || t("createBar.saveDurationFailed"));
    }
  };

  const { generating, handleSubmit } = useBarSubmit({
    projectId,
    draft,
    audio,
    models,
    isAudioMode,
    isAssetMode,
    selectedShot,
    activeAsset,
    speaker,
    speechVoiceBlock,
    audioShotId,
    musicPromptOnly,
    batchCount,
    projectAspectRatio,
    projectVideoQuality,
    falImageQuality,
    falImageResolution,
    onOpenChange,
    onCreated,
  });

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (prompt.trim() && !generating) {
        handleSubmit(e as any);
      }
    }
  };

  const handlePromptChange = (value: string) => {
    editPrompt(value);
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

  if (!open) return null;

  return (
    <div className="contents" onPointerDown={markPointerInside}>
      {!isDocked && <div className="fixed inset-0 z-30" onClick={dismiss} />}

      <div className="absolute bottom-6 left-1/2 -translate-x-1/2 w-full px-4 z-40 transition-all max-w-3xl">
        <input ref={fileInputRef} type="file" accept="image/*,video/*,audio/*" onChange={uploadRefFile} className="hidden" />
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
                <FramePair
                  start={frameStart}
                  end={frameEnd}
                  aspectRatio={projectAspectRatio}
                  onPick={setFramePickerSlot}
                  onClear={clearFrameSlot}
                  onSwap={swapFrames}
                />
              ) : stagedRefs.length > 0 || shotRefs.length > 0 || shotGaps.length > 0 ? (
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
              <ModelChip {...modelMenu} disabled={!isProviderAvailable} />

              {runnable.length > 1 && <RunOnSelect runnable={runnable} value={currentProviderKind} onChange={changeRunOn} />}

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
                  />
                )}
                {showSettings && !isAudioMode && (
                  <GenerateSettingsPopover
                    isVideoMode={isVideoMode}
                    isFal={isFal}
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
                    duration={duration}
                    frameCount={clip.frames}
                    onDurationChange={(s) => {
                      setDuration(s);
                      persistDuration(s);
                    }}
                    batchCount={batchCount}
                    onBatchCountChange={setBatchCount}
                    workflowDurationS={activeWorkflow?.duration_s ?? null}
                    falImageTiers={isFal && activeImageWorkflow ? falImageTierOptions(activeImageWorkflow) : null}
                  />
                )}
              </SettingsPill>

              {/* Inline Provider Reason if Not Setup, Unavailable, or Not Tested */}
              <ProviderNotice status={providerStatus} detail={providerDetail} onOpenSettings={onOpenSettingsConnections} />

              <SendPrice text={sendPrice} />

              <SendButton
                disabled={generating || pendingWrites > 0 || !prompt.trim() || !isProviderAvailable || !!speechVoiceBlock}
                generating={generating}
                title={providerBlockReason(providerStatus, providerDetail) ?? speechVoiceBlock ?? t("common.generate")}
              />
            </div>
          </div>
        </form>
      </div>

      {showTakePicker && <TakePicker projectId={projectId} onClose={() => setShowTakePicker(false)} onPick={changeAudioSource} />}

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
