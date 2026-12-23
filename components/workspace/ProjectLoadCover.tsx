import React from "react";
import Link from "next/link";
import { useT } from "@/src/i18n";

/*
  Until the project's first answer lands, every view would show its empty
  state ("No scenes yet."); a link to a removed project would show that
  forever. So the views stay covered until the project is known, an unknown
  id says so, and a folder that cannot be read shows why.
*/
export type ProjectLoadState = "loading" | "ready" | "missing" | "failed";

/** The state after the project request answers. An open project keeps its view through a failed refresh. */
export function projectLoadState(previous: ProjectLoadState, status: number, found: boolean): ProjectLoadState {
  if (found) return "ready";
  if (status === 404) return "missing";
  return previous === "ready" ? "ready" : "failed";
}

/** Covers the views until the project loads. */
export function ProjectLoadCover({ state, error, onRetry }: { state: ProjectLoadState; error: string; onRetry: () => void }) {
  const t = useT();
  if (state === "ready") return null;
  const back = (primary: boolean) => (
    <Link
      href="/"
      className={
        primary
          ? "inline-flex items-center px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90"
          : "inline-flex items-center px-3.5 py-1.5 rounded-full border border-hairline text-ink text-xs hover:bg-surface-2"
      }
    >
      {t("workspace.backToProjects")}
    </Link>
  );
  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-bg p-8">
      {state === "missing" ? (
        <div role="alert" className="max-w-sm space-y-3 text-center">
          <p className="text-sm text-ink">{t("workspace.notFound")}</p>
          <p className="text-xs text-ink-dim">{t("workspace.notFoundHint")}</p>
          {back(true)}
        </div>
      ) : state === "failed" ? (
        <div role="alert" className="max-w-md space-y-3 text-center">
          <p className="text-sm text-ink">{t("workspace.cannotOpen")}</p>
          <p className="text-xs text-ink-dim break-words">{error}</p>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 cursor-pointer"
            >
              {t("common.tryAgain")}
            </button>
            {back(false)}
          </div>
        </div>
      ) : (
        <p className="text-xs text-ink-faint">{t("common.loading")}</p>
      )}
    </div>
  );
}
