"use client";

import React, { useEffect, useState } from "react";
import { Dialog } from "../../ui/Dialog";
import { Chips } from "../../ui/Chips";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { SearchField } from "../../ui/SearchField";
import { useDebounced } from "../../ui/useDebounced";
import { callOp } from "../../ui/ops";
import { useT } from "@/src/i18n";
import type { MotionItem } from "./MotionBin";

/*
  The whole motion catalog, to see what is there: every item the install can
  render, as cards whose preview plays on hover, searched in English and
  narrowed by what an item does for a viewer (its job), its feel (profile) and
  its kind. Use hands a mountable item to the bin's add form; a piece to paste
  is shown for the film agent, which writes it into a composition.
*/

/** A catalog item's poster, its preview loop playing while the pointer is over it. */
export function MotionThumb({ item, className }: { item: Pick<MotionItem, "poster" | "preview">; className: string }) {
  const [hover, setHover] = useState(false);
  return (
    <span
      className={`relative block overflow-hidden bg-surface-2 ${className}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {item.poster && <img src={item.poster} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover" />}
      {hover && item.preview && (
        <video src={item.preview} muted loop autoPlay playsInline className="absolute inset-0 h-full w-full object-cover" />
      )}
    </span>
  );
}

interface Found {
  items: MotionItem[];
  matches: number;
  facets: { jobs: Record<string, number>; profiles: Record<string, number> };
}
type Kind = "all" | "block" | "component";
/** Chips per facet: the most common values among the matches. */
const FACET_CHIPS = 8;

export function MotionCatalog({
  projectId,
  onUse,
  onClose,
}: {
  projectId: string;
  onUse: (item: MotionItem) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [job, setJob] = useState<string | null>(null);
  const [profile, setProfile] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>("all");
  const [found, setFound] = useState<Found | null>(null);
  const [error, setError] = useState<string | null>(null);
  const searched = useDebounced(query.trim());

  useEffect(() => {
    let live = true;
    void callOp<Found>(projectId, "search_motion_catalog", {
      query: searched || undefined,
      job: job ?? undefined,
      profile: profile ?? undefined,
      type: kind === "all" ? undefined : kind,
      limit: 60,
    })
      .then((answer) => {
        if (live) {
          setFound(answer);
          setError(null);
        }
      })
      .catch((err) => {
        if (live) setError(err?.message || t("motion.catalogFailed"));
      });
    return () => {
      live = false;
    };
  }, [projectId, searched, job, profile, kind, t]);

  // A chosen value stays a chip even when the current matches no longer count it.
  const chips = (counts: Record<string, number> | undefined, chosen: string | null) => {
    const values = Object.keys(counts ?? {}).slice(0, FACET_CHIPS);
    return [
      { value: "", label: t("motion.any") },
      ...[...new Set([...(chosen ? [chosen] : []), ...values])].map((value) => ({ value, label: value })),
    ];
  };

  return (
    <Dialog
      label={t("motion.catalog")}
      onClose={onClose}
      closeOnScrim
      className="flex h-[min(860px,92vh)] w-[min(1180px,96vw)] flex-col gap-3 rounded-block border border-hairline bg-surface-1 p-5 shadow-2xl outline-none"
    >
      <div className="flex flex-none items-center gap-3">
        <h2 className="text-base font-medium text-ink">{t("motion.catalog")}</h2>
        <span className="text-2xs tabular-nums text-ink-faint">
          {found ? t("motion.shownOf", { shown: found.items.length, matches: found.matches }) : ""}
        </span>
        <div className="ml-auto w-72">
          <SearchField value={query} onChange={setQuery} placeholder={t("motion.search")} />
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="rounded-full p-1.5 text-ink-dim hover:bg-surface-2 hover:text-ink cursor-pointer"
        >
          <Icon.close size={15} strokeWidth={ICON_STROKE} />
        </button>
      </div>
      <div className="flex flex-none flex-col gap-1.5">
        <Chips
          label={t("motion.kind")}
          value={kind}
          onChange={setKind}
          options={[
            { value: "all", label: t("motion.kindAll") },
            { value: "block", label: t("motion.kindBlock") },
            { value: "component", label: t("motion.kindComponent") },
          ]}
        />
        <div className="flex items-start gap-2">
          <span className="w-12 flex-none pt-1 text-2xs text-ink-faint">{t("motion.purpose")}</span>
          <Chips
            label={t("motion.purpose")}
            value={job ?? ""}
            onChange={(value) => setJob(value || null)}
            options={chips(found?.facets.jobs, job)}
          />
        </div>
        <div className="flex items-start gap-2">
          <span className="w-12 flex-none pt-1 text-2xs text-ink-faint">{t("motion.feel")}</span>
          <Chips
            label={t("motion.feel")}
            value={profile ?? ""}
            onChange={(value) => setProfile(value || null)}
            options={chips(found?.facets.profiles, profile)}
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="flex-none text-2xs text-fail">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {found?.items.length === 0 && <p className="p-2 text-xs text-ink-faint">{t("motion.noMatch")}</p>}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
          {found?.items.map((item) => (
            <li key={item.name} className="flex flex-col gap-1.5">
              <MotionThumb item={item} className="aspect-video w-full rounded-lg" />
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-ink" title={item.title}>
                    {item.title}
                  </p>
                  <p className="truncate font-mono text-2xs text-ink-faint">
                    {[item.duration_s ? t("bin.seconds", { seconds: Math.round(item.duration_s * 10) / 10 }) : null, item.name]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                {item.mountable ? (
                  <button
                    type="button"
                    onClick={() => onUse(item)}
                    className="flex-none rounded-full bg-accent px-2.5 py-1 text-2xs font-medium text-bg hover:bg-accent-hover cursor-pointer"
                  >
                    {t("motion.use")}
                  </button>
                ) : (
                  <span className="flex-none pt-1 text-2xs text-ink-faint" title={t("motion.pasteHint")}>
                    {t("motion.pasteOnly")}
                  </span>
                )}
              </div>
              <p className="line-clamp-2 text-2xs text-ink-dim" title={item.description}>
                {item.description}
              </p>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
