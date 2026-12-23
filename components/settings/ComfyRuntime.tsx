"use client";

import React from "react";
import { useT, uiLocale } from "@/src/i18n";

/** `list_model_packs`' `runtime`: the ComfyUI a connection runs and its custom nodes (`src/server/comfy/runtime.ts`). */
export interface ComfyRuntimeReport {
  source: "live" | "boot_record" | "none";
  measured_at: string | null;
  nodes_measured: boolean;
  version: {
    measured: string | null;
    pinned: string | null;
    pinned_commit: string | null;
    pinned_by: "bundle" | "deployment" | null;
  };
  nodes: Array<{ name: string; repo: string | null; pinned_revision: string | null; installed: boolean | null }>;
}

const short = (commit: string) => (/^[0-9a-f]{12,}$/i.test(commit) ? commit.slice(0, 7) : commit);

/*
  The engine under the ComfyUI row of a provider's Models table: which version
  it runs. Two kinds of value, never blended: measured (asked now, or read
  from Modal's last boot, with its time) and pinned (what Valryn installs or
  deploys), else unavailable. Custom nodes are listed with the model that
  needs them, not here.
*/
export function ComfyRuntimeRows({ connection, runtime }: { connection: string; runtime: ComfyRuntimeReport }) {
  const t = useT();
  const { version } = runtime;
  const when = runtime.measured_at ? new Date(runtime.measured_at).toLocaleString(uiLocale()) : "";
  const pinned = version.pinned
    ? t("models.comfyPinned", { version: version.pinned })
    : version.pinned_commit
      ? t("models.comfyPinnedCommit", { commit: short(version.pinned_commit) })
      : null;

  return (
    <li className="border-b border-hairline py-1.5 pl-5 text-2xs">
      <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="shrink-0 text-ink-faint">{t("models.comfyLabel", { connection })}</span>
        {version.measured ? (
          <>
            <span className="font-mono text-ink">{version.measured}</span>
            <span className="text-ink-dim" title={when}>
              {runtime.source === "boot_record" ? t("models.comfyAtBoot", { time: when }) : t("models.comfyMeasured")}
            </span>
          </>
        ) : (
          <span className="text-ink-dim">{t("models.comfyVersionUnavailable")}</span>
        )}
        {pinned && (
          <>
            <span aria-hidden className="text-ink-faint">
              ·
            </span>
            <span className="font-mono text-ink-dim" title={version.pinned_commit ?? version.pinned ?? undefined}>
              {pinned}
            </span>
          </>
        )}
      </p>
    </li>
  );
}
