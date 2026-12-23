"use client";

import React, { useEffect, useState } from "react";
import { useT } from "@/src/i18n";
import { Icon, ICON_STROKE } from "../ui/icons";
import { callStudioOp } from "../ui/ops";
import type { UpscalerStatus } from "../ui/upscalers";
import { BUTTON_CLASS, ErrorDetails, formatAge, isStaleCheck, NUMBER_INPUT_CLASS, PANEL_CLASS } from "./shared";
import { IntegerInput } from "../ui/IntegerInput";

/*
  What runs on this computer whichever provider renders: Topaz Video with its
  test, and the Chrome workers that render motion graphics. RTX VSR and
  SeedVR2 run inside ComfyUI, so they are rows of the ComfyUI providers' Models
  table.
*/
export function LocalTools() {
  const t = useT();
  const [upscale, setUpscale] = useState<UpscalerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void callStudioOp<UpscalerStatus>("get_upscaler_status").then(setUpscale, (err: any) => setError(err.message));
  }, []);
  const [testingTopaz, setTestingTopaz] = useState(false);
  const [motionWorkers, setMotionWorkers] = useState<{ workers: number; default: number; max: number } | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const status = await callStudioOp<{ motion_workers?: { workers: number; default: number; max: number } }>("get_studio_status");
        if (status.motion_workers) setMotionWorkers(status.motion_workers);
      } catch (err: any) {
        setError(err.message);
      }
    })();
  }, [setError]);

  const testTopaz = async () => {
    setTestingTopaz(true);
    setError(null);
    try {
      const topaz = await callStudioOp<UpscalerStatus["topaz"]>("test_topaz");
      setUpscale((current) => current && { ...current, topaz });
    } catch (err: any) {
      setError(err.message || t("settings.testError"));
    } finally {
      setTestingTopaz(false);
    }
  };

  const saveMotionWorkers = async (workers: number) => {
    setError(null);
    try {
      setMotionWorkers(await callStudioOp("set_motion_workers", { workers }));
    } catch (err: any) {
      setError(err.message);
    }
  };

  const topaz = upscale?.topaz;

  return (
    <div className="space-y-3">
      <h4 className="text-xs font-medium text-ink">{t("providers.onThisComputer")}</h4>
      {error && (
        <p role="alert" className="text-2xs text-fail">
          {error}
        </p>
      )}

      {topaz && (
        <div className={PANEL_CLASS}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Icon.sparkles size={14} strokeWidth={ICON_STROKE} className="text-ink" />
              <span className="text-xs font-medium text-ink">Topaz Video</span>
            </div>
            {testingTopaz ? (
              <span className="text-2xs text-warn animate-pulse">{t("settings.testing")}</span>
            ) : !topaz.installed ? (
              <span className="text-2xs text-fail">{t("settings.topazNotInstalled")}</span>
            ) : topaz.last_test?.status === "passed" ? (
              <span className={`text-2xs ${isStaleCheck(topaz.last_test.checked_at) ? "text-ink-dim" : "text-health"}`}>
                {isStaleCheck(topaz.last_test.checked_at) ? "" : `${t("settings.topazReady")} · `}
                {t("settings.checked", { age: formatAge(new Date(topaz.last_test.checked_at)) })}
              </span>
            ) : topaz.last_test?.status === "failed" ? (
              <span className="text-2xs text-fail" title={topaz.last_test.error ?? undefined}>
                {t("settings.failed")} · {t("settings.checked", { age: formatAge(new Date(topaz.last_test.checked_at)) })}
              </span>
            ) : (
              <span className="text-2xs text-warn">{t("settings.notTested")}</span>
            )}
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-2xs">
            <dt className="text-ink-dim">{t("settings.topazProteus")}</dt>
            <dd className={topaz.proteus ? "text-ink" : "text-fail"}>
              {topaz.proteus ? t("settings.topazDownloaded") : t("settings.topazMissing")}
            </dd>
            <dt className="text-ink-dim">{t("settings.topazStarlight")}</dt>
            <dd className={topaz.starlight ? "text-ink" : "text-ink-dim"}>
              {topaz.starlight ? t("settings.topazDownloaded") : t("settings.topazStarlightMissing")}
            </dd>
            <dt className="text-ink-dim">{t("settings.topazApp")}</dt>
            <dd className="text-ink">
              {topaz.app_open === null ? t("settings.topazUnknown") : topaz.app_open ? t("settings.topazOpen") : t("settings.topazClosed")}
            </dd>
          </dl>
          <button type="button" onClick={testTopaz} disabled={testingTopaz || !topaz.installed} className={BUTTON_CLASS}>
            {testingTopaz ? t("settings.testing") : t("settings.topazTest")}
          </button>
          {topaz.last_test?.status === "failed" && topaz.last_test.error && <ErrorDetails error={topaz.last_test.error} />}
        </div>
      )}

      {motionWorkers && (
        <div className={PANEL_CLASS}>
          <label className="flex items-center justify-between gap-3 text-xs text-ink">
            {t("settings.motionWorkers")}
            <IntegerInput
              min={1}
              max={motionWorkers.max}
              value={motionWorkers.workers}
              onChange={(count) => {
                if (count !== null) void saveMotionWorkers(count);
              }}
              className={NUMBER_INPUT_CLASS}
            />
          </label>
        </div>
      )}
    </div>
  );
}
