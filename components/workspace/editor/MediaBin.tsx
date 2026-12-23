"use client";

import React, { useEffect, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { SearchField } from "../../ui/SearchField";
import { useDebounced } from "../../ui/useDebounced";
import { MediaPager, useScopedPage } from "../../ui/MediaPager";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { DRAG_TYPE, type DraggedMedia } from "./TimelinePanel";
import { MotionBin, type MotionItem } from "./MotionBin";
import { useMediaName } from "@/components/ui/media-names";
import { useT, type MessageKey } from "@/src/i18n";

/*
  The project's media, to put into the cut: drag a file onto a track, or
  click + to add it at the playhead (takes and stills to the picture, audio
  as a cue). Motion and Captions are tabs of their own. Lists come from the same library routes the media views use,
  searched on the server.
*/

type Tab = "takes" | "stills" | "audio" | "motion" | "captions";
const TAB_KEYS: Record<Tab, MessageKey> = {
  takes: "bin.takes",
  stills: "bin.stills",
  audio: "bin.audio",
  motion: "bin.motion",
  captions: "bin.captions",
};
const AUDIO_KIND_KEYS: Record<string, MessageKey> = {
  speech: "audioKind.speech",
  voice: "audioKind.voice",
  music: "audioKind.music",
  sfx: "audioKind.sfx",
};
/** Rows on one page of the bin: the most a library route answers at once. */
const BIN_PAGE = 100;
interface Entry {
  path: string;
  name: string;
  thumb: string | null;
  duration_s: number | null;
  kind: DraggedMedia["kind"];
  audio_kind?: string;
}

const toProjectPath = (projectId: string, filePath: string) => {
  const prefix = `/project-media/${projectId}/`;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
};

export function MediaBin({
  projectId,
  onAdd,
  onMotion,
  captions,
}: {
  projectId: string;
  onAdd: (media: DraggedMedia) => void;
  onMotion: (item: MotionItem, values: Record<string, string>, photo?: string) => Promise<void>;
  /** The Captions tab: the cut's subtitle file. */
  captions: React.ReactNode;
}) {
  const t = useT();
  const mediaName = useMediaName();
  const [tab, setTab] = useState<Tab>("takes");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const searched = useDebounced(query.trim());
  const [page, setPage] = useScopedPage(`${projectId}|${tab}|${searched}`);
  const [total, setTotal] = useState<number | null>(null);

  // Another tab is another list; a new search keeps the current one until its answer arrives.
  useEffect(() => {
    setEntries(null);
    setTotal(null);
  }, [projectId, tab]);

  useEffect(() => {
    if (tab === "motion" || tab === "captions") return;
    let live = true;
    setError(null);
    // Numbered pages, as in the libraries: a project's few hundred takes are a few pages, none left out.
    const q = `&limit=${BIN_PAGE}&offset=${page * BIN_PAGE}${searched ? `&q=${encodeURIComponent(searched)}` : ""}`;
    const url =
      tab === "takes"
        ? `/api/projects/${projectId}/videos?filter=all${q}`
        : tab === "stills"
          ? `/api/projects/${projectId}/images?filter=all${q}`
          : `/api/projects/${projectId}/audio?filter=all${q}`;
    void fetch(url)
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || t("bin.listFailed"));
        const rows: any[] = body.videos ?? body.images ?? body.audio ?? [];
        const list: Entry[] = rows.map((row) => {
          let audioKind: string | undefined;
          try {
            audioKind = JSON.parse(row.prompt_json || "{}").audio_kind;
          } catch {
            /* imported audio has no record */
          }
          return {
            path: toProjectPath(projectId, String(row.file_path)),
            name: row.name || String(row.file_path).split("/").pop(),
            thumb:
              tab === "takes"
                ? row.thumb_path
                  ? mediaRequestUrl(row.thumb_path)
                  : mediaThumbRequestUrl(row.file_path)
                : tab === "stills"
                  ? stillPreviewUrl(row.file_path)
                  : null,
            duration_s: typeof row.duration_s === "number" ? row.duration_s : null,
            kind: tab === "takes" ? "video" : tab === "stills" ? "image" : "audio",
            audio_kind: audioKind,
          };
        });
        if (live) {
          setEntries(list);
          setTotal(typeof body.total === "number" ? body.total : null);
        }
      })
      .catch((err) => {
        if (live) setError(err?.message || t("bin.listFailed"));
      });
    return () => {
      live = false;
    };
  }, [projectId, tab, searched, page, t]);

  const media = (entry: Entry): DraggedMedia => ({
    path: entry.path,
    kind: entry.kind,
    duration_s: entry.duration_s,
    audio_kind: entry.audio_kind,
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-none items-center gap-0.5 border-b border-hairline px-1.5 py-1.5">
        {(["takes", "stills", "audio", "motion", "captions"] as const).map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => setTab(name)}
            aria-pressed={tab === name}
            className={`flex-1 rounded-full px-1 py-0.5 text-xs cursor-pointer ${tab === name ? "bg-surface-2 text-ink font-medium" : "text-ink-dim hover:text-ink"}`}
          >
            {t(TAB_KEYS[name])}
          </button>
        ))}
      </div>
      {tab === "motion" ? (
        <div className="min-h-0 flex-1">
          <MotionBin projectId={projectId} onAdd={onMotion} />
        </div>
      ) : tab === "captions" ? (
        <div className="min-h-0 flex-1">{captions}</div>
      ) : (
        <>
          <div className="flex-none p-2">
            <SearchField value={query} onChange={setQuery} placeholder={t("bin.search")} />
          </div>
          {total !== null && total > BIN_PAGE && <MediaPager page={page} pageSize={BIN_PAGE} total={total} onPage={setPage} compact />}
          <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
            {error && (
              <p role="alert" className="p-2 text-2xs text-fail">
                {error}
              </p>
            )}
            {!entries && !error && <p className="p-2 text-2xs text-ink-faint">{t("common.loading")}</p>}
            {entries?.length === 0 && <p className="p-2 text-2xs text-ink-faint">{t("bin.empty")}</p>}
            {/* Takes and stills are found by their picture; a sound, by its name. */}
            <ul className={tab === "audio" ? "" : "grid grid-cols-2 gap-1.5 px-1"}>
              {entries?.map((entry) => {
                const add = (
                  <button
                    type="button"
                    aria-label={t("bin.addAtPlayhead", { name: mediaName(entry.name) })}
                    onClick={() => onAdd(media(entry))}
                    className={`flex-none rounded-full p-1 opacity-0 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 cursor-pointer ${entry.thumb ? "absolute right-1 top-1 bg-scrim/80 text-white hover:bg-scrim" : "text-ink-faint hover:bg-surface-1 hover:text-ink"}`}
                  >
                    <Icon.plus size={13} strokeWidth={ICON_STROKE} />
                  </button>
                );
                const drag = {
                  draggable: true,
                  onDragStart: (event: React.DragEvent) => {
                    event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(media(entry)));
                    event.dataTransfer.effectAllowed = "copy";
                  },
                };
                const seconds = entry.duration_s ? t("bin.seconds", { seconds: entry.duration_s.toFixed(1) }) : "";
                return entry.thumb ? (
                  <li key={entry.path} {...drag} title={entry.path} className="group min-w-0 cursor-grab">
                    <div className="relative aspect-video overflow-hidden rounded-md bg-surface-2">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={entry.thumb} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover" />
                      {seconds && (
                        <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 font-mono text-2xs text-white">{seconds}</span>
                      )}
                      {add}
                    </div>
                    <p className="mt-0.5 truncate text-2xs text-ink-dim">{mediaName(entry.name)}</p>
                  </li>
                ) : (
                  <li
                    key={entry.path}
                    {...drag}
                    title={entry.path}
                    className="group flex cursor-grab items-center gap-2 rounded-md px-1.5 py-1 hover:bg-surface-2"
                  >
                    <Icon.audio size={14} strokeWidth={ICON_STROKE} className="flex-none text-ink-faint" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs text-ink">{mediaName(entry.name)}</p>
                      <p className="truncate text-2xs text-ink-faint">
                        {[
                          seconds,
                          entry.audio_kind
                            ? AUDIO_KIND_KEYS[entry.audio_kind]
                              ? t(AUDIO_KIND_KEYS[entry.audio_kind])
                              : entry.audio_kind
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    {add}
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
