import { resolveExportDimensions, type ExportTarget, type UpscaleTarget } from "../../media/dims";
import { readImageSizeFromFile } from "../media/image-size";
import { probeVideoAsync } from "../media/probe";
import { cachedProbe } from "../media/probe-cache";
import { resolveDetail, resolveUpscaler } from "../media/upscalers";
import {
  PROTEUS_MODEL,
  RTX_VSR_MODEL,
  SEEDVR2_MODEL,
  STARLIGHT_MODEL,
  type DetailChoice,
  type Detailer,
  type Upscaler,
  type UpscalerChoice,
} from "../../providers/fixtures";
import type { ItemFit, SidecarFile } from "./format";
import { allMedia } from "./model";
import { resolveProjectPath } from "./paths";
import type { ProjectMedia, ScannedProject } from "./scan";
import { FILM_FPS } from "./film-fps";
import type { Timeline } from "./cut";

/** Whether a `source` frame is smaller than `frame` on either side, so there is something to upscale. */
export function needsUpscale(source: { width: number; height: number }, frame: { width: number; height: number }): boolean {
  return Math.max(frame.width / source.width, frame.height / source.height) > 1;
}

/** Whether a media file is already an upscale (never upscaled a second time). */
export function isUpscaledMedia(media: { sidecar?: SidecarFile | null } | null | undefined): boolean {
  const sidecar = media?.sidecar;
  if (!sidecar) return false;
  if (sidecar.prompt_mode === "upscale") return true;
  const settings = sidecar.settings as Record<string, unknown> | undefined;
  return Boolean(settings?.upscaler);
}

/**
 * Find an existing reusable upscale child of `takePath` at `target`.
 *
 * When `explicitUpscaler` is false (auto), any valid upscale child at `target`
 * (without legacy sharpen/grain) matches so existing Topaz/VSR upscales are
 * reused rather than re-upscaled, preferring one that matches the resolved
 * `upscaler` and `detail`. When explicit, only a child matching that upscaler
 * (and detail when explicit) matches.
 */
export function findReusableUpscale(
  scan: ScannedProject,
  takePath: string,
  target: UpscaleTarget,
  opts: {
    upscaler?: Upscaler;
    detail?: Detailer | false;
    explicitUpscaler?: boolean;
    explicitDetail?: boolean;
    sourceHash?: string | null;
    fit?: ItemFit | "source";
    frame?: { width: number; height: number };
  } = {},
): ProjectMedia | null {
  const wantLetterbox = opts.fit === "letterbox";
  const candidates = allMedia(scan).filter((media) => {
    if (media.kind !== "video") return false;
    const sc = media.sidecar as {
      prompt_mode?: string;
      parent?: string;
      settings?: {
        target?: string;
        upscaler?: string;
        detail?: boolean | DetailChoice | Detailer;
        source_sha256?: string;
        sharpen?: boolean;
        grain?: boolean;
        fit?: ItemFit | "source";
        width?: number;
        height?: number;
      };
    } | null;
    if (sc?.prompt_mode !== "upscale" || sc.parent !== takePath) return false;
    if (sc.settings?.target !== target) return false;
    // Legacy upscales made with baked-in sharpen/grain are not reused.
    if (sc.settings?.sharpen || sc.settings?.grain) return false;
    if (opts.sourceHash && sc.settings?.source_sha256 && sc.settings.source_sha256 !== opts.sourceHash) return false;
    const savedFit = sc.settings?.fit;
    if (opts.fit === "source") {
      // Single-clip upscale: never reuse a letterboxed or cropped film-fitted upscale.
      if (savedFit === "letterbox") return false;
      if (opts.frame) {
        if (sc.settings?.width !== opts.frame.width || sc.settings?.height !== opts.frame.height) return false;
      } else if (savedFit !== "source") {
        return false;
      }
    } else if (savedFit !== "source") {
      // Whole-film export: accept source-shape upscales (encodeTake fits them) or matching film-fitted upscales.
      const isLetterbox = savedFit === "letterbox";
      if (wantLetterbox !== isLetterbox) return false;
      if (opts.frame && sc.settings?.width && sc.settings?.height) {
        if (sc.settings.width !== opts.frame.width || sc.settings.height !== opts.frame.height) return false;
      }
    }
    if (opts.explicitUpscaler && opts.upscaler && sc.settings?.upscaler !== opts.upscaler) return false;
    if (opts.explicitDetail && resolveDetail(sc.settings?.detail) !== (opts.detail ?? false)) return false;
    return true;
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aSettings = (a.sidecar?.settings ?? {}) as { upscaler?: string; detail?: boolean | DetailChoice | Detailer };
    const bSettings = (b.sidecar?.settings ?? {}) as { upscaler?: string; detail?: boolean | DetailChoice | Detailer };
    const aExact = Number(aSettings.upscaler === opts.upscaler && resolveDetail(aSettings.detail) === (opts.detail ?? false));
    const bExact = Number(bSettings.upscaler === opts.upscaler && resolveDetail(bSettings.detail) === (opts.detail ?? false));
    return bExact - aExact || b.modifiedMs - a.modifiedMs;
  });
  return candidates[0];
}

