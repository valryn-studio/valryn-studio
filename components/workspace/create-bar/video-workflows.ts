import type { GeneratorKind } from "@/src/prompt/shot-mode";
import { H3_VIDEO_QUALITIES, IMAGE_QUALITIES, type ImageQuality, VIDEO_QUALITIES, type VideoQuality } from "@/src/media/dims";
import { t } from "@/src/i18n";
import type { MusicEngine, SpeechEngine } from "@/src/providers/fixtures";

/** A workflow plugin as GET /api/workflows lists it. */
export interface VideoWorkflowPlugin {
  id: string;
  name: string;
  runtime: "fal" | "comfyui";
  conditioning?: Array<"text" | "frames" | "references">;
  duration_s?: [number, number];
  resolutions?: Record<string, string>;
  per_second_usd?: Record<string, number> | null;
  /** Image references past `included` cost `usd` each. */
  extra_images?: { included: number; usd: number } | null;
  /** A still plugin's price by sent resolution, before the tokens it bills on top. */
  per_image_usd?: Record<string, number> | null;
}

/**
 * One entry in the Create bar's video workflow menu. Picking it sets which
 * generator (Frames or References) and the plugin, if any.
 */
export interface VideoWorkflowOption {
  key: string;
  name: string;
  note: string;
  /** The plugin id, or null for the provider's built-in model. */
  workflowId: string | null;
  generatorKind: GeneratorKind;
  /** The built-in model's official Turbo build. */
  turbo?: boolean;
  /** Speech (and, for Breeze, voices) with this engine instead of the provider's TTS. */
  speechEngine?: Exclude<SpeechEngine, "qwen">;
  /** Music with this engine on a ComfyUI provider. */
  musicEngine?: MusicEngine;
}

/**
 * Turbo is a ComfyUI build of a built-in model (H3's official Turbo LoRAs,
 * Qwen Image's Turbo checkpoint), so the model menu offers it on Local, Modal
 * and RunningHub for the built-in video and stills models, and never for a
 * plugin, FAL, or audio.
 */
export function turboApplies(state: { kind: "video" | "image" | "audio"; provider: string; workflowId: string | null }): boolean {
  if (state.provider === "fal" || state.kind === "audio") return false;
  return state.workflowId === null;
}

/**
 * The engines the speech and voice menu offers beside the provider's TTS.
 * Breeze TTS 2 and Drama 3 run wherever their ComfyUI nodes are: Local, Modal
 * and RunningHub; FAL has neither endpoint, so the menu offers neither there.
 * Breeze speaks and designs voices; Drama 3 only speaks, cloning any voice.
 */
export function speechEnginesOffered(state: { audioKind: string | null; provider: string }): Array<Exclude<SpeechEngine, "qwen">> {
  if (state.provider === "fal") return [];
  if (state.audioKind === "speech") return ["breeze", "drama"];
  if (state.audioKind === "voice") return ["breeze"];
  return [];
}

/**
 * The music engines the bar offers, the first the one the chip names when the
 * project's is not offered: ACE Music Flash and YuE2 on Local and Modal; none
 * on FAL, which renders Lyria 3.5, or RunningHub, which refuses music.
 */
export function musicEnginesOffered(state: { audioKind: string | null; provider: string }): MusicEngine[] {
  if (state.audioKind !== "music") return [];
  if (state.provider === "local" || state.provider === "modal") return ["ace", "yue2"];
  return [];
}

/** The music menu: each engine offered, YuE2 marked non-commercial for its CC-BY-NC weights. */
export function musicModelOptions(engines: MusicEngine[]): VideoWorkflowOption[] {
  const entries = {
    ace: { key: "ace", name: "ACE Music Flash", note: t("workflow.builtIn") },
    yue2: { key: "yue2", name: "YuE2", note: t("createBar.yue2Note") },
  };
  return engines.map((engine) => ({ ...entries[engine], workflowId: null, generatorKind: "frames" as const, musicEngine: engine }));
}

const pluginNote = (plugin: VideoWorkflowPlugin) => (plugin.runtime === "fal" ? t("workflow.falPlugin") : t("workflow.comfyPlugin"));

/**
 * The stills menu: the provider's built-in model and, off FAL, its Turbo
 * build, then each still plugin it can run.
 */
