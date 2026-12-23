"use client";

import React, { useEffect, useRef } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { useT, type MessageKey } from "@/src/i18n";

export type MainNavTab = "script" | "audio" | "images" | "videos" | "scenes" | "assembly" | "characters" | "locations" | "objects";

interface Section {
  key: MessageKey;
  icon: React.ElementType;
  tabs: MainNavTab[];
}

/** The rail's entries, in the order a film is made. One that holds several tabs switches between them on its page (`SectionTabs`). */
export const SECTIONS: Section[] = [
  { key: "nav.script", icon: Icon.edit, tabs: ["script"] },
  { key: "nav.scenes", icon: Icon.scenes, tabs: ["scenes"] },
  { key: "nav.cast", icon: Icon.face, tabs: ["characters", "locations", "objects"] },
  { key: "nav.assembly", icon: Icon.layers, tabs: ["assembly"] },
  { key: "nav.library", icon: Icon.assets, tabs: ["videos", "images", "audio"] },
];

const TAB_KEYS = {
  characters: "nav.characters",
  locations: "nav.locations",
  objects: "nav.objects",
  videos: "nav.videos",
  images: "nav.images",
  audio: "nav.audio",
} satisfies Partial<Record<MainNavTab, MessageKey>>;

const sectionOf = (tab: MainNavTab) => SECTIONS.find((section) => section.tabs.includes(tab))!;

export function NavigationRail({
  activeTab,
  onSelect,
}: {
  activeTab: MainNavTab;
  /** Open a tab; the one already open returns to its first page. */
  onSelect: (tab: MainNavTab) => void;
}) {
  const t = useT();
  // A section opens on the tab last seen in it.
  const last = useRef(new Map<Section, MainNavTab>());
  useEffect(() => {
    last.current.set(sectionOf(activeTab), activeTab);
  }, [activeTab]);
  return (
    <nav
      aria-label={t("nav.workspace")}
      className="w-16 lg:w-44 border-r border-hairline bg-surface-1 flex flex-col gap-1 py-5 px-2 lg:px-3 flex-none select-none"
    >
      {SECTIONS.map((section) => {
        const active = section === sectionOf(activeTab);
        return (
          <button
            key={section.key}
            type="button"
            aria-label={t(section.key)}
            title={t(section.key)}
            aria-current={active ? "page" : undefined}
            onClick={() => onSelect(active ? activeTab : (last.current.get(section) ?? section.tabs[0]))}
            className={`flex w-full items-center justify-center gap-2.5 whitespace-nowrap rounded-block px-3 py-2.5 text-xs transition-all lg:justify-start ${
              active ? "bg-surface-2 text-ink font-medium" : "text-ink-dim hover:text-ink hover:bg-surface-2/60"
            }`}
          >
            <section.icon size={15} strokeWidth={ICON_STROKE} className="flex-none" />
            <span className="hidden lg:inline">{t(section.key)}</span>
          </button>
        );
      })}
    </nav>
  );
}

/** A page's heading where its section holds several tabs: each by name with what it holds, the open one lit. */
export function SectionTabs({
  activeTab,
  counts,
  onSelect,
}: {
  activeTab: MainNavTab;
  counts: Partial<Record<MainNavTab, number>>;
  onSelect: (tab: MainNavTab) => void;
}) {
  const t = useT();
  const section = sectionOf(activeTab);
  return (
    <nav aria-label={t(section.key)} className="flex flex-none items-baseline gap-4 whitespace-nowrap">
      {section.tabs.map((tab) => {
        const active = tab === activeTab;
        const name = t(TAB_KEYS[tab as keyof typeof TAB_KEYS]);
        const button = (
          <button
            key={tab}
            type="button"
            aria-label={name}
            aria-current={active ? "page" : undefined}
            onClick={() => onSelect(tab)}
            className={`inline-flex items-baseline gap-1.5 text-base font-light transition-colors ${active ? "text-ink" : "text-ink-faint hover:text-ink"}`}
          >
            {name}
            {!!counts[tab] && <span className="font-mono text-2xs text-ink-dim">{counts[tab]}</span>}
          </button>
        );
        return active ? (
          <h1 key={tab} className="contents">
            {button}
          </h1>
        ) : (
          button
        );
      })}
    </nav>
  );
}
