"use client";

import { useEffect, useRef } from "react";

/**
 * Keeps a details form in step with what is saved without losing what is typed.
 *
 * The film agent and finished jobs refresh the workspace at any time, and each
 * refresh hands the form new objects with the same values. The form loads the
 * saved values only when they actually change, and then only if its fields
 * still hold what it last loaded: a draft being typed is kept. Opening another
 * record (`key`) always loads it.
 */
export function useSyncedForm<T>(key: string | null | undefined, saved: T | null, current: T, load: (values: T) => void) {
  const baseline = useRef<{ key: string; json: string } | null>(null);
  const savedJson = saved === null ? null : JSON.stringify(saved);
  useEffect(() => {
    if (saved === null || savedJson === null || key == null) return;
    const base = baseline.current;
    if (!base || base.key !== key || JSON.stringify(current) === base.json) load(saved);
    baseline.current = { key, json: savedJson };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the saved values or the record change, not on each keystroke.
  }, [key, savedJson]);
}
