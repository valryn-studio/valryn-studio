import { useState, type FormEvent } from "react";
import type { AspectRatio, VideoQuality } from "@/src/media/dims";
import { useT } from "@/src/i18n";
import { queueGeneration } from "../../ui/ops";
import { fetchActiveJobs } from "../../ui/queue-state";
import { clearDraft } from "../prompt-drafts";
import {
  attachStagedReferences,
  audioGenerationRequest,
  prepareShot,
  queueImage,
  queueShotVideo,
  saveAuthoredReferencePrompt,
} from "./submit";
import type { useAudioComposer } from "./useAudioComposer";
import type { BarDraft } from "./useBarDraft";
import type { useModelPicker } from "./useModelPicker";

/** The bar's Send: queues what it is set to, then clears what was a one-off request. */
export function useBarSubmit({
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
}: {
  projectId: string;
  draft: BarDraft;
  audio: ReturnType<typeof useAudioComposer>;
  models: ReturnType<typeof useModelPicker>;
  isAudioMode: boolean;
  isAssetMode: boolean;
  selectedShot: any | null;
  activeAsset: { id: string } | null | undefined;
  speaker: { id: string } | null;
  /** Why this line cannot be voiced yet, or null. */
  speechVoiceBlock: string | null;
  audioShotId: string | null;
  musicPromptOnly: boolean;
  batchCount: number;
  projectAspectRatio: AspectRatio;
  projectVideoQuality: VideoQuality;
  falImageQuality: "low" | "medium" | "high";
  falImageResolution: "1080p" | "2K";
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const t = useT();
  const [generating, setGenerating] = useState(false);
  const {
    promptKey,
    mode,
    prompt,
    setPrompt,
    promptDirty,
    setPromptDirty,
    shotDescription,
    imageAspect,
    imageQuality,
    duration,
    generatorKind,
    frameStart,
    frameEnd,
    guideAudio,
    setError,
    pendingWritesRef,
    transientShotIdRef,
    references: { attachedRefs, setAttachedRefs, availableProjectImages, loadShotRefs },
  } = draft;
  const {
    audioKind,
    audioDuration,
    audioSeed,
    audioLyrics,
    audioInstrumental,
    audioSource,
    voiceName,
    setVoiceName,
    voiceLanguage,
    voiceSex,
    setVoiceSex,
    voiceAge,
    setVoiceAge,
  } = audio;
  const { callProvider, isFal, speechEngine, musicEngine, effectiveTurbo, activeWorkflow, activeImageWorkflow } = models;

  /** The audio op the film agent calls too; the click is the consent. Says why nothing was queued, or null. */
  const queueAudio = async (): Promise<string | null> => {
    if (speechVoiceBlock) return t("createBar.voiceBlockBefore", { reason: speechVoiceBlock });
    const request = audioGenerationRequest({
      kind: audioKind,
      prompt,
      provider: callProvider,
      speechEngine,
      musicEngine,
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
      // A still plugin has no quality level; GPT Image does.
      fal: isFal ? { quality: activeImageWorkflow ? undefined : falImageQuality, resolution: falImageResolution } : undefined,
      attachedRefs,
      turbo: effectiveTurbo,
      workflow: activeImageWorkflow?.id ?? null,
      provider: callProvider,
    });
    return queued.error;
  };

  const handleSubmit = async (e: FormEvent) => {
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

  return { generating, handleSubmit };
}
