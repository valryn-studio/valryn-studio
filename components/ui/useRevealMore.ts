"use client";
import { useEffect, useState } from "react";

/**
 * How many of a long list to render: `page` at first, a page more each time
 * the sentinel after the list nears the viewport. Starts over when `reset`
 * changes (a new filter or search). The list itself is already in memory;
 * this bounds how many cards mount and fetch their media at once.
 */
export function useRevealMore(page: number, reset: unknown) {
  const [shown, setShown] = useState(page);
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setShown(page);
  }, [page, reset]);
  // Observed afresh after every page, so a sentinel still in view adds the next one at once.
  useEffect(() => {
    if (!sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setShown((count) => count + page);
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, page, shown]);
  return { shown, sentinel: setSentinel };
}
