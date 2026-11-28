"use client";

import React from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { useT } from "@/src/i18n";

export type MainNavTab = "canvas" | "script" | "audio" | "images" | "videos" | "scenes" | "assembly" | "characters" | "locations" | "objects";

export interface SceneSummary {
  id: string;
  name: string;
  shotCount: number;
}

interface NavigationRailProps {
  activeTab: MainNavTab;
  setActiveTab: (tab: MainNavTab) => void;
  imageCount: number;
  videoCount: number;
  audioCount?: number;
  scenes: SceneSummary[];
  characterCount: number;
  locationCount: number;
  objectCount: number;
}

function Count({ n }: { n: number }) {
  if (n === 0) return null;
  return (
    <span className="hidden lg:inline font-mono text-2xs px-2 py-0.5 rounded-full bg-surface-2 text-ink-dim">{n}</span>
  );
}

export function NavigationRail({
  activeTab,
  setActiveTab,
  imageCount,
  videoCount,
  audioCount = 0,
  scenes,
  characterCount,
  locationCount,
  objectCount,
}: NavigationRailProps) {
  const t = useT();
  return (
    <nav aria-label={t("nav.workspace")} className="w-16 lg:w-52 border-r border-hairline bg-surface-1 flex flex-col justify-between py-5 px-2 lg:px-3 flex-none select-none">
      <div className="space-y-4">
        {/* Media Group: Audio, Images, Videos */}
        <div className="space-y-1">
          <div className="hidden lg:block px-3 pb-1 text-2xs uppercase tracking-wider text-ink-faint">
            {t("nav.media")}
          </div>

          <button
            onClick={() => setActiveTab("audio")}
            aria-label={t("nav.audio")}
            title={t("nav.audio")}
            aria-current={activeTab === "audio" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "audio"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.audio size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.audio")}</span>
            </div>
            <Count n={audioCount} />
          </button>

          <button
            onClick={() => setActiveTab("images")}
            aria-label={t("nav.images")}
            title={t("nav.images")}
            aria-current={activeTab === "images" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "images"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.image size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.images")}</span>
            </div>
            <Count n={imageCount} />
          </button>

          <button
            onClick={() => setActiveTab("videos")}
            aria-label={t("nav.videos")}
            title={t("nav.videos")}
            aria-current={activeTab === "videos" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "videos"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.video size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.videos")}</span>
            </div>
            <Count n={videoCount} />
          </button>
        </div>

        {/* References Group */}
        <div className="space-y-1 pt-1 border-t border-hairline">
          <div className="hidden lg:block px-3 pb-1 pt-2 text-2xs uppercase tracking-wider text-ink-faint">
            {t("nav.references")}
          </div>

          <button
            onClick={() => setActiveTab("characters")}
            aria-label={t("nav.characters")}
            title={t("nav.characters")}
            aria-current={activeTab === "characters" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "characters"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.face size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.characters")}</span>
            </div>
            <Count n={characterCount} />
          </button>

          <button
            onClick={() => setActiveTab("locations")}
            aria-label={t("nav.locations")}
            title={t("nav.locations")}
            aria-current={activeTab === "locations" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "locations"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.location size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.locations")}</span>
            </div>
            <Count n={locationCount} />
          </button>

          <button
            onClick={() => setActiveTab("objects")}
            aria-label={t("nav.objects")}
            title={t("nav.objects")}
            aria-current={activeTab === "objects" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "objects"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.object size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.objects")}</span>
            </div>
            <Count n={objectCount} />
          </button>
        </div>

        {/* Story Production */}
        <div className="space-y-1 pt-1 border-t border-hairline">
          <div className="hidden lg:block px-3 pb-1 pt-2 text-2xs uppercase tracking-wider text-ink-faint">
            {t("nav.production")}
          </div>

          <button onClick={() => setActiveTab("canvas")} aria-label={t("nav.canvas")} title={t("nav.canvas")}
            aria-current={activeTab === "canvas" ? "page" : undefined}
            className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-block text-xs transition-all ${activeTab === "canvas" ? "bg-surface-2 text-ink font-medium" : "text-ink-dim hover:text-ink hover:bg-surface-2/60"}`}>
            <Icon.canvas size={15} strokeWidth={ICON_STROKE} />
            <span className="hidden lg:inline">{t("nav.canvas")}</span>
          </button>

          <button onClick={() => setActiveTab("script")} aria-label={t("nav.script")} title={t("nav.script")}
            aria-current={activeTab === "script" ? "page" : undefined}
            className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-block text-xs transition-all ${activeTab === "script" ? "bg-surface-2 text-ink font-medium" : "text-ink-dim hover:text-ink hover:bg-surface-2/60"}`}>
            <Icon.edit size={15} strokeWidth={ICON_STROKE} />
            <span className="hidden lg:inline">{t("nav.script")}</span>
          </button>

          <button
            onClick={() => setActiveTab("scenes")}
            aria-label={t("nav.scenes")}
            title={t("nav.scenes")}
            aria-current={activeTab === "scenes" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "scenes"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.scenes size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.scenes")}</span>
            </div>
            <Count n={scenes.length} />
          </button>

          <button
            onClick={() => setActiveTab("assembly")}
            aria-label={t("nav.assembly")}
            title={t("nav.assembly")}
            aria-current={activeTab === "assembly" ? "page" : undefined}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-block text-xs transition-all ${
              activeTab === "assembly"
                ? "bg-surface-2 text-ink font-medium"
                : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Icon.layers size={15} strokeWidth={ICON_STROKE} />
              <span className="hidden lg:inline">{t("nav.assembly")}</span>
            </div>
          </button>


        </div>
      </div>
    </nav>
  );
}
