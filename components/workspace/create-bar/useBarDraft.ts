import { useEffect, useRef, useState, type RefObject } from "react";
import { DEFAULT_DURATION_S, defaultImageSettings, type AspectRatio, type AssetImageRole, type ImageQuality } from "@/src/media/dims";
import { generatorKindForMode, type GeneratorKind } from "@/src/prompt/shot-mode";
import { draftKey, readDraft, saveDraft } from "../prompt-drafts";
import type { AudioCreateKind } from "./AudioSettingsPopover";
import type { GuideAudio } from "./AudioSlot";
import type { AudioTrigger } from "./audio";
import { generatorModeForAsset, tabDefaults } from "./gating";
import { useWriteQueue } from "./hooks";
import { anchorFromPath, draftAssetPrompt, draftShotPrompt, type AttachedReference, type GeneratorMode } from "./model";
import { useShotReferences } from "./useShotReferences";

/** What another view hands the bar to make: a reused prompt, a target, a shot's sound. */
export type GeneratorTrigger = AudioTrigger & {
  mode: GeneratorMode;
  prompt?: string;
  targetAssetId?: string;
  targetShotId?: string;
  attachedRefs?: AttachedReference[];
  locked?: boolean;
};

/**
 * What the bar is about to make: the prompt, the mode, the frames and
 * references, and the size and length, kept in step with the shot or asset
 * that is open. The effects run in the order they are written, and later ones
 * win: a tab's defaults, then what was handed in, then the open shot or asset.
 */
export function useBarDraft({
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
}: {
  projectId: string;
  projectAspectRatio: AspectRatio;
  projectImageQuality: ImageQuality;
  projectStylePreset: string;
  onProjectChange?: () => void;
  activeTab: string;
  selectedShot: any | null;
  selectedAsset: any | null;
  isAudioMode: boolean;
  audioKind: AudioCreateKind;
  externalTrigger?: GeneratorTrigger | null;
  guideAudioRequest: (GuideAudio & { shotId: string; nonce: number }) | null;
  onOpenChange: (open: boolean) => void;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const promptKey = draftKey(
    projectId,
    // One draft per audio kind: choosing where a track lands never swaps out what was typed.
    isAudioMode
      ? `audio:${audioKind}`
      : selectedShot?.id || selectedAsset?.id || externalTrigger?.targetShotId || externalTrigger?.targetAssetId || activeTab,
  );
  const activePromptKey = useRef(promptKey);
  activePromptKey.current = promptKey;

  const [mode, setMode] = useState<GeneratorMode>("shot");
  const [prompt, setPrompt] = useState("");
  /*
    Whether the user has touched the box since it was last drafted. The draft
    is derived (project style, the shot's description and framing, and its
    reference labels), so it is rewritten whenever any of those change; an edit
    in progress is never redrafted over.
  */
  const [promptDirty, setPromptDirty] = useState(false);
  /*
    The shot's one-line description, a field of its own: the prompt is 400
    words of staging and dialogue, and this is the line the scene shows.
  */
  const [shotDescription, setShotDescription] = useState("");
  const [externalTargetAssetId, setExternalTargetAssetId] = useState<string | null>(null);
  const appliedExternalTriggerRef = useRef<any>(null);
  const [imageAspect, setImageAspect] = useState<AspectRatio>("16:9");
  const [imageQuality, setImageQuality] = useState<ImageQuality>(projectImageQuality);
  const [duration, setDuration] = useState<number>(DEFAULT_DURATION_S);
  /*
    Which video generator the bar is pointed at: Frames or References. They are
    not two fillable panels: the reference checkpoint has no storyboard inputs
    and the frame-anchored node has no reference slots, so picking one puts the
    other's inputs away. `resolveShotMode` turns this plus the anchors into the
    schema's five modes, and the server derives the same answer from them.
  */
  const [generatorKind, setGeneratorKind] = useState<GeneratorKind>("frames");
  const [frameStart, setFrameStart] = useState<AttachedReference | null>(null);
  const [frameEnd, setFrameEnd] = useState<AttachedReference | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { pendingWrites, pendingWritesRef, runWrite } = useWriteQueue();
  const transientShotIdRef = useRef<string | null>(null);

  // Sync draft when promptKey changes
  useEffect(() => {
    const saved = readDraft(promptKey);
    if (saved !== undefined) {
      setPrompt(saved);
      setPromptDirty(false);
    } else if (isAudioMode && externalTrigger?.prompt === undefined) {
      setPrompt("");
      setPromptDirty(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the draft slot alone; the prompt and mode it reads are not reasons to reload it.
  }, [promptKey]);

  const references = useShotReferences({
    projectId,
    selectedShot,
    mode,
    isAudioMode,
    promptKey,
    activePromptKey,
    externalPrompt: externalTrigger?.prompt,
    runWrite,
    onProjectChange,
    setPrompt,
    setError,
  });
  const { setAttachedRefs, setShotRefs, setShotGaps, loadShotRefs } = references;
  const [guideAudio, setGuideAudio] = useState<GuideAudio | null>(null);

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
  }, [externalTrigger, onOpenChange, promptKey, projectId, setAttachedRefs, promptInputRef]);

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
  }, [
    selectedShot?.id,
    selectedShot?.mode,
    selectedShot?.intent?.frame_anchors?.start,
    selectedShot?.intent?.frame_anchors?.end,
    pendingWrites,
  ]);

  /*
    The shot's draft, redrawn from what it is made of.

    Project style, the shot's own description, its framing and movement, and the
    labels the composer allocated for its references. Nothing is stored: the
    text belongs to the generation that used it, and the box is a draft of the
    next one. `promptDirty` stops this from redrawing over an edit in progress:
    attaching a reference bumps the shot's `updated_at`.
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

  /** The user's own typing: kept as this destination's draft, and never redrafted over. */
  const editPrompt = (value: string) => {
    setPrompt(value);
    saveDraft(promptKey, value);
    setPromptDirty(true);
  };

  return {
    promptKey,
    mode,
    prompt,
    setPrompt,
    editPrompt,
    promptDirty,
    setPromptDirty,
    shotDescription,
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
    references,
    error,
    setError,
    pendingWrites,
    pendingWritesRef,
    runWrite,
    transientShotIdRef,
  };
}

export type BarDraft = ReturnType<typeof useBarDraft>;