export function imageWorkflowOptions(builtInName: string, plugins: VideoWorkflowPlugin[], provider: string): VideoWorkflowOption[] {
  return [
    { key: "builtin", name: builtInName, note: t("workflow.builtIn"), workflowId: null, generatorKind: "frames" },
    ...(provider === "fal"
      ? []
      : [
          {
            key: "builtin:turbo",
            name: `${builtInName} Turbo`,
            note: t("workflow.builtIn"),
            workflowId: null,
            generatorKind: "frames" as const,
            turbo: true,
          },
        ]),
    ...plugins.map((plugin) => ({
      key: plugin.id,
      name: plugin.name,
      note: pluginNote(plugin),
      workflowId: plugin.id,
      generatorKind: "frames" as const,
    })),
  ];
}

const KIND_NAMES: Record<GeneratorKind, string> = {
  references: "Reference to Video",
  frames: "Image to Video",
};

/**
 * The video tiers the bar offers: the built-in MiniMax H3 480p, 768p and 1088p
 * (none on FAL, which has no built-in video model); a FAL plugin the tiers it names, each labelled with
 * what it sends (HappyWan: 480p, 720p, 1080p); a ComfyUI plugin every tier.
 */
export function videoQualityOptions(
  workflow: VideoWorkflowPlugin | null,
  provider?: string,
): Array<{ value: VideoQuality; label: string }> {
  if (!workflow) return provider === "fal" ? [] : H3_VIDEO_QUALITIES.map((quality) => ({ value: quality, label: quality }));
  return VIDEO_QUALITIES.flatMap((quality) => {
    if (workflow?.runtime === "fal") {
      const sent = workflow.resolutions?.[quality];
      return sent ? [{ value: quality, label: sent }] : [];
    }
    return [{ value: quality, label: quality }];
  });
}

/** The still tiers a FAL plugin renders, each labelled with what it sends (Nano Banana 3: 1K, 2K). */
export function falImageTierOptions(workflow: VideoWorkflowPlugin): Array<{ value: ImageQuality; label: string }> {
  return IMAGE_QUALITIES.flatMap((quality) => {
    const sent = workflow.resolutions?.[quality];
    return sent ? [{ value: quality, label: sent }] : [];
  });
}

/**
 * The workflows the provider can run, in menu order: off FAL, MiniMax H3
 * Reference to Video and Image to Video, each followed by its Turbo build; then
 * each plugin once per generator it has an endpoint for. Image to Video also covers text to video: it renders from the
 * prompt when no frame is set.
 */
export function videoWorkflowOptions(provider: string, plugins: VideoWorkflowPlugin[]): VideoWorkflowOption[] {
  const options: VideoWorkflowOption[] = [];
  for (const kind of provider === "fal" ? [] : (["references", "frames"] as const)) {
    options.push(
      {
        key: `h3:${kind}`,
        name: `MiniMax H3 ${KIND_NAMES[kind]}`,
        note: t("workflow.builtIn"),
        workflowId: null,
        generatorKind: kind,
      },
      {
        key: `h3:${kind}:turbo`,
        name: `MiniMax H3 Turbo ${KIND_NAMES[kind]}`,
        note: t("workflow.builtIn"),
        workflowId: null,
        generatorKind: kind,
        turbo: true,
      },
    );
  }
  for (const plugin of plugins) {
    const note = pluginNote(plugin);
    const conditioning = plugin.conditioning ?? ["text"];
    const kinds: GeneratorKind[] = [
      ...(conditioning.includes("references") ? ["references" as const] : []),
      ...(conditioning.some((c) => c === "frames" || c === "text") ? ["frames" as const] : []),
    ];
    for (const kind of kinds) {
      options.push({
        key: `${plugin.id}:${kind}`,
        name: kinds.length > 1 ? `${plugin.name} ${KIND_NAMES[kind]}` : plugin.name,
        note,
        workflowId: plugin.id,
        generatorKind: kind,
      });
    }
  }
  return options;
}

/**
 * The option the bar's current state is. A shot reopened as References brings
 * the generator with it, so this follows the state rather than a stored key;
 * when nothing matches exactly (a plugin without that generator), the plugin's
 * first entry stands for it.
 */
export function selectedVideoWorkflow(
  options: VideoWorkflowOption[],
  state: { workflowId: string | null; generatorKind: GeneratorKind; turbo?: boolean },
): VideoWorkflowOption | null {
  const turbo = !!state.turbo && state.workflowId === null;
  return (
    options.find((o) => o.workflowId === state.workflowId && o.generatorKind === state.generatorKind && !!o.turbo === turbo) ??
    options.find((o) => o.workflowId === state.workflowId && o.generatorKind === state.generatorKind) ??
    options.find((o) => o.workflowId === state.workflowId) ??
    null
  );
}

