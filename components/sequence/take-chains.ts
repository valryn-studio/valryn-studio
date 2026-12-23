import type { MessageKey } from "@/src/i18n";

export type AssociatedTarget =
  | { kind: "scene"; sceneId: string }
  | { kind: "shot"; sceneId: string; shotId: string; shotTab?: "storyboards" | "videos" | "audio" }
  | { kind: "asset"; assetId: string; assetKind: "character" | "location" | "object" };

export interface ChainableMedia {
  id: string;
  parent_generation_id?: string | null;
  parent_image_id?: string | null;
  parent_name?: string | null;
  prompt_mode?: string | null;
  role?: string | null;
  blocked_by?: string[];
}

export interface ChainedItem<T extends ChainableMedia> {
  item: T;
  /** Root id shared by every item wired into the same chain. */
  chainId: string;
  /** 1-based depth in its lineage chain (1 = root, 2 = first derived step, ...). */
  step: number;
  /** Id of the item this one was made from, when that item is in the current list. */
  parentId: string | null;
  /** Total items in this chain within the current list. */
  chainSize: number;
  /** True when this item has downstream children in the current list or on disk. */
  hasChildren: boolean;
  /** True when the item is part of a multi-step chain or derives from an earlier file. */
  inChain: boolean;
}

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/**
 * Group takes or stills by lineage chain within the current list: each root stays
 * at its first position in the list, followed immediately by its derived descendants
 * in parent -> child order (step 1, 2, 3...).
 */
export function orderTakeChains<T extends ChainableMedia>(items: T[]): Array<ChainedItem<T>> {
  const byId = new Map(items.map((item) => [item.id, item]));
  const children = new Map<string, T[]>();
  const roots: T[] = [];

  for (const item of items) {
    const parentId = item.parent_generation_id ?? item.parent_image_id ?? null;
    if (parentId && parentId !== item.id && byId.has(parentId)) {
      let list = children.get(parentId);
      if (!list) children.set(parentId, (list = []));
      list.push(item);
    } else {
      roots.push(item);
    }
  }

  const ordered: Array<ChainedItem<T>> = [];
  const visited = new Set<string>();

  const walk = (root: T) => {
    const group: Array<{ item: T; step: number; parentId: string | null }> = [];
    const visit = (node: T, depth: number, parentId: string | null) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      group.push({ item: node, step: depth, parentId });
      for (const child of children.get(node.id) ?? []) visit(child, depth + 1, node.id);
    };
    visit(root, 1, null);
    const chainSize = group.length;
    for (const entry of group) {
      const hasChildren = (children.get(entry.item.id)?.length ?? 0) > 0;
      ordered.push({
        item: entry.item,
        chainId: root.id,
        step: entry.step,
        parentId: entry.parentId,
        chainSize,
        hasChildren,
        inChain: chainSize > 1 || Boolean(entry.item.parent_name) || hasChildren,
      });
    }
  };

  for (const root of roots) walk(root);
  // Any cycle or orphan fallback keeps every item visible.
  for (const item of items) {
    if (!visited.has(item.id)) walk(item);
  }
  return ordered;
}

/**
 * Annotate takes or stills with their lineage chain metadata (`chainId`, `step`,
 * `chainSize`, `hasChildren`, `inChain`) while preserving the input list's exact
 * sort order (favorite first, then newest timestamp first).
 */
export function annotateTakeChains<T extends ChainableMedia>(items: T[]): Array<ChainedItem<T>> {
  const byId = new Map(orderTakeChains(items).map((entry) => [entry.item.id, entry]));
  return items.map((item) => byId.get(item.id)!);
}

/**
 * Return the ordered lineage chain (`1 -> 2 -> 3 ...`) containing `targetId`,
 * or an empty list if the item is not part of a multi-step chain in `items`.
 */
export function chainMembersFor<T extends ChainableMedia>(items: T[], targetId: string): Array<ChainedItem<T>> {
  const ordered = orderTakeChains(items);
  const hit = ordered.find((entry) => entry.item.id === targetId);
  if (!hit || hit.chainSize <= 1) return [];
  return ordered.filter((entry) => entry.chainId === hit.chainId);
}

/**
 * Collapse each multi-step lineage chain down to a single representative card
 * (the first member encountered in `items`, which is already sorted favorite-first
 * then newest-first), while preserving the grid's sort order.
 */
