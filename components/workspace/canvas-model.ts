/**
 * What the Canvas shows: the film in story order, each scene with its shots and
 * the references they use, and each reference with the scenes it appears in.
 *
 * Who is in a scene is its location and its shots' cast, the names each shot
 * file lists, with anything else a shot renders from; nothing is guessed from
 * prose or speakers: a voice heard over a shot is not someone in it. A shot
 * rendered from its storyboard alone still has its cast. A scene's location is
 * in every one of its shots.
 */

export type CanvasKind = "location" | "character" | "object";

const KIND_ORDER: Record<CanvasKind, number> = { location: 0, character: 1, object: 2 };

export interface CanvasReference {
  id: string;
  name: string;
  kind: CanvasKind;
  image: string | null;
}

export interface CanvasShot {
  id: string;
  number: number;
  title: string | null;
  seconds: number;
  lines: Array<{ speaker: string; text: string }>;
  storyboard: string | null;
  take: { file: string; poster: string | null } | null;
  /** Every storyboard of the shot in file order; `chosen` is the favorite. */
  storyboards: Array<{ id: string; file: string; chosen: boolean }>;
  /** Every take of the shot, oldest first; `chosen` is the current take. */
  takes: Array<{ id: string; file: string; poster: string | null; chosen: boolean }>;
  /** The references in this shot, by id: the scene's location and what the shot attaches. */
  cast: string[];
}

export interface CanvasScene {
  id: string;
  number: number;
  name: string;
  summary: string | null;
  seconds: number;
  shots: CanvasShot[];
  cast: CanvasReference[];
}

export interface CanvasUsage extends CanvasReference {
  scenes: number[];
  shots: number;
}

export interface Canvas {
  scenes: CanvasScene[];
  references: CanvasUsage[];
  shots: number;
  seconds: number;
}

/** A scene's first paragraph: the logline, before the agent's numbered production notes. */
export function sceneSummary(description: string | null | undefined): string | null {
  const first = (description || "").trim().split(/\n\s*\n/)[0]?.trim();
  return first || null;
}

function isKind(kind: unknown): kind is CanvasKind {
  return kind === "location" || kind === "character" || kind === "object";
}

function referenceImage(asset: any): string | null {
  return asset?.primary_thumb_path || asset?.image_path || null;
}

export function buildCanvas(scenes: any[], shots: any[], assets: any[]): Canvas {
  const assetById = new Map<string, any>(assets.map((asset) => [asset.id, asset]));
  const usage = new Map<string, CanvasUsage>();

  const ordered = [...scenes].sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
  const canvasScenes = ordered.map((scene, index): CanvasScene => {
    const number = index + 1;
    const sceneShots = shots
      .filter((shot) => shot.scene_id === scene.id)
      .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
    const cast = new Map<string, CanvasReference>();

    const canvasShots = sceneShots.map((shot, shotIndex): CanvasShot => {
      const counted = new Set<string>();
      const sceneLocation = scene.location_asset_id
        ? [{ asset_id: scene.location_asset_id, asset_kind: "location", asset_name: "", image_path: null }]
        : [];
      const named = (shot.cast_ids || []).map((id: string) => ({ asset_id: id, asset_kind: "", asset_name: "", image_path: null }));
      for (const attached of [...sceneLocation, ...named, ...(shot.attached_assets || [])]) {
        const asset = assetById.get(attached.asset_id);
        const kind = asset?.kind ?? attached.asset_kind;
        if (!isKind(kind) || counted.has(attached.asset_id)) continue;
        counted.add(attached.asset_id);
        const reference: CanvasReference = {
          id: attached.asset_id,
          name: asset?.name ?? attached.asset_name,
          kind,
          image: referenceImage(asset) ?? attached.image_path ?? null,
        };
        if (!cast.has(reference.id)) cast.set(reference.id, reference);
        const used = usage.get(reference.id) ?? { ...reference, scenes: [], shots: 0 };
        if (!used.scenes.includes(number)) used.scenes.push(number);
        used.shots += 1;
        usage.set(reference.id, used);
      }
      return {
        id: shot.id,
        number: shot.shot_number ?? shotIndex + 1,
        title: shot.description?.trim() || null,
        seconds: shot.duration_s || 0,
        lines: (shot.intent?.dialogue || [])
          .filter((line: any) => String(line?.text || "").trim())
          .map((line: any) => ({ speaker: String(line.speaker || "").trim(), text: String(line.text).trim() })),
        storyboard: shot.opening_storyboard?.file_path ?? null,
        take: shot.current_take?.file_path
          ? { file: shot.current_take.file_path, poster: shot.current_take.thumb_path ?? null }
          : null,
        storyboards: (shot.storyboards || []).map((image: any) => ({ id: image.id, file: image.file_path, chosen: !!image.is_favorite })),
        takes: (shot.takes || []).map((take: any) => ({
          id: take.id, file: take.file_path, poster: take.thumb_path ?? null, chosen: take.id === shot.current_take?.id,
        })),
        cast: [...counted],
      };
    });

    return {
      id: scene.id,
      number,
      name: scene.name,
      summary: sceneSummary(scene.description),
      seconds: canvasShots.reduce((sum, shot) => sum + shot.seconds, 0),
      shots: canvasShots,
      cast: [...cast.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]),
    };
  });

  // Every reference the project has, used or not: one no scene uses is worth seeing too.
  for (const asset of assets) {
    if (!isKind(asset.kind) || usage.has(asset.id)) continue;
    usage.set(asset.id, { id: asset.id, name: asset.name, kind: asset.kind, image: referenceImage(asset), scenes: [], shots: 0 });
  }

  return {
    scenes: canvasScenes,
    references: [...usage.values()].sort((a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.scenes.length - a.scenes.length || a.name.localeCompare(b.name)),
    shots: canvasScenes.reduce((sum, scene) => sum + scene.shots.length, 0),
    seconds: canvasScenes.reduce((sum, scene) => sum + scene.seconds, 0),
  };
}

