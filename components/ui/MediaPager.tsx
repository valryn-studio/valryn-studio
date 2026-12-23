"use client";

import React, { useEffect, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "./icons";
import { useT } from "@/src/i18n";

/**
 * Card size in the image and video libraries, remembered per browser. Small
 * cards fit about twice as many across, and a page holds as many more, so a
 * project of a few hundred stills is a few pages rather than a long scroll.
 */
export type MediaDensity = "large" | "small";

const DENSITY_KEY = "valryn.mediaDensity";

/** Items on one numbered page at each card size. */
export const PAGE_SIZE: Record<MediaDensity, number> = { large: 24, small: 60 };

export function useMediaDensity(): [MediaDensity, (next: MediaDensity) => void] {
  // Large until the browser's choice is read, so the server's render and the first client render agree.
  const [density, setDensity] = useState<MediaDensity>("large");
  useEffect(() => {
    try {
      if (window.localStorage.getItem(DENSITY_KEY) === "small") setDensity("small");
    } catch {
      /* storage unavailable */
    }
  }, []);
  const choose = (next: MediaDensity) => {
    setDensity(next);
    try {
      window.localStorage.setItem(DENSITY_KEY, next);
    } catch {
      /* storage unavailable */
    }
  };
  return [density, choose];
}

/**
 * The page a library shows, kept with the scope it was chosen in (a filter,
 * search, card size, project): a new scope opens on page one in the same
 * render, so no request ever goes out for the old page in the new scope.
 */
export function useScopedPage(scope: string): [number, (page: number) => void] {
  const [chosen, setChosen] = useState({ scope, page: 0 });
  return [chosen.scope === scope ? chosen.page : 0, (page) => setChosen({ scope, page })];
}

/** Everything a paged library needs: the card size, the page in `scope` at that size, and a step that returns the grid to its top. */
export function useLibraryPage(scope: string) {
  const [density, setDensity] = useMediaDensity();
  const pageSize = PAGE_SIZE[density];
  const [page, setPage] = useScopedPage(`${scope}|${density}`);
  const gridScroll = useRef<HTMLDivElement | null>(null);
  const showPage = (next: number) => {
    setPage(next);
    gridScroll.current?.scrollTo({ top: 0 });
  };
  return { density, setDensity, pageSize, page, setPage, gridScroll, showPage };
}

/** A page emptied by deletes steps back to the last page that still has items. `total` is null while it is unknown or the library is not paged. */
export function useStepBackFromEmptyPage(
  { page, pageSize, setPage }: Pick<ReturnType<typeof useLibraryPage>, "page" | "pageSize" | "setPage">,
  total: number | null,
) {
  useEffect(() => {
    if (total !== null && page > 0 && page * pageSize >= total) setPage(Math.max(0, Math.ceil(total / pageSize) - 1));
  }, [total, page, pageSize]); // eslint-disable-line react-hooks/exhaustive-deps -- setPage is remade each render; the page is what it reads.
}

/** The pages a pager offers: the first, the last, and two either side of the current one, with gaps between. */
export function pageWindow(page: number, pages: number): Array<number | "gap"> {
  const shown = new Set([0, pages - 1, page - 2, page - 1, page, page + 1, page + 2].filter((index) => index >= 0 && index < pages));
  const sorted = [...shown].sort((a, b) => a - b);
  return sorted.flatMap((index, position) => (position > 0 && index - sorted[position - 1] > 1 ? ["gap" as const, index] : [index]));
}

const SEGMENT = "bg-surface-2/60 p-0.5 rounded-block border border-hairline";
const STEP = "px-2 py-1 rounded transition-colors text-ink-dim hover:text-ink disabled:opacity-40 disabled:hover:text-ink-dim";

/**
 * The bar below a library's grid: a numbered pager and the card size. It is last in the library's column whatever its
 * place in the markup, and stays put while the grid scrolls, so any page is
 * one click away. A list of rows (the editor's bin) leaves out the card size
 * and is `compact`, for a narrow panel, where it stays above the list.
 */
export function MediaPager({
  page,
  pageSize,
  total,
  onPage,
  density,
  onDensity,
  compact = false,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  density?: MediaDensity;
  onDensity?: (next: MediaDensity) => void;
  compact?: boolean;
}) {
  const t = useT();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  // One page of rows needs no bar; how many there are is the library's own tab's to say.
  if (pages === 1 && !onDensity) return null;
  return (
    <div
      className={`flex flex-none flex-wrap items-center justify-between border-hairline text-2xs ${compact ? "border-b gap-1.5 px-2 py-1.5" : "order-last border-t gap-3 px-4 md:px-6 py-2"}`}
    >
      <div className="flex flex-1 items-center justify-between gap-2">
        {pages > 1 && (
          <nav aria-label={t("library.pager.label")} className={`flex items-center gap-0.5 ${SEGMENT}`}>
            <button
              type="button"
              className={STEP}
              disabled={page === 0}
              onClick={() => onPage(page - 1)}
              aria-label={t("library.pager.previous")}
              title={t("library.pager.previous")}
            >
              <Icon.stepBack size={13} strokeWidth={ICON_STROKE} />
            </button>
            {pageWindow(page, pages).map((entry, position) =>
              entry === "gap" ? (
                <span key={`gap-${position}`} className="px-1 text-ink-faint" aria-hidden>
                  …
                </span>
              ) : (
                <button
                  key={entry}
                  type="button"
                  onClick={() => onPage(entry)}
                  aria-current={entry === page ? "page" : undefined}
                  aria-label={t("library.pager.page", { page: entry + 1 })}
                  className={`min-w-[1.75rem] px-1.5 py-1 rounded font-mono tabular-nums transition-colors ${entry === page ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"}`}
                >
                  {entry + 1}
                </button>
              ),
            )}
            <button
              type="button"
              className={STEP}
              disabled={page >= pages - 1}
              onClick={() => onPage(page + 1)}
              aria-label={t("library.pager.next")}
              title={t("library.pager.next")}
            >
              <Icon.stepForward size={13} strokeWidth={ICON_STROKE} />
            </button>
          </nav>
        )}
        {density && onDensity && (
          <span className="ml-auto">
            <DensityToggle density={density} onDensity={onDensity} />
          </span>
        )}
      </div>
    </div>
  );
}

/** Large or small cards: the pager's own control, and on its own for a grid shown whole (Scenes). */
export function DensityToggle({ density, onDensity }: { density: MediaDensity; onDensity: (next: MediaDensity) => void }) {
  const t = useT();
  return (
    <div role="group" aria-label={t("library.density.label")} className={`flex flex-none items-center gap-0.5 text-2xs ${SEGMENT}`}>
      {(["large", "small"] as const).map((size) => (
        <button
          key={size}
          type="button"
          aria-pressed={density === size}
          onClick={() => onDensity(size)}
          aria-label={t(size === "large" ? "library.density.large" : "library.density.small")}
          title={t(size === "large" ? "library.density.large" : "library.density.small")}
          className={`px-2 py-1 rounded transition-colors ${density === size ? "bg-surface-1 text-ink shadow-sm" : "text-ink-dim hover:text-ink"}`}
        >
          {size === "large" ? (
            <Icon.cardsLarge size={13} strokeWidth={ICON_STROKE} />
          ) : (
            <Icon.cardsSmall size={13} strokeWidth={ICON_STROKE} />
          )}
        </button>
      ))}
    </div>
  );
}