export function collapseTakeChains<T extends ChainableMedia>(items: T[]): Array<ChainedItem<T>> {
  const annotated = annotateTakeChains(items);
  const seenChains = new Set<string>();
  const collapsed: Array<ChainedItem<T>> = [];
  for (const entry of annotated) {
    if (entry.chainSize > 1) {
      if (seenChains.has(entry.chainId)) continue;
      seenChains.add(entry.chainId);
    }
    collapsed.push(entry);
  }
  return collapsed;
}

/** Every file of the stacks picked in Bulk mode, each named by its `chainId`: what Delete and Remove act on. */
export function stackFileIds<T extends ChainableMedia>(items: T[], picked: Iterable<string>): string[] {
  const ordered = orderTakeChains(items);
  return [...picked].flatMap((id) => {
    const files = ordered.filter((entry) => entry.chainId === id).map((entry) => entry.item.id);
    return files.length ? files : [id];
  });
}

/** The stacks a search shows: whole, when any version in one matches, so a card counts and deletes what is really there. */
export function searchTakeChains<T extends ChainableMedia>(items: T[], matches: (item: T) => boolean): Array<ChainedItem<T>> {
  const found = new Set(
    annotateTakeChains(items)
      .filter((entry) => matches(entry.item))
      .map((entry) => entry.chainId),
  );
  return collapseTakeChains(items).filter((entry) => found.has(entry.chainId));
}

/** Short operation label for a step chip (e.g. "Face fix", "Upscale", "Cutout", "V2V", "Edit", "View"). */
export function chainStepKindLabel(item: Pick<ChainableMedia, "prompt_mode" | "role" | "parent_name">, step: number, t: Translate): string {
  if (item.prompt_mode === "face_fix") return t("videos.chain.faceFix");
  if (item.prompt_mode === "upscale") return t("videos.chain.upscale");
  if (item.prompt_mode === "remove_bg") return t("videos.chain.cutout");
  if (item.prompt_mode === "motion") return t("videos.chain.motion");
  if (step > 1) {
    if (item.role) {
      if (item.parent_name?.startsWith("take-")) return t("videos.chain.frame");
      if (item.role === "view") return t("videos.chain.view");
      return t("videos.chain.edit");
    }
    return t("videos.chain.v2v");
  }
  return t("videos.chain.base");
}

/** Compact step chip for a grid card, e.g. "1/3 · Base", "2/3 · Face fix", or "2 · Edit". */
export function formatChainChip(item: ChainableMedia, step: number, chainSize: number, t: Translate, hasChildren = false): string | null {
  if (chainSize <= 1 && !item.parent_name && !hasChildren) return null;
  const effectiveStep = item.parent_name && step === 1 ? 2 : step;
  const kind = chainStepKindLabel(item, effectiveStep, t);
  if (chainSize > 1) return `${effectiveStep}/${chainSize} · ${kind}`;
  return `${effectiveStep} · ${kind}`;
}

/** Visual ring class indicating cards wired together in a chain, highlighted together on hover. */
export function chainRingClass(inChain: boolean, isHovered: boolean): string {
  if (!inChain) return "";
  return isHovered ? "ring-2 ring-accent transition-shadow" : "ring-1 ring-accent/35 transition-shadow";
}

/** Human-readable grouped summary for a locked Delete tooltip (e.g. "Delete 2 associated takes and 1 board first"). */
export function formatDeleteBlockedTooltip(blockedBy: string[] | undefined, t: Translate): string | undefined {
  if (!blockedBy?.length) return undefined;
  let takes = 0;
  let boards = 0;
  let stills = 0;
  let audio = 0;
  for (const entry of blockedBy) {
    if (entry.includes("/takes/")) takes += 1;
    else if (entry.includes("/storyboards/")) boards += 1;
    else if (entry.includes("/audio/") || entry.includes("/voices/") || /\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(entry)) audio += 1;
    else stills += 1;
  }
  const parts: string[] = [];
  if (takes > 0) parts.push(t(takes === 1 ? "library.blockedTakes_one" : "library.blockedTakes_other", { count: takes }));
  if (boards > 0) parts.push(t(boards === 1 ? "library.blockedBoards_one" : "library.blockedBoards_other", { count: boards }));
  if (stills > 0) parts.push(t(stills === 1 ? "library.blockedStills_one" : "library.blockedStills_other", { count: stills }));
  if (audio > 0) parts.push(t(audio === 1 ? "library.blockedAudio_one" : "library.blockedAudio_other", { count: audio }));
  const summary =
    parts.length <= 1
      ? (parts[0] ?? "")
      : parts.length === 2
        ? t("library.blockedJoinTwo", { a: parts[0], b: parts[1] })
        : parts.join(", ");
  return t("library.deleteBlockedAssociated", { items: summary });
}