/**
 * Exact output-space pixels cropped (when `fit === 'cover'`) or padded with
 * black bars (when `fit === 'letterbox'`) when fitting `src` to `dst`.
 */
export function computeFitGeometry(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  fit: ItemFit,
): { crop: { x: number; y: number } | null; letterbox: { x: number; y: number } | null } {
  if (fit === "letterbox") {
    let x = 0;
    let y = 0;
    if (dstW / srcW <= dstH / srcH) {
      const scaledH = Math.round(srcH * (dstW / srcW));
      y = Math.max(0, dstH - scaledH);
    } else {
      const scaledW = Math.round(srcW * (dstH / srcH));
      x = Math.max(0, dstW - scaledW);
    }
    return { crop: null, letterbox: x > 0 || y > 0 ? { x, y } : null };
  }
  let x = 0;
  let y = 0;
  if (dstW / srcW >= dstH / srcH) {
    const scaledH = Math.round(srcH * (dstW / srcW));
    y = Math.max(0, scaledH - dstH);
  } else {
    const scaledW = Math.round(srcW * (dstH / srcH));
    x = Math.max(0, scaledW - dstW);
  }
  return { crop: x > 0 || y > 0 ? { x, y } : null, letterbox: null };
}

/** Human-readable aspect ratio (e.g. "16:9", "9:16", "1.75:1"). */
export function formatAspect(width: number, height: number): string {
  const ratio = width / height;
  const known: Array<[string, number]> = [
    ["16:9", 16 / 9],
    ["9:16", 9 / 16],
    ["4:3", 4 / 3],
    ["3:4", 3 / 4],
    ["1:1", 1],
    ["21:9", 21 / 9],
  ];
  for (const [label, value] of known) {
    if (Math.abs(ratio - value) < 0.005) return label;
  }
  return `${ratio.toFixed(2)}:1`;
}

/** Rough GPU seconds per second of video at 1080p: estimates, not measured; docs/BENCHMARK.md owns measured timings. */
const UPSCALER_SEC_PER_SEC_1080P: Record<Upscaler, number> = {
  [PROTEUS_MODEL]: 3,
  [RTX_VSR_MODEL]: 2,
};

const TARGET_TIME_MULT: Record<UpscaleTarget, number> = {
  "1080p": 1,
  "1440p": 1.8,
  "2160p": 3.5,
};

const DETAIL_SEC_PER_SEC: Record<Detailer, number> = {
  [STARLIGHT_MODEL]: 24,
  [SEEDVR2_MODEL]: 16,
};

/** Estimated GPU seconds to upscale a clip of `durationS` to `target`. */
export function estimateUpscaleSeconds(durationS: number, target: UpscaleTarget, upscaler: Upscaler, detail: Detailer | false): number {
  const base = UPSCALER_SEC_PER_SEC_1080P[upscaler] * TARGET_TIME_MULT[target];
  const detailRate = detail ? DETAIL_SEC_PER_SEC[detail] : 0;
  return Math.max(1, Math.round(durationS * (base + detailRate)));
}

export type ClipAction = "pass_through" | "scale_down" | "scale_up" | "upscale" | "reuse_upscale" | "render";

export interface ExportClipPlan {
  index: number;
  item_id: string;
  kind: "shot" | "image" | "title";
  label: string;
  shot_id: string | null;
  path: string | null;
  duration_s: number;
  source_width: number | null;
  source_height: number | null;
  source_aspect: string | null;
  source_fps: number | null;
  source_pix_fmt: string | null;
  fit: ItemFit;
  action: ClipAction;
  reused_upscale: string | null;
  already_upscaled: boolean;
  crop: { x: number; y: number } | null;
  letterbox: { x: number; y: number } | null;
  fps_converted: boolean;
  estimated_upscale_s: number | null;
  warnings: string[];
}

export interface ExportPlanWarning {
  item_id: string;
  label: string;
  kind: "low_quality" | "already_upscaled" | "fps_conversion";
  message: string;
}

