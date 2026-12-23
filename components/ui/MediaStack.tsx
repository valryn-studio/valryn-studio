"use client";

import React from "react";
import type { MessageKey } from "@/src/i18n";
import {
  chainMembersFor,
  chainRingClass,
  chainStepKindLabel,
  formatChainChip,
  type ChainableMedia,
  type ChainedItem,
} from "../sequence/take-chains";
import type { MediaLightboxHistoryItem } from "./MediaLightbox";

/*
  A file and its versions (an edit, a face fix, an upscale) as one card in a
  grid and one history in the lightbox, the same for takes, stills and
  storyboards. The grouping itself is `take-chains.ts`.
*/

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/** The badge on a stack's card: how many versions it holds, or the step a lone file is. */
export function stackBadge<T extends ChainableMedia>({ item, step, chainSize, hasChildren }: ChainedItem<T>, t: Translate): string | null {
  return chainSize > 1 ? t("library.versions", { count: chainSize }) : formatChainChip(item, step, chainSize, t, hasChildren);
}

/** Around a stack's card: a second edge behind it when it holds versions, and a ring its whole chain shares on hover. */
export function StackFrame<T extends ChainableMedia>({
  entry,
  hovered,
  onHover,
  children,
}: {
  entry: ChainedItem<T>;
  /** The chain under the pointer, shared by every card of the grid. */
  hovered: string | null;
  onHover: (chainId: string | null) => void;
  children: (ringClass: string) => React.ReactNode;
}) {
  const { chainId, chainSize, inChain } = entry;
  const stacked = chainSize > 1;
  return (
    <div
      className={stacked ? "relative pt-1.5" : undefined}
      onMouseEnter={() => {
        if (inChain) onHover(chainId);
      }}
      onMouseLeave={() => {
        if (hovered === chainId) onHover(null);
      }}
    >
      {stacked && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 top-0 h-2 rounded-t-xl bg-surface-2 border border-b-0 border-white/15"
        />
      )}
      {children(chainRingClass(inChain, hovered === chainId))}
    </div>
  );
}

/** Where an open file sits: its own versions, and the stacks either side of its stack in the grid. */
export function stackAround<T extends ChainableMedia>(stacks: Array<ChainedItem<T>>, items: T[], openId: string) {
  const versions = chainMembersFor(items, openId);
  const chainId = versions[0]?.chainId ?? openId;
  const at = stacks.findIndex((entry) => entry.chainId === chainId);
  return {
    versions,
    versionIds: versions.map((entry) => entry.item.id),
    chainId,
    previous: at > 0 ? stacks[at - 1].item : null,
    next: at >= 0 && at < stacks.length - 1 ? stacks[at + 1].item : null,
  };
}

/** The lightbox's History for a stack; a file with no versions has none. */
export function stackHistory<T extends ChainableMedia>(
  versions: Array<ChainedItem<T>>,
  describe: (item: T) => Omit<MediaLightboxHistoryItem, "id" | "step" | "parentId" | "kindLabel">,
  t: Translate,
): MediaLightboxHistoryItem[] | undefined {
  if (versions.length <= 1) return undefined;
  return versions.map(({ item, step, parentId }) => ({
    id: item.id,
    parentId,
    step,
    kindLabel: chainStepKindLabel(item, step, t),
    ...describe(item),
  }));
}
