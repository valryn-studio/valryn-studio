import React from "react";
import { t } from "@/src/i18n";

export type ProviderStatus = "available" | "not_setup" | "unavailable" | "not_tested";

/** Why Generate is disabled for the selected provider, or null when it is available. */
export function providerBlockReason(status: ProviderStatus | undefined, detail?: string): string | null {
  if (status === "not_setup") return t("provider.notSetUp");
  if (status === "not_tested") return t("provider.testInSettings");
  if (status === "unavailable") return t("provider.unavailable", { detail: detail || t("provider.failed") });
  return null;
}

/** The inline reason beside Generate when the selected provider cannot run. */
export function ProviderNotice({
  status,
  detail,
  onOpenSettings,
}: {
  status: ProviderStatus | undefined;
  detail?: string;
  onOpenSettings?: () => void;
}) {
  if (status !== "not_setup" && status !== "unavailable" && status !== "not_tested") return null;
  return (
    <span className="text-2xs text-warn flex items-center gap-1 mr-1">
      <span className="w-1.5 h-1.5 rounded-full bg-warn flex-none" />
      {status === "unavailable" ? (
        <span>{providerBlockReason(status, detail)}</span>
      ) : (
        <button type="button" onClick={onOpenSettings} className="hover:underline text-warn">
          {providerBlockReason(status, detail)}
        </button>
      )}
    </span>
  );
}
