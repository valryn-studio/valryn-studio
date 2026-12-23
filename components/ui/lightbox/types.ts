import type React from "react";
import type { AssociatedTarget } from "@/components/sequence/take-chains";
import type { ContextClip } from "../ContextPlayer";

export interface MediaLightboxAction {
  label: string;
  icon?: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  onClick?: () => void;
  href?: string;
  download?: boolean | string;
  tone?: "default" | "primary" | "danger";
  disabled?: boolean;
  title?: string;
}

export interface MediaLightboxInfo {
  filename?: string | null;
  created_at?: string | null;
  width?: number | null;
  height?: number | null;
  duration_s?: number | null;
  source?: string | null;
  fileSize?: string | null;
  prompt?: string | null;
  label?: string | null;
  provider?: string | null;
  model?: string | null;
  seed?: number | null;
  resolution?: string | null;
  cost?: { usd: number; basis: string } | number | string | null;
  request_id?: string | null;
  origin?: string | null;
  job_origin?: string | null;
  [key: string]: any;
}

/** One item of the list the lightbox was opened from, drawn as a strip under the stage. */
export interface MediaLightboxStripItem {
  id: string;
  thumb: string | null;
  label: string;
  current?: boolean;
  reviewScore?: number | null;
}

/** One step in an asset's edit/processing lineage chain (1 -> 2 -> 3 ...). */
export interface MediaLightboxHistoryItem {
  id: string;
  step: number;
  /** Id of the history entry this version was made from (null for the base). */
  parentId?: string | null;
  kindLabel: string;
  title: string;
  thumb: string | null;
  prompt?: string | null;
  created_at?: string | null;
  isCurrent?: boolean;
  isFavorite?: boolean;
}

export interface MediaLightboxProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string | null;
  imgSrc?: string | null;
  videoSrc?: string | null;
  audioSrc?: string | null;

  /**
   * The media row this is. With both, the panel reads the generation record
   * (prompt, frames, references) instead of whatever the caller put in `info`.
   */
  projectId?: string | null;
  mediaId?: string | null;

  /** Details the record does not carry (file size, filename), and the fallback without a record. */
  info?: MediaLightboxInfo | null;

  /** Step through the list this was opened from. Arrow keys call these too. */
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;

  // Inline pencil edit of title
  onRename?: (newName: string) => Promise<void> | void;

  // Standalone favorite toggle
  isFavorite?: boolean;
  onToggleFavorite?: (favorite: boolean) => void;

  // Primary Reuse Prompt action
  onReusePrompt?: () => void;
  reusePromptTooltip?: string;

  // Overflow / housekeeping actions for triple-dot ••• menu (e.g. Download, Delete)
  actions?: MediaLightboxAction[];

  /** The list it was opened from, as thumbnails; clicking one opens it. */
  strip?: MediaLightboxStripItem[];
  onStripPick?: (id: string) => void;

  /** A take's neighbours in the film, for In context: the shot before's end, the shot after's start. */
  context?: { take: ContextClip; before?: ContextClip | null; after?: ContextClip | null } | null;

  /** Ordered lineage chain (1 -> 2 -> 3 ...) when this item belongs to a multi-step stack. */
  history?: MediaLightboxHistoryItem[];
  onSelectHistory?: (id: string) => void;
  /** Delete the entire lineage stack in one leaf-first batch. */
  onDeleteStack?: () => void;
  /** Jump to an associated scene, shot, or asset from the Used by list. */
  onNavigateAssociated?: (target: AssociatedTarget) => void;
}