/** How a grid of framed cards lays out, in pixels; `ratio` is a frame's height over its width. */
export interface FitLayout {
  gapX: number;
  gapY: number;
  ratio: number;
  caption: number;
  header: number;
  groupGap: number;
}

/**
 * The fewest columns, from `min` to `max`, at which `groups` of cards (their
 * counts) fit `width` by `height`, so a pane shows everything without a scroll
 * bar; `max` when even that is too tall.
 */
export function fitColumns(groups: number[], width: number, height: number, layout: FitLayout, min: number, max: number): number {
  const filled = groups.filter((count) => count > 0);
  for (let columns = Math.max(1, min); columns <= max; columns++) {
    const card = (width - (columns - 1) * layout.gapX) / columns;
    const total = filled.reduce((sum, count) => {
      const rows = Math.ceil(count / columns);
      return sum + layout.header + rows * (card * layout.ratio + layout.caption) + (rows - 1) * layout.gapY;
    }, 0) + Math.max(0, filled.length - 1) * layout.groupGap;
    if (card > 0 && total <= height) return columns;
  }
  return max;
}

interface Span {
  top: number;
  bottom: number;
}

/**
 * Where a scrolling pane should move to show `items`, or null when they are all
 * in view already. The whole group, moving as little as it takes, when it fits;
 * else the items out of view, starting with the first of them.
 */
export function revealScrollTop(view: Span, items: Span[], scrollTop: number, margin = 12): number | null {
  const hidden = items.filter((item) => item.top < view.top || item.bottom > view.bottom);
  if (hidden.length === 0) return null;
  const first = Math.min(...items.map((item) => item.top));
  const last = Math.max(...items.map((item) => item.bottom));
  const toFirst = scrollTop + first - view.top - margin;
  const toLast = scrollTop + last - view.bottom + margin;
  if (last - first + 2 * margin <= view.bottom - view.top) {
    return Math.max(0, last > view.bottom ? Math.min(toLast, toFirst) : toFirst);
  }
  return Math.max(0, scrollTop + Math.min(...hidden.map((item) => item.top)) - view.top - margin);
}

interface Box {
  left: number;
  top: number;
  width: number;
}

/**
 * A wire's path, in one coordinate space, from a reference's card to a scene's
 * frame along the empty gutters only, where nothing covers it: up out of the
 * card into the gap above its row, along it into the middle of the gap between
 * the references (ending at `paneRight`) and the scenes (from `gridLeft`), down
 * or up that gap, along the gap
 * above the scene's row and down into its frame. A wire under the cards would
 * show only in bits between them.
 */
export function wirePath(card: Box, paneRight: number, gridLeft: number, frame: Box): { d: string; x: number; y: number } {
  const sx = card.left + card.width / 2;
  const sy = card.top;
  const tx = frame.left + frame.width / 2;
  const ty = frame.top;
  const from = sy - 6;
  const to = ty - 12;
  const mid = (paneRight + gridLeft) / 2;
  const down = Math.sign(to - from);
  const out = Math.min(6, Math.abs(mid - sx));
  const turn = Math.min(6, Math.abs(to - from) / 2, (gridLeft - paneRight) / 2);
  const into = Math.min(6, Math.abs(tx - mid));
  return {
    d: `M ${sx} ${sy} L ${sx} ${from + out} Q ${sx} ${from}, ${sx + out} ${from}`
      + ` L ${mid - turn} ${from} Q ${mid} ${from}, ${mid} ${from + down * turn}`
      + ` L ${mid} ${to - down * turn} Q ${mid} ${to}, ${mid + turn} ${to}`
      + ` L ${tx - into} ${to} Q ${tx} ${to}, ${tx} ${to + into} L ${tx} ${ty}`,
    x: tx,
    y: ty,
  };
}

/** 252 seconds as 4:12, for a film's or a scene's running time. */
export function runningTime(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