export interface ExportPlan {
  target: ExportTarget;
  frame: { width: number; height: number; label: string };
  fps: number;
  upscaler: Upscaler | null;
  detail: Detailer | false;
  needs_upscaling: boolean;
  items: ExportClipPlan[];
  summary: {
    total_items: number;
    pass_through: number;
    scale_down: number;
    scale_up: number;
    upscale: number;
    reuse_upscale: number;
    cropped: number;
    letterboxed: number;
    fps_converted: number;
    low_quality_warnings: number;
    estimated_upscale_s: number;
  };
  warnings: ExportPlanWarning[];
}

/**
 * Dry-run plan for exporting `timeline` at `target` (default `preview`):
 * inspects every item's source size, aspect, fps, pixel format, fit mode,
 * upscale/reuse eligibility, crop/letterbox pixels, estimated upscale time,
 * and low-quality (<720p) or fps-conversion notes. Renders nothing.
 */
export async function planExport(
  root: string,
  timeline: Pick<Timeline, "items">,
  scan: ScannedProject,
  opts: {
    target?: ExportTarget;
    upscaler?: UpscalerChoice;
    detail?: boolean | DetailChoice | Detailer;
  } = {},
): Promise<ExportPlan> {
  const target: ExportTarget = opts.target ?? "preview";
  const frame = resolveExportDimensions(scan.project!.aspect_ratio, target);
  const isFinal = target !== "preview";
  const explicitUpscaler = opts.upscaler !== undefined && opts.upscaler !== "auto";
  const explicitDetail = opts.detail !== undefined;
  const upscaler: Upscaler | null = isFinal ? resolveUpscaler(opts.upscaler ?? "auto") : null;
  const detail: Detailer | false = isFinal ? resolveDetail(opts.detail) : false;

  const mediaByPath = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  const countedUpscales = new Set<string>();
  const items: ExportClipPlan[] = [];
  const warnings: ExportPlanWarning[] = [];

  for (const item of timeline.items) {
    const itemFit: ItemFit = "fit" in item.edit && item.edit.fit === "letterbox" ? "letterbox" : "cover";
    const hasBackdrop = "backdrop" in item.edit && Boolean(item.edit.backdrop);

    if (item.kind === "title" || !item.path || hasBackdrop) {
      items.push({
        index: item.index,
        item_id: item.item_id,
        kind: item.kind,
        label: item.label,
        shot_id: item.shot_id,
        path: item.path,
        duration_s: item.duration_s,
        source_width: null,
        source_height: null,
        source_aspect: null,
        source_fps: null,
        source_pix_fmt: null,
        fit: itemFit,
        action: "render",
        reused_upscale: null,
        already_upscaled: false,
        crop: null,
        letterbox: null,
        fps_converted: false,
        estimated_upscale_s: null,
        warnings: [],
      });
      continue;
    }

    const absolute = await resolveProjectPath(root, item.path).catch(() => null);
    if (item.kind === "image") {
      const size = absolute ? await readImageSizeFromFile(absolute).catch(() => null) : null;
      const srcW = size?.width ?? null;
      const srcH = size?.height ?? null;
      const geom = srcW && srcH ? computeFitGeometry(srcW, srcH, frame.width, frame.height, itemFit) : { crop: null, letterbox: null };
      let action: ClipAction = "render";
      if (srcW && srcH) {
        if (srcW === frame.width && srcH === frame.height) action = "pass_through";
        else if (needsUpscale({ width: srcW, height: srcH }, frame)) action = "scale_up";
        else action = "scale_down";
      }
      items.push({
        index: item.index,
        item_id: item.item_id,
        kind: "image",
        label: item.label,
        shot_id: item.shot_id,
        path: item.path,
        duration_s: item.duration_s,
        source_width: srcW,
        source_height: srcH,
        source_aspect: srcW && srcH ? formatAspect(srcW, srcH) : null,
        source_fps: null,
        source_pix_fmt: null,
        fit: itemFit,
        action,
        reused_upscale: null,
        already_upscaled: false,
        crop: geom.crop,
        letterbox: geom.letterbox,
        fps_converted: false,
        estimated_upscale_s: null,
        warnings: [],
      });
      continue;
    }

    // Video take item
    const probe = absolute
      ? await cachedProbe("video", absolute, probeVideoAsync, (answer) => !!answer.duration_s).catch(() => null)
      : null;
    const srcW = probe?.width ?? null;
    const srcH = probe?.height ?? null;
    const srcFps = probe?.fps ? Math.round(probe.fps * 100) / 100 : null;
    const srcPixFmt = probe?.pix_fmt ?? null;
    const fpsConverted = srcFps !== null && Math.abs(srcFps - FILM_FPS) > 0.05;
    const media = mediaByPath.get(item.path);
    const alreadyUpscaled = isUpscaledMedia(media);
    const itemWarnings: string[] = [];

    if (srcW && srcH && Math.min(srcW, srcH) < 720) {
      const msg = `${item.label} is ${srcW}×${srcH} (below 720p): low-quality source.`;
      itemWarnings.push(msg);
      warnings.push({ item_id: item.item_id, label: item.label, kind: "low_quality", message: msg });
    }
    if (fpsConverted) {
      const msg = `${item.label} is ${srcFps} fps and will be converted to ${FILM_FPS} fps.`;
      warnings.push({ item_id: item.item_id, label: item.label, kind: "fps_conversion", message: msg });
    }

    let action: ClipAction = "pass_through";
    let reusedUpscale: string | null = null;
    let estimatedUpscaleS: number | null = null;
    let effectiveW = srcW;
    let effectiveH = srcH;

    if (srcW && srcH) {
      const belowTarget = needsUpscale({ width: srcW, height: srcH }, frame);
      if (!belowTarget) {
        action = srcW === frame.width && srcH === frame.height ? "pass_through" : "scale_down";
      } else if (!isFinal) {
        action = "scale_up";
      } else if (alreadyUpscaled) {
        action = "scale_up";
        const msg = `${item.label} (${srcW}×${srcH}) is already an upscale; scaling plainly instead of upscaling again.`;
        itemWarnings.push(msg);
        warnings.push({ item_id: item.item_id, label: item.label, kind: "already_upscaled", message: msg });
      } else {
        const reusable = findReusableUpscale(scan, item.path, target as UpscaleTarget, {
          upscaler: upscaler!,
          detail,
          explicitUpscaler,
          explicitDetail,
          fit: itemFit,
          frame,
        });
        if (reusable) {
          action = "reuse_upscale";
          reusedUpscale = reusable.path;
          const rs = reusable.sidecar?.settings as { width?: number; height?: number } | undefined;
          effectiveW = typeof rs?.width === "number" && rs.width > 0 ? rs.width : frame.width;
          effectiveH = typeof rs?.height === "number" && rs.height > 0 ? rs.height : frame.height;
        } else {
          action = "upscale";
          const wholeDuration = item.source_s ?? probe?.duration_s ?? item.duration_s;
          estimatedUpscaleS = estimateUpscaleSeconds(wholeDuration, target as UpscaleTarget, upscaler!, detail);
        }
      }
    }

    const geom =
      effectiveW && effectiveH
        ? computeFitGeometry(effectiveW, effectiveH, frame.width, frame.height, itemFit)
        : { crop: null, letterbox: null };

    items.push({
      index: item.index,
      item_id: item.item_id,
      kind: "shot",
      label: item.label,
      shot_id: item.shot_id,
      path: item.path,
      duration_s: item.duration_s,
      source_width: srcW,
      source_height: srcH,
      source_aspect: srcW && srcH ? formatAspect(srcW, srcH) : null,
      source_fps: srcFps,
      source_pix_fmt: srcPixFmt,
      fit: itemFit,
      action,
      reused_upscale: reusedUpscale,
      already_upscaled: alreadyUpscaled,
      crop: geom.crop,
      letterbox: geom.letterbox,
      fps_converted: fpsConverted,
      estimated_upscale_s: estimatedUpscaleS,
      warnings: itemWarnings,
    });
  }

  let totalUpscaleS = 0;
  for (const entry of items) {
    if (entry.action === "upscale" && entry.path && entry.estimated_upscale_s) {
      if (!countedUpscales.has(entry.path)) {
        countedUpscales.add(entry.path);
        totalUpscaleS += entry.estimated_upscale_s;
      }
    }
  }

  const summary = {
    total_items: items.length,
    pass_through: items.filter((entry) => entry.action === "pass_through").length,
    scale_down: items.filter((entry) => entry.action === "scale_down").length,
    scale_up: items.filter((entry) => entry.action === "scale_up").length,
    upscale: items.filter((entry) => entry.action === "upscale").length,
    reuse_upscale: items.filter((entry) => entry.action === "reuse_upscale").length,
    cropped: items.filter((entry) => entry.crop !== null).length,
    letterboxed: items.filter((entry) => entry.letterbox !== null).length,
    fps_converted: items.filter((entry) => entry.fps_converted).length,
    low_quality_warnings: warnings.filter((warning) => warning.kind === "low_quality").length,
    estimated_upscale_s: totalUpscaleS,
  };

  return {
    target,
    frame: { width: frame.width, height: frame.height, label: frame.label },
    fps: FILM_FPS,
    upscaler,
    detail,
    needs_upscaling: summary.upscale > 0,
    items,
    summary,
    warnings,
  };
}
