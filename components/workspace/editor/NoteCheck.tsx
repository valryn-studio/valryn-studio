"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "../../ui/Dialog";
import { FilmVideo } from "../../ui/FilmVideo";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { callOp } from "../../ui/ops";
import { clock as formatClock } from "./model";
import { NoteWords } from "./NoteWords";
import type { DraftNote } from "./DraftsView";
import { useT } from "@/src/i18n";

/** What plays before and after the noted moment, so a change of motion or timing shows. */
const LEAD_S = 1;
const TAIL_S = 3;

const BUTTON =
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-hairline px-3 py-1.5 text-xs text-ink hover:bg-surface-2 disabled:opacity-40 cursor-pointer";

/**
 * The fixed notes one at a time: the film each was written on beside the film
 * open now, both at the noted moment. A accepts, R sends it back with a
 * follow-up, the arrows step and Space plays both. The list is the one it was
 * opened with, so a note stays in its place once answered.
 */
export function NoteCheck({
  projectId,
  film,
  notes,
  src,
  onClose,
}: {
  projectId: string;
  film: string;
  notes: DraftNote[];
  src: (path: string) => string;
  onClose: () => void;
}) {
  const t = useT();
  const [queue] = useState(notes);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, "accepted" | "reopened">>({});
  const [followUp, setFollowUp] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const before = useRef<HTMLVideoElement>(null);
  const after = useRef<HTMLVideoElement>(null);
  const sending = useRef(false);

  const note: DraftNote | undefined = queue[index];
  const now = note?.at?.at_s ?? null;
  const then = note?.before?.at_s ?? null;
  // Both start equally long before the moment, so they reach it together.
  const lead = Math.min(LEAD_S, now ?? LEAD_S, then ?? LEAD_S);

  const place = useCallback(
    (offset: number) => {
      if (before.current && then !== null) before.current.currentTime = then + offset;
      if (after.current && now !== null) after.current.currentTime = now + offset;
    },
    [now, then],
  );
  const each = (run: (el: HTMLVideoElement) => void) => [before.current, after.current].forEach((el) => el && run(el));

  const step = useCallback(
    (to: number) => {
      setPlaying(false);
      setFollowUp(null);
      setError(null);
      setIndex(Math.max(0, Math.min(queue.length, to)));
    },
    [queue.length],
  );
  useEffect(() => {
    each((el) => el.pause());
    place(0);
  }, [index, place]);
  const toggle = useCallback(() => {
    if (playing) each((el) => el.pause());
    else {
      place(-lead);
      each((el) => void el.play()?.catch(() => {}));
    }
    setPlaying(!playing);
  }, [playing, place, lead]);
  const again = () => {
    place(-lead);
    each((el) => void el.play()?.catch(() => {}));
  };

  const answer = useCallback(
    async (kind: "accepted" | "reopened", words?: string) => {
      if (!note || sending.current) return;
      sending.current = true;
      setBusy(true);
      setError(null);
      try {
        await callOp(projectId, "update_review_note", {
          note_id: note.id,
          ...(kind === "accepted" ? { accepted: true } : words ? { follow_up: words } : { done: false }),
        });
        setAnswers((all) => ({ ...all, [note.id]: kind }));
        step(index + 1);
      } catch (err: any) {
        setError(err?.message || t("drafts.failed"));
      } finally {
        sending.current = false;
        setBusy(false);
      }
    },
    [note, projectId, index, step, t],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Its own words, and Go to opened over it (Ctrl+K), take their keys.
      if ((event.target as HTMLElement | null)?.closest?.("input, textarea") || event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "arrowleft") step(index - 1);
      else if (key === "arrowright") step(index + 1);
      else if (!note || event.repeat) return;
      else if (key === " ") toggle();
      else if (key === "a") void answer("accepted");
      else if (key === "r") setFollowUp((words) => words ?? "");
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, note, step, toggle, answer]);

  const count = (kind: "accepted" | "reopened") => Object.values(answers).filter((value) => value === kind).length;
  const pane = (side: "before" | "after") => {
    const path = side === "before" ? note?.before?.path : now === null ? undefined : film;
    const at = side === "before" ? then : now;
    const label = side === "after" ? t("check.now") : path && !path.startsWith("exports/") ? t("check.beforeTake") : t("check.before");
    return (
      <figure className="flex min-h-0 min-w-0 flex-col gap-1.5">
        <figcaption className="flex flex-none items-center gap-2 text-xs text-ink-dim">
          <span className="text-ink">{label}</span>
          {at !== null && <span className="font-mono">{formatClock(at)}</span>}
        </figcaption>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-block bg-black">
          {path && at !== null ? (
            <FilmVideo
              key={path}
              ref={side === "before" ? before : after}
              src={src(path)}
              aria-label={label}
              preload="auto"
              playsInline
              // Only the new film is heard.
              muted={side === "before"}
              onLoadedMetadata={(event) => {
                event.currentTarget.currentTime = at;
              }}
              onTimeUpdate={(event) => {
                if (side === "after" && playing && event.currentTarget.currentTime >= at + TAIL_S) again();
              }}
              onEnded={() => {
                if (side === "after" && playing) again();
              }}
              className="h-full w-full object-contain"
            />
          ) : (
            <p className="p-4 text-center text-xs text-ink-dim">{side === "before" ? t("check.noBefore") : t("drafts.shotGone")}</p>
          )}
        </div>
      </figure>
    );
  };

  return (
    <Dialog
      label={t("check.title")}
      // Escape leaves the follow-up box first.
      onClose={followUp === null ? onClose : () => setFollowUp(null)}
      className="flex h-full w-full max-w-[1600px] flex-col gap-3 rounded-block border border-hairline bg-surface-1 p-4 outline-none"
    >
      <div className="flex flex-none items-center gap-3">
        <h2 className="text-sm text-ink">{t("check.title")}</h2>
        {note && <span className="font-mono text-xs text-ink-dim">{t("check.place", { at: index + 1, of: queue.length })}</span>}
        <div className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          title={t("common.close")}
          className="rounded-full p-1.5 text-ink-dim hover:bg-surface-2 hover:text-ink cursor-pointer"
        >
          <Icon.close size={16} strokeWidth={ICON_STROKE} />
        </button>
      </div>
      {!note ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <p className="text-sm text-ink">{t("check.finished", { accepted: count("accepted"), reopened: count("reopened") })}</p>
          {count("reopened") > 0 && <p className="text-xs text-ink-dim">{t("check.tellAgent")}</p>}
          <div className="flex gap-2">
            <button type="button" onClick={() => step(0)} className={BUTTON}>
              {t("check.again")}
            </button>
            <button type="button" autoFocus onClick={onClose} className={BUTTON}>
              {t("common.close")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-2 gap-3 md:grid-cols-2 md:grid-rows-1">
            {pane("before")}
            {pane("after")}
          </div>
          <div className="max-h-48 flex-none space-y-1 overflow-y-auto rounded-block bg-surface-2 p-3">
            <NoteWords note={note} />
            {note.fixed_after && <p className="text-2xs text-warn">{t("drafts.fixedAfter")}</p>}
            {answers[note.id] && (
              <p className="text-2xs text-ink-dim">{t(answers[note.id] === "accepted" ? "drafts.accepted" : "drafts.open")}</p>
            )}
          </div>
          {error && (
            <p role="alert" className="flex-none text-xs text-fail">
              {error}
            </p>
          )}
          {followUp !== null ? (
            <form
              className="flex flex-none items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void answer("reopened", followUp.trim());
              }}
            >
              <textarea
                autoFocus
                rows={2}
                value={followUp}
                aria-label={t("drafts.followUp")}
                placeholder={t("drafts.followUpHint")}
                onChange={(event) => setFollowUp(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    void answer("reopened", followUp.trim());
                  }
                }}
                className="min-w-0 flex-1 rounded-md border border-hairline bg-surface-2 p-2 text-xs text-ink outline-none placeholder:text-ink-dim focus:border-accent"
              />
              <button type="submit" disabled={busy} className={BUTTON}>
                {t("drafts.sendBack")}
              </button>
              <button type="button" onClick={() => setFollowUp(null)} className={BUTTON}>
                {t("common.cancel")}
              </button>
            </form>
          ) : (
            <div className="flex flex-none flex-wrap items-center gap-2">
              <button type="button" onClick={() => step(index - 1)} disabled={index === 0} className={BUTTON}>
                {t("check.previous")} <kbd className="font-mono text-2xs text-ink-dim">←</kbd>
              </button>
              <button type="button" onClick={toggle} className={BUTTON}>
                {playing ? t("card.pause") : t("check.play")} <kbd className="font-mono text-2xs text-ink-dim">{t("check.space")}</kbd>
              </button>
              <button type="button" onClick={() => step(index + 1)} className={BUTTON}>
                {t("check.next")} <kbd className="font-mono text-2xs text-ink-dim">→</kbd>
              </button>
              <div className="flex-1" />
              <button type="button" onClick={() => setFollowUp("")} disabled={busy} className={BUTTON}>
                {t("drafts.reopen")} <kbd className="font-mono text-2xs text-ink-dim">R</kbd>
              </button>
              <button
                type="button"
                onClick={() => void answer("accepted")}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-bg hover:bg-accent-hover disabled:opacity-40 cursor-pointer"
              >
                {t("drafts.accept")} <kbd className="font-mono text-2xs">A</kbd>
              </button>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
