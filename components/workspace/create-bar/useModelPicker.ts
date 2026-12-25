import { useEffect, useRef, useState } from "react";
import type { GeneratorKind } from "@/src/prompt/shot-mode";
import type { ImageEngine, MusicEngine, SpeechEngine, VideoEngine } from "@/src/providers/fixtures";
import { useDismiss } from "../../ui/useDismiss";
import type { AudioCreateKind } from "./AudioSettingsPopover";
import { modelChipLabel, providerRouting, type ProviderEntry, type ProviderKind } from "./gating";
import { useWorkflowPlugins } from "./hooks";
import { musicEnginesOffered, speechEnginesOffered, turboApplies, workflowChoice, type VideoWorkflowOption } from "./video-workflows";

/** Where the bar's next render runs and what with: the provider, then its built-in model, Turbo build, engine or workflow plugin. */
export function useModelPicker({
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
}: {
  isAudioMode: boolean;
  isVideoMode: boolean;
  isImageMode: boolean;
  audioKind: AudioCreateKind;
  generatorKind: GeneratorKind;
  setGeneratorKind: (kind: GeneratorKind) => void;
  generationProvider?: { provider: ProviderKind; connection_id: string } | null;
  providers: ProviderEntry[];
  projectMusicEngine: MusicEngine;
  projectImageEngine: ImageEngine;
  projectVideoEngine: VideoEngine;
}) {
  const [showWorkflowDropdown, setShowWorkflowDropdown] = useState(false);
  /** The picked plugin; null renders with the provider's built-in model, or on FAL, which has none for video, its first plugin. */
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(null);
  const [selectedImageWorkflowId, setSelectedImageWorkflowId] = useState<string | null>(null);
  /** This bar's renders on another provider than the selected one (the op's `provider`); null follows the selection. */
  const [runOn, setRunOn] = useState<ProviderKind | null>(null);
  const workflowContainerRef = useRef<HTMLDivElement | null>(null);
  useDismiss(showWorkflowDropdown, workflowContainerRef, () => setShowWorkflowDropdown(false), { escape: true });

  /** The Turbo builds of H3 video and Qwen stills, not on FAL; each starts on the project's own model and follows it when Settings changes it. */
  const [videoTurbo, setVideoTurbo] = useState(projectVideoEngine === "h3-turbo");
  const [imageTurbo, setImageTurbo] = useState(projectImageEngine === "qwen-turbo");
  useEffect(() => setVideoTurbo(projectVideoEngine === "h3-turbo"), [projectVideoEngine]);
  useEffect(() => setImageTurbo(projectImageEngine === "qwen-turbo"), [projectImageEngine]);
  /** Music with ACE Music Flash or YuE2 on a ComfyUI provider; the project's engine unless picked. */
  const [pickedMusicEngine, setPickedMusicEngine] = useState<MusicEngine>(projectMusicEngine);
  useEffect(() => setPickedMusicEngine(projectMusicEngine), [projectMusicEngine]);
  /** Speech and voice design with Breeze TTS 2 or Drama 3 instead of Qwen3-TTS; Qwen3-TTS unless picked. */
  const [pickedSpeechEngine, setPickedSpeechEngine] = useState<SpeechEngine>("qwen");

  const { selectedProviderKind, currentProviderKind, callProvider, runnable, providerStatus, providerDetail, isProviderAvailable } =
    providerRouting({ selected: generationProvider, providers, runOn });
  const isFal = currentProviderKind === "fal";
  const speechEngines = isAudioMode ? speechEnginesOffered({ audioKind, provider: currentProviderKind }) : [];
  // A picked engine this kind or provider does not offer falls back to the provider's TTS.
  const speechEngine: SpeechEngine =
    pickedSpeechEngine !== "qwen" && speechEngines.includes(pickedSpeechEngine) ? pickedSpeechEngine : "qwen";
  // Music names its engine wherever ComfyUI renders it; a picked engine the provider does not run gives way to the one it does.
  const musicEngines = isAudioMode ? musicEnginesOffered({ audioKind, provider: currentProviderKind }) : [];
  const musicEngine: MusicEngine | undefined = musicEngines.includes(pickedMusicEngine) ? pickedMusicEngine : musicEngines[0];
  const turbo = isVideoMode ? videoTurbo : imageTurbo;
  // The built-in model's name; Breeze, Drama 3 and Turbo are entries in the model menu beside it.
  const modelLabel = modelChipLabel({ isAudioMode, isVideoMode, provider: currentProviderKind, audioKind });

  // Video can render with a workflow plugin instead, and stills with a still plugin.
  const videoWorkflows = useWorkflowPlugins(isVideoMode, currentProviderKind);
  const imageWorkflows = useWorkflowPlugins(isImageMode, currentProviderKind, "image");
  const {
    activeWorkflow,
    activeImageWorkflow,
    options: workflowOptions,
    selected: selectedOption,
    chipLabel,
    showMenu: showWorkflowMenu,
  } = workflowChoice({
    isVideoMode,
    isImageMode,
    provider: currentProviderKind,
    modelLabel,
    videoWorkflows,
    imageWorkflows,
    selectedWorkflowId,
    selectedImageWorkflowId,
    generatorKind,
    speechEngines,
    speechEngine,
    musicEngines,
    musicEngine,
    turbo,
  });
  // Turbo is picked in the model menu, which offers it only where it applies.
  const showTurbo = turboApplies({
    kind: isAudioMode ? "audio" : isVideoMode ? "video" : "image",
    provider: currentProviderKind,
    workflowId: (isVideoMode ? activeWorkflow : activeImageWorkflow)?.id ?? null,
  });
  // Sent whenever Turbo applies, true or false, so the render is the model the chip names, never the project's default unseen.
  const effectiveTurbo = showTurbo ? turbo : undefined;

  /** In video the menu picks the workflow, and with it Frames or References; for stills, the model or plugin. */
  const pickWorkflow = (option: VideoWorkflowOption) => {
    if (isAudioMode) {
      if (option.musicEngine) setPickedMusicEngine(option.musicEngine);
      else setPickedSpeechEngine(option.speechEngine ?? "qwen");
      setShowWorkflowDropdown(false);
      return;
    }
    (isVideoMode ? setVideoTurbo : setImageTurbo)(!!option.turbo);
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

  return {
    currentProviderKind,
    callProvider,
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
    /** What the model chip draws, and does when picked from. */
    menu: {
      showMenu: showWorkflowMenu,
      kind: isAudioMode ? ("audio" as const) : isVideoMode ? ("video" as const) : ("image" as const),
      modelLabel,
      chipLabel,
      options: workflowOptions,
      selectedKey: selectedOption?.key,
      open: showWorkflowDropdown,
      onToggle: () => setShowWorkflowDropdown((shown) => !shown),
      onSelect: pickWorkflow,
      menuRef: workflowContainerRef,
    },
  };
}
