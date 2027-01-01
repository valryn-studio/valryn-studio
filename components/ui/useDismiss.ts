"use client";

import { useEffect, type RefObject } from "react";
import { fromOpenList } from "./fromOpenList";

/** Closes an open menu on a press outside `ref` (and outside `also`, for a menu drawn elsewhere than its button), and on Escape when asked. */
export function useDismiss(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  close: () => void,
  { escape = false, also }: { escape?: boolean; also?: RefObject<HTMLElement | null> } = {},
) {
  useEffect(() => {
    if (!open) return;
    const onPress = (event: MouseEvent) => {
      if (also?.current?.contains(event.target as Node)) return;
      if (ref.current && !ref.current.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !fromOpenList(event)) close();
    };
    document.addEventListener("mousedown", onPress);
    if (escape) document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPress);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- every caller's close only sets state, so the first one stays right while open.
  }, [open, escape]);
}
