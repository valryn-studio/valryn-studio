"use client";

import { useEffect, useRef, useState } from "react";
import { useUnsavedGuard } from "./useUnsavedGuard";

type Fields = Record<string, unknown>;
const text = (value: unknown) => JSON.stringify(typeof value === "string" ? value.trim() : (value ?? null));

/**
 * A details form with no Save button: a field is saved when it is left (or
 * chosen, or Enter is pressed), and whatever is still unsaved goes when the
 * form closes.
 *
 * Only the fields the user changed are sent. The film agent and finished jobs
 * change the same files at any time, so a field nobody typed in follows what
 * is saved, and one being typed keeps its draft. Mount it once per record
 * (`key` its id): it never carries a draft from one record to another.
 */
export function useAutosaveForm<T extends Fields>({
  saved,
  required = [],
  save,
}: {
  saved: T;
  /** Fields that cannot be blank; one left empty returns to its saved value. */
  required?: Array<keyof T>;
  /** Writes `changed`; `values` is the whole form. Throws with the reason when it is refused. */
  save: (changed: Partial<T>, values: T) => Promise<void>;
}) {
  const [values, setValues] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ values, base: saved, save });
  live.current.save = save;
  const running = useRef<Promise<void> | null>(null);
  const mounted = useRef(true);

  const update = (next: T) => {
    live.current.values = next;
    if (mounted.current) setValues(next);
  };
  const changedFields = () => {
    const { values: now, base } = live.current;
    return (Object.keys(now) as Array<keyof T>).filter((field) => text(now[field]) !== text(base[field]));
  };

  const savedJson = JSON.stringify(saved);
  useEffect(() => {
    const { values: now, base } = live.current;
    const next = { ...now };
    for (const field of Object.keys(saved) as Array<keyof T>)
      if (text(now[field]) === text(base[field]) && text(saved[field]) !== text(base[field])) next[field] = saved[field];
    live.current.base = saved;
    update(next);
  }, [savedJson]); // eslint-disable-line react-hooks/exhaustive-deps -- runs when the saved values change, not when a refresh hands over equal ones.

  const commit = async (): Promise<void> => {
    // One write at a time; what was typed meanwhile goes after it.
    if (running.current) {
      await running.current;
    }
    const blank = changedFields().filter((field) => required.includes(field) && !String(live.current.values[field] ?? "").trim());
    if (blank.length) update({ ...live.current.values, ...Object.fromEntries(blank.map((field) => [field, live.current.base[field]])) });
    const fields = changedFields();
    if (!fields.length || running.current) return;
    const sent = live.current.values;
    const changed = Object.fromEntries(fields.map((field) => [field, sent[field]])) as Partial<T>;
    running.current = (async () => {
      if (mounted.current) {
        setSaving(true);
        setError(null);
      }
      try {
        await live.current.save(changed, sent);
        live.current.base = { ...live.current.base, ...changed };
      } catch (reason) {
        if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
        else console.error("Details were not saved:", reason);
      } finally {
        running.current = null;
        if (mounted.current) setSaving(false);
      }
    })();
    await running.current;
  };

  const flush = useRef(commit);
  flush.current = commit;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void flush.current();
    };
  }, []);

  const dirty = changedFields().length > 0;
  useUnsavedGuard(dirty);
  return {
    values,
    saving,
    dirty,
    error,
    /** Type into a field. */
    set: <K extends keyof T>(field: K, value: T[K]) => update({ ...live.current.values, [field]: value }),
    /** Choose a value, saved at once. */
    choose: <K extends keyof T>(field: K, value: T[K]) => {
      update({ ...live.current.values, [field]: value });
      void commit();
    },
    commit,
  };
}
