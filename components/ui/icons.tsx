"use client";

import React from "react";
import {
  ArrowRightLeft,
  Magnet,
  ArrowRight,
  Bell,
  BellOff,
  Box,
  Cloud,
  MonitorSmartphone,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Redo2,
  Undo2,
  ZoomIn,
  ZoomOut,
  Clapperboard,
  ClipboardPaste,
  Film,
  FolderOpen,
  Frame,
  Grid2x2,
  Grid3x3,
  Crop,
  GripVertical,
  Image as ImageIcon,
  Library,
  ListTodo,
  Loader2,
  Lock,
  LockOpen,
  Mountain,
  Paperclip,
  Pause,
  PersonStanding,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  WandSparkles,
  Terminal,
  Copy,
  Download,
  MoreHorizontal,
  MoreVertical,
  Pencil,
  Share2,
  Trash2,
  TriangleAlert,
  Upload,
  User,
  Video as VideoIcon,
  Music,
  Scissors,
  Layers,
  Zap,
  Check,
  SquareCheck,
  Star,
  Heart,
  History,
  Info,
  X,
  Bot,
  FileText,
  Captions,
  Columns2,
  Maximize,
  Minimize,
  Volume2,
  VolumeX,
  Repeat,
  Command,
  Activity,
  type LucideIcon,
} from "lucide-react";

/**
 * Custom reuse prompt icon matching the curved return arrow specification.
 */
export const ReusePromptIcon = React.forwardRef<
  SVGSVGElement,
  React.SVGProps<SVGSVGElement> & { size?: number | string; strokeWidth?: number | string }
>(function ReusePromptIcon({ size = 24, strokeWidth = 2, className, ...props }, ref) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...props}
    >
      <path d="M9 14 4 19l5 5" />
      <path d="M4 19h11a5.5 5.5 0 0 0 5.5-5.5v0a5.5 5.5 0 0 0-5.5-5.5H7" />
    </svg>
  );
}) as unknown as LucideIcon;
(ReusePromptIcon as any).displayName = "ReusePromptIcon";

/**
 * The app's whole icon vocabulary, in one place.
 *
 * Every icon is a 24px stroked outline from the same family, so weight and
 * corner radius stay consistent — that consistency is what emoji cannot give,
 * since each glyph comes from a different designer at a different density and
 * renders differently per platform.
 *
 * Three sizes only — 12 inline in small text, 14 default, 16 for nav and
 * primary controls. More steps than that and the set stops reading as a set.
 * Icons inherit `currentColor`, so colour is set by the parent's text class.
 */
export const Icon = {
  // Destinations
  shot: Clapperboard,
  face: User,
  body: PersonStanding,
  location: Mountain,
  object: Box,

  // Media & Navigation
  image: ImageIcon,
  video: VideoIcon,
  audio: Music,
  subtitles: Captions,
  scenes: Film,
  storyboard: Frame,
  shots: Clapperboard,
  assets: Library,
  notes: FileText,
  logs: Terminal,
  queue: ListTodo,

  // Compute kind — a backend should never be ambiguous about where it runs.
  modal: Cloud,
  cloud: Cloud,
  comfy: MonitorSmartphone,
  local: MonitorSmartphone,
  fal: Zap,
  settings: Settings,

  // Actions
  assistant: Bot,
  generate: WandSparkles,
  sparkles: Sparkles,
  attach: Paperclip,
  upload: Upload,
  crop: Crop,
  paste: ClipboardPaste,
  refresh: RefreshCw,
  reuse: ReusePromptIcon,
  reusePrompt: ReusePromptIcon,
  search: Search,
  add: Plus,
  remove: X,
  close: X,
  delete: Trash2,
  lock: Lock,
  play: Play,
  pause: Pause,
  more: MoreVertical,
  dots: MoreHorizontal,
  edit: Pencil,
  copy: Copy,
  download: Download,
  folder: FolderOpen,
  bell: Bell,
  bellOff: BellOff,
  share: Share2,
  spinner: Loader2,
  film: Film,
  cutout: Scissors,
  scissors: Scissors,
  layers: Layers,
  grip: GripVertical,
  star: Star,
  heart: Heart,
  favorite: Heart,
  history: History,
  info: Info,

  // Status
  warning: TriangleAlert,
  locked: Lock,
  unlocked: LockOpen,
  check: Check,
  select: SquareCheck,
  arrow: ArrowRight,
  arrowRight: ArrowRight,
  chevron: ChevronDown,
  chevronDown: ChevronDown,
  chevronUp: ChevronUp,
  stepBack: ChevronLeft,
  stepForward: ChevronRight,
  undo: Undo2,
  redo: Redo2,
  zoom: ZoomIn,
  zoomOut: ZoomOut,
  snap: Magnet,
  plus: Plus,
  user: User,
  grid: Layers,
  /** Large and small cards in a media library. */
  cardsLarge: Grid2x2,
  cardsSmall: Grid3x3,
  /** Swap the two frame anchors — Flow's start/end exchange. */
  swap: ArrowRightLeft,
  /** Takes side by side. */
  compare: Columns2,
  volume: Volume2,
  fullScreen: Maximize,
  exitFullScreen: Minimize,
  muted: VolumeX,
  loop: Repeat,
  /** The command palette. */
  command: Command,
  /** The film agent's activity. */
  activity: Activity,
} satisfies Record<string, LucideIcon>;

/** Default stroke for this UI — slightly lighter than Lucide's 2, to sit with the thin type. */
export const ICON_STROKE = 1.75;
