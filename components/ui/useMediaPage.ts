"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { checkedFetch } from "./request";
import { t } from "@/src/i18n";

export function useMediaPage<T>(url: string, field: string) {
  const [data, setData] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [counts, setCounts] = useState({ all: 0, assigned: 0, unassigned: 0 });
  // How many items the query holds, when the list is paged by number (`offset`).
  const [total, setTotal] = useState<number | null>(null);
  const request = useRef(0);
  const scope = useRef(url);
  scope.current = url;
  const load = useCallback(
    async (_initial = false) => {
      const id = ++request.current;
      setLoading(true);
      setError(null);
      try {
        const response = await checkedFetch(url);
        const body = await response.json();
        if (id !== request.current || scope.current !== url) return;
        setData(body[field] || []);
        setTotal(typeof body.total === "number" ? body.total : null);
        if (body.counts) setCounts(body.counts);
      } catch (err: any) {
        if (id === request.current && scope.current === url) setError(err.message || t("media.loadFailed"));
      } finally {
        if (id === request.current && scope.current === url) setLoading(false);
      }
    },
    [url, field],
  );
  const shown = useRef(url);
  useEffect(() => {
    // A new search or filter keeps the current list on screen until its answer replaces it; clearing first
    // blanked the grid on every keystroke and filter click. A different library (project, shot) starts empty,
    // since its old items are not this one's.
    if (!sameLibrary(shown.current, url)) {
      setData([]);
      setCounts({ all: 0, assigned: 0, unassigned: 0 });
    }
    shown.current = url;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- a request counter, not a DOM ref: bumping its live value cancels any load still in flight.
      request.current++;
    };
  }, [url]);
  return { data, setData, loading, error, counts, total, load };
}

/** The params that narrow a library view or choose its page rather than choose which library it is. */
const NARROWING = ["q", "filter", "audioKind", "offset", "limit"];

/** Two list urls over the same library, differing at most in search and filter. */
export function sameLibrary(a: string, b: string): boolean {
  const left = new URL(a, "http://local"),
    right = new URL(b, "http://local");
  if (left.pathname !== right.pathname) return false;
  for (const name of NARROWING) {
    left.searchParams.delete(name);
    right.searchParams.delete(name);
  }
  left.searchParams.sort();
  right.searchParams.sort();
  return left.searchParams.toString() === right.searchParams.toString();
}