/**
 * The model chip's workflow, menu and label for what the bar is making.
 *
 * Video can render with a workflow plugin instead of the built-in model, and
 * there the chip picks the workflow, which fixes Frames or References and the
 * plugin; there is no separate generator toggle to disagree with it. Off FAL
 * the built-in video and stills models are also offered as their Turbo builds,
 * and stills can be drawn by a still plugin. FAL has no built-in video model, so
 * its first plugin stands until another is picked. Speech picks
 * between the provider's TTS, Breeze TTS 2 and Drama 3, and voices between the
 * provider's TTS and Breeze TTS 2. The chip is a
 * menu whenever there is more than one entry.
 */
export function workflowChoice(opts: {
  isVideoMode: boolean;
  isImageMode: boolean;
  provider: string;
  /** The built-in model's name: the chip's label, and the menu's first stills or speech entry. */
  modelLabel: string;
  /** The engines speech or voice design offers (`speechEnginesOffered`), and the one picked. */
  speechEngines?: Array<Exclude<SpeechEngine, "qwen">>;
  speechEngine?: SpeechEngine;
  /** The music engines offered (`musicEnginesOffered`), and the one picked. */
  musicEngines?: MusicEngine[];
  musicEngine?: MusicEngine;
  /** The built-in model's Turbo build is picked. */
  turbo?: boolean;
  videoWorkflows: VideoWorkflowPlugin[];
  imageWorkflows: VideoWorkflowPlugin[];
  selectedWorkflowId: string | null;
  selectedImageWorkflowId: string | null;
  generatorKind: GeneratorKind;
}) {
  const activeWorkflow = opts.isVideoMode
    ? (opts.videoWorkflows.find((w) => w.id === opts.selectedWorkflowId) ??
      (opts.provider === "fal" ? opts.videoWorkflows.find((w) => w.runtime === "fal") : undefined) ??
      null)
    : null;
  const activeImageWorkflow = opts.isImageMode ? (opts.imageWorkflows.find((w) => w.id === opts.selectedImageWorkflowId) ?? null) : null;
  const options = opts.isVideoMode
    ? videoWorkflowOptions(opts.provider, opts.videoWorkflows)
    : opts.isImageMode
      ? imageWorkflowOptions(opts.modelLabel, opts.imageWorkflows, opts.provider)
      : opts.speechEngines?.length
        ? speechModelOptions(opts.modelLabel, opts.speechEngines)
        : opts.musicEngines?.length
          ? musicModelOptions(opts.musicEngines)
          : [];
  const selected = opts.isVideoMode
    ? selectedVideoWorkflow(options, { workflowId: activeWorkflow?.id ?? null, generatorKind: opts.generatorKind, turbo: opts.turbo })
    : opts.isImageMode
      ? selectedVideoWorkflow(options, { workflowId: activeImageWorkflow?.id ?? null, generatorKind: "frames", turbo: opts.turbo })
      : opts.musicEngines?.length
        ? (options.find((option) => option.musicEngine === opts.musicEngine) ?? options[0] ?? null)
        : (options.find((option) => (option.speechEngine ?? "qwen") === (opts.speechEngine ?? "qwen")) ?? null);
  return {
    activeWorkflow,
    activeImageWorkflow,
    options,
    selected,
    chipLabel: selected?.name ?? activeWorkflow?.name ?? opts.modelLabel,
    showMenu: options.length > 1,
  };
}

/** The speech and voice menu: the provider's TTS, then each engine offered beside it. */
export function speechModelOptions(builtInName: string, engines: Array<Exclude<SpeechEngine, "qwen">>): VideoWorkflowOption[] {
  const entries = {
    breeze: { key: "breeze", name: t("createBar.breezeModel"), note: t("createBar.breezeNote") },
    drama: { key: "drama", name: t("createBar.dramaModel"), note: t("createBar.dramaNote") },
  };
  return [
    { key: "builtin", name: builtInName, note: t("workflow.builtIn"), workflowId: null, generatorKind: "frames" },
    ...engines.map((engine) => ({ ...entries[engine], workflowId: null, generatorKind: "frames" as const, speechEngine: engine })),
  ];
}
