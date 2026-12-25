"use client";

import React, { useState, useEffect, useRef } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import type { ProjectVideoGeneration } from "@/src/server/project/media-library";
import { ActionError } from "../ui/ActionError";
import { mediaGrid } from "../ui/frame";
import { MediaPager, useLibraryPage, useStepBackFromEmptyPage } from "../ui/MediaPager";
import { FileDropOverlay } from "../ui/FileDrop";
import { FilterTabs } from "../ui/FilterTabs";
import { HeaderAction } from "../ui/HeaderAction";
import { SearchField, matchesQuery } from "../ui/SearchField";
import { MediaCard } from "../ui/MediaCard";
import { MediaLightbox } from "../ui/MediaLightbox";
import { mediaMenu, type MediaMenuItem } from "../ui/media-menu";
import { stackAround, stackBadge, StackFrame, stackHistory } from "../ui/MediaStack";
import { formatTakeIdentifier } from "../ui/identifiers";
import { UnifiedMediaPickerModal } from "../ui/UnifiedMediaPickerModal";
import { BulkActionBar, BulkConfirmModal, BulkModeToggle, useBulkSelection, useConfirmDelete } from "../ui/bulkSelection";
import { useActiveJobs } from "../ui/queue-state";
import { callOp } from "../ui/ops";
import { GeneratingCard } from "../ui/GeneratingCard";
import { TakeCompare, type CompareTake } from "../ui/TakeCompare";
import { ShotDetails } from "./ShotDetails";
import type { ContextClip } from "../ui/ContextPlayer";
import { useMediaActions } from "../ui/useMediaActions";
import { useMediaPage } from "../ui/useMediaPage";
import { useMediaUpload } from "../ui/useMediaUpload";
import { useDebounced } from "../ui/useDebounced";
import { mediaRequestUrl, mediaThumbRequestUrl } from "@/src/media/media-url";
import type { ImageReuseOptions } from "../assets/image-reuse";
import { useMediaName } from "@/components/ui/media-names";
import { chainMembersFor, searchTakeChains, stackFileIds, type AssociatedTarget } from "./take-chains";
import { ShotAudio, useShotAudio } from "./videos/ShotAudio";
import { ShotCrumb } from "./videos/ShotCrumb";
import { ShotStoryboards, useShotStoryboards } from "./videos/ShotStoryboards";
import { useT, useTx } from "@/src/i18n";

export type VideosFilter = "all" | "unassigned" | "shots" | "storyboards" | "videos" | "audio";

interface VideosViewProps {
  projectId: string;
  /** The page's heading: its section's tabs. */
  heading?: React.ReactNode;
  aspectRatio?: "16:9" | "9:16" | string;
  onRetryShot?: (shotId: string) => void;
  /** Which tab of a shot folder is showing, so the generator can match it. */
  onFilterChange?: (filter: VideosFilter) => void;
  focusShotId?: string | null;
  focusShot?: any | null;
  /** The shot's storyboard folder; its images show beside the takes. */
  storyboardFolderId?: string | null;
  /** Reuse Prompt on a storyboard card, as in Images. */
  onReuseImagePrompt?: (options: ImageReuseOptions) => void;
  /** Reuse on an audio card: open the shot's generator with this clip in its Audio slot. */
  onReuseAudio?: (audio: { id: string; name: string; file_path: string }) => void;
  onClearFocusShot?: () => void;
  folderTitle?: string;
  onRefresh: () => void;
  /** Increments when a job finishes or queue data updates */
  refreshTrigger?: number;
  onTriggerGenerator?: (options?: { shotId?: string }) => void;
  onCreateAudio?: (options: {
    kind: "music" | "sfx";
    shotId?: string;
    sourceTake?: { id: string; name: string; duration_s?: number | null; url?: string; filePath?: string; thumbUrl?: string | null };
  }) => void;
  /** The current takes of the shots before and after in the film, for playing a take in context. */
  contextBefore?: ContextClip | null;
  contextAfter?: ContextClip | null;
  /** Step to the shot before or after in the film; null where there is none. */
  onPrevShot?: (() => void) | null;
  onNextShot?: (() => void) | null;
  onNavigateAssociated?: (target: AssociatedTarget) => void;
}

export function VideosView({
  projectId,
  heading,
  aspectRatio = "16:9",
  onRetryShot,
  onFilterChange,
  focusShotId,
  focusShot,
  storyboardFolderId,
  onReuseImagePrompt,
  onReuseAudio,
  onClearFocusShot,
  folderTitle,
  onRefresh,
  refreshTrigger,
  onTriggerGenerator,
  onCreateAudio,
  contextBefore,
  contextAfter,
  onPrevShot,
  onNextShot,
  onNavigateAssociated,
}: VideosViewProps) {
  const t = useT();
  const confirmDelete = useConfirmDelete();
  const mediaName = useMediaName();
  const tx = useTx();
  const [hoveredChainId, setHoveredChainId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const storyboards = useShotStoryboards(projectId, storyboardFolderId, refreshTrigger);
  const { audios, setAudios, loadAudios } = useShotAudio(projectId, focusShotId, refreshTrigger, setActionError);
  const [filter, setFilter] = useState<VideosFilter>("all");
  useEffect(() => {
    onFilterChange?.(filter);
  }, [filter]); // eslint-disable-line react-hooks/exhaustive-deps
  const [query, setQuery] = useState("");
  // The grid filters what it has as you type; the server is asked once the typing pauses.
  const searched = useDebounced(query);
  // The library shows one numbered page at a time; a new filter, search or card size starts at the first.
  const library = useLibraryPage(`${projectId}|${filter}|${searched}`);
  const { density, setDensity, pageSize, page, gridScroll, showPage } = library;
  const mediaPage = useMediaPage<ProjectVideoGeneration>(
    `/api/projects/${projectId}/videos?${focusShotId ? `shotId=${focusShotId}` : `limit=${pageSize}&offset=${page * pageSize}&filter=${filter === "shots" ? "assigned" : filter === "unassigned" ? "unassigned" : "all"}&q=${encodeURIComponent(searched)}`}`,
    "videos",
  );
  const { data: videos, setData: setVideos, loading, load: loadVideos } = mediaPage;
  // A page emptied by deletes steps back to the last page that still has items.
  useStepBackFromEmptyPage(library, focusShotId ? null : mediaPage.total);
  const selection = useBulkSelection();
  const [showBulkTrashModal, setShowBulkTrashModal] = useState(false);
  const [trashingBulk, setTrashingBulk] = useState(false);
  const [selectedVideo, setSelectedVideo] = useState<ProjectVideoGeneration | null>(null);
  const [comparing, setComparing] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [showPickerModal, setShowPickerModal] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);

  const handleGenerateClick = () => {
    if (filter === "audio" && onCreateAudio) {
      onCreateAudio({ kind: "sfx", shotId: focusShotId ?? undefined });
    } else if (focusShotId && onRetryShot) {
      onRetryShot(focusShotId);
    } else if (onTriggerGenerator) {
      onTriggerGenerator(focusShotId ? { shotId: focusShotId } : undefined);
    }
  };

  const handleAssignVideo = async (mediaId: string) => {
    if (!focusShotId) return;
    setPickerError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/shots/${focusShotId}/takes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ media_id: mediaId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const msg = data.error || t("videos.assignFailed");
        setPickerError(msg);
        throw new Error(msg);
      }
      setShowPickerModal(false);
      await loadVideos(false);
      onRefresh();
    } catch (err: any) {
      console.error("Failed to assign video take:", err);
      setPickerError(err?.message || t("common.serverUnreachable"));
      throw err;
    }
  };

  useEffect(() => {
    // A shot opens on its takes when it has one, else on its storyboards.
    setFilter(focusShotId ? (focusShot?.current_take ? "videos" : "storyboards") : "all");
    setQuery("");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the filter is set when a shot opens, not again when its take changes.
  }, [focusShotId]);

  useEffect(() => {
    loadVideos(true);
  }, [loadVideos, refreshTrigger]);

  /** Continue shot: a new shot after this one, opening on this take's last frame. Nothing renders. */
  const handleContinueShot = async (video: ProjectVideoGeneration) => {
    setContinuing(true);
    setActionError(null);
    try {
      await callOp(projectId, "continue_shot", { take_id: video.id });
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("videos.continueFailed"));
    } finally {
      setContinuing(false);
    }
  };

  const reload = async () => {
    await loadVideos(false);
    await loadAudios();
  };
  const actions = useMediaActions({
    projectId,
    drop: (ids) => {
      const gone = new Set(ids);
      setVideos((items) => items.filter((item) => !gone.has(item.id)));
      setAudios((items) => items.filter((item) => !gone.has(item.id)));
      setSelectedVideo((item) => (item && gone.has(item.id) ? null : item));
      selection.forget(ids);
    },
    patch: (id, fields) => {
      setVideos((items) => items.map((item) => (item.id === id ? { ...item, ...fields } : item)));
      setAudios((items) => items.map((item) => (item.id === id ? { ...item, ...fields } : item)));
      setSelectedVideo((item) => (item?.id === id ? { ...item, ...fields } : item));
    },
    reload,
    onRefresh,
    setNotice: setActionError,
  });

  const handleDelete = (ids: string[]) => actions.trash(ids, t(ids.length === 1 ? "videos.trashFailed" : "videos.bulkTrashFailed"));
  const askDelete = (ids: string[]) => confirmDelete.ask(() => handleDelete(ids), ids.length);
  const handleRemove = (ids: string[]) =>
    actions.unassign(ids, t(ids.length === 1 ? "videos.removeFailed" : "videos.removeSelectedFailed"));

  const handleSetFavorite = async (video: ProjectVideoGeneration, favorite: boolean) => {
    setActionError(null);
    // A shot's favorite take is its pinned take; any other video is a favorite.
    if (!video.shot_id) {
      if (await actions.favorite(video.id, favorite, t("videos.favoriteFailed"))) await loadVideos(false);
      return;
    }
    try {
      await callOp(projectId, "pin_take", { shot_id: video.shot_id, take_id: favorite ? video.id : null });
      onRefresh();
      await loadVideos(false);
    } catch (err: any) {
      setActionError(err?.message || t("videos.favoriteFailed"));
    }
  };

  const { uploading, handleUpload, dragging, dropProps } = useMediaUpload({
    projectId,
    focusShotId,
    onRefresh,
    setError: setActionError,
    onUploaded: async (counts) => {
      if (counts.video > 0) await loadVideos(false);
      if (counts.audio > 0) await loadAudios();
    },
  });

  const handleBulkTrash = async () => {
    setTrashingBulk(true);
    setShowBulkTrashModal(false);
    selection.clear();
    await handleDelete(pickedFiles);
    setTrashingBulk(false);
  };

  const { activeJobs, cancelJob } = useActiveJobs(projectId);

  const focusedVideos = focusShotId ? videos.filter((v) => v.shot_id === focusShotId) : videos;
  const focusedAudios = focusShotId ? audios.filter((a) => a.shot_id === focusShotId) : [];
  const showStoryboards = Boolean(focusShotId) && (filter === "all" || filter === "storyboards") && storyboards.boards.length > 0;

  const generatingVideos = activeJobs.filter((job) => {
    if (job.type !== "video_generate" && !job.type.startsWith("video_")) return false;
    if (filter === "audio" || filter === "storyboards") return false;
    if (focusShotId) {
      return job.shotId === focusShotId;
    }
    // Work in progress heads the first page, where finished takes land.
    if (page > 0) {
      return false;
    }
    if (filter === "unassigned") {
      return !job.shotId;
    }
    if (filter === "shots") {
      return !!job.shotId;
    }
    return true;
  });

  const visibleGeneratingVideos = generatingVideos.filter((job) =>
    matchesQuery(query, job.prompt, t("library.generating"), t("library.queued")),
  );

  const filteredVideos = focusedVideos.filter((v) => {
    if (focusShotId) {
      if (filter === "audio" || filter === "storyboards") return false;
      return true;
    }
    if (filter === "shots") return !!v.shot_id;
    if (filter === "unassigned") return !v.shot_id;
    return true;
  });

  const matchesSearch = (v: ProjectVideoGeneration) =>
    matchesQuery(
      query,
      v.name,
      v.shot_description,
      v.scene_name,
      v.shot_action,
      formatTakeIdentifier(v),
      v.shot_order_index !== null && v.shot_order_index !== undefined ? t("media.shotNumber", { shot: v.shot_order_index + 1 }) : null,
    );
  // What the grid, the lightbox and Compare list: one entry per take, its versions inside it.
  const videoStacks = searchTakeChains(filteredVideos, matchesSearch);

  const visibleAudios = focusedAudios.filter((a) => {
    if (filter === "videos" || filter === "storyboards") return false;
    return matchesQuery(query, a.name, a.shot_description, a.scene_name, a.shot_action, a.original_filename);
  });

  // What Bulk mode ticks: a take's whole stack by its chain, a speech clip by itself.
  const pickableIds = [...videoStacks.map((entry) => entry.chainId), ...visibleAudios.map((audio) => audio.id)];
  const pickedFiles = stackFileIds(filteredVideos, selection.selectedIds);
  // The shot's current take (pinned, else newest) is marked wherever its takes are listed.
  const currentTakeId: string | null = focusShot?.current_take?.id ?? null;
  const takeThumb = (vid: ProjectVideoGeneration) =>
    vid.thumb_path ? mediaRequestUrl(vid.thumb_path) : mediaThumbRequestUrl(vid.file_path);
  // Compare plays stacks by their front version; one stack picked alone plays its own versions instead.
  const pickedStacks = selection.active ? videoStacks.filter((entry) => selection.isSelected(entry.chainId)) : [];
  const comparedVersions = pickedStacks.length === 1 ? chainMembersFor(filteredVideos, pickedStacks[0].item.id) : [];
  const compareEntries = comparedVersions.length ? comparedVersions : videoStacks;
  const compareTakes: CompareTake[] = compareEntries.map(({ item: vid }) => ({
    id: vid.id,
    src: mediaRequestUrl(vid.file_path),
    thumb: takeThumb(vid),
    label: vid.name || formatTakeIdentifier(vid),
    reviewScore: vid.review_score,
    current: vid.id === currentTakeId,
    pinned: Boolean(vid.is_favorite || vid.is_selected),
  }));
  const canCompare = Boolean(focusShotId) && filter === "videos" && compareTakes.length >= 2;

  const handleTabChange = (newFilter: VideosFilter) => {
    setFilter(newFilter);
    selection.exit();
  };

  /** What both the card's menu and the lightbox offer for a take. */
  const takeActions = (vid: ProjectVideoGeneration): MediaMenuItem[] =>
    vid.shot_id && vid.prompt_mode !== "remove_bg"
      ? [
          {
            label: t("videos.continueShot"),
            icon: Icon.film,
            onClick: () => {
              setSelectedVideo(null);
              void handleContinueShot(vid);
            },
          },
        ]
      : [];
  const takeMenu = (vid: ProjectVideoGeneration, stack?: Parameters<typeof mediaMenu>[1]["stack"]) =>
    mediaMenu(t, {
      url: mediaRequestUrl(vid.file_path),
      blockedBy: vid.blocked_by,
      onRemove: focusShotId ? () => handleRemove([vid.id]) : undefined,
      onDelete: () => askDelete([vid.id]),
      stack,
    });

  return (
    <div className="flex flex-col h-full bg-bg relative" {...dropProps}>
      {/* Drag & Drop Visual Overlay */}
      {dragging && (
        <FileDropOverlay title={focusShotId ? t("videos.dropToShot") : t("library.dropToUpload")} hint={t("videos.autoSorted")} />
      )}

      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="video/mp4,video/webm,video/quicktime,video/*"
        onChange={handleUpload}
        className="hidden"
      />
      <input ref={audioFileInputRef} type="file" accept=".mp3,.wav,.m4a,.flac" onChange={handleUpload} className="hidden" />

      {/* Header bar: one row. A long folder name gives way first; it wraps only in a window too narrow for its controls. */}
      <div
        className={`flex flex-wrap items-center justify-between gap-3 p-4 md:px-6 border-b border-hairline bg-surface-1/40 flex-none ${focusShotId ? (selection.active ? "xl:flex-nowrap" : "lg:flex-nowrap") : ""}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex min-w-0 items-center gap-2">
            {focusShotId && onClearFocusShot ? (
              <ShotCrumb title={folderTitle} onBack={onClearFocusShot} onPrev={onPrevShot} onNext={onNextShot} />
            ) : (
              heading
            )}
            {focusShotId && focusShot && <ShotDetails key={focusShot.id} projectId={projectId} shot={focusShot} onSaved={onRefresh} />}
          </div>

          {/* Filter tabs */}
          {focusShotId ? (
            // A shot folder shows one kind of its media at a time, in making order.
            <FilterTabs<VideosFilter>
              tabs={[
                { value: "storyboards", label: t("videos.tab.storyboard") },
                { value: "audio", label: t("videos.tab.audio") },
                { value: "videos", label: t("videos.title") },
              ]}
              value={filter}
              onChange={handleTabChange}
            />
          ) : (
            <FilterTabs<VideosFilter>
              tabs={[
                { value: "all", label: t("videos.tab.all") },
                { value: "shots", label: t("videos.tab.shots") },
                { value: "unassigned", label: t("videos.tab.unassigned") },
              ]}
              value={filter}
              onChange={handleTabChange}
            />
          )}
        </div>

        {/* Right side: Search, then the actions */}
        <div className="ml-auto flex flex-none items-center gap-2">
          <SearchField value={query} onChange={setQuery} placeholder={t("videos.search")} className="relative w-44" />

          {canCompare && (
            <HeaderAction icon={Icon.compare} label={t("compare.button")} title={t("compare.open")} onClick={() => setComparing(true)} />
          )}

          {pickableIds.length > 0 && <BulkModeToggle selection={selection} visibleIds={pickableIds} />}

          {focusShotId && filter === "videos" && (
            <HeaderAction
              icon={Icon.plus}
              label={t("common.add")}
              onClick={() => {
                setPickerError(null);
                setShowPickerModal(true);
              }}
            />
          )}

          {!(focusShotId && filter === "storyboards") && (
            <HeaderAction
              icon={uploading ? Icon.spinner : Icon.upload}
              label={uploading ? t("library.uploading") : t("library.upload")}
              busy={uploading}
              onClick={() => (focusShotId && filter === "audio" ? audioFileInputRef : fileInputRef).current?.click()}
            />
          )}
        </div>
      </div>

      {!focusShotId && mediaPage.total !== null && mediaPage.total > 0 && (
        <MediaPager page={page} pageSize={pageSize} total={mediaPage.total} onPage={showPage} density={density} onDensity={setDensity} />
      )}
      <div ref={gridScroll} className="flex-1 overflow-y-auto p-4 md:p-6 pb-40">
        {mediaPage.error && (
          <div role="alert" className="mb-4 text-fail text-xs">
            {mediaPage.error}{" "}
            <button onClick={() => loadVideos(true)} className="underline">
              {t("library.retry")}
            </button>
          </div>
        )}
        <ActionError message={actionError} onClose={() => setActionError(null)} />

        {continuing && (
          <div className="mb-4 p-3 rounded-block bg-surface-2 border border-hairline text-ink text-xs flex items-center gap-2">
            <Icon.spinner size={14} className="animate-spin text-accent" />
            <span>{t("videos.continuing")}</span>
          </div>
        )}

        <div>
          {/* Main Grid Area */}
          <div className="min-w-0">
            {loading && focusedVideos.length === 0 && focusedAudios.length === 0 ? (
              <div className="flex items-center justify-center h-48 text-xs text-ink-faint">{t("videos.loadingMedia")}</div>
            ) : focusShotId && filter === "storyboards" && storyboards.boards.length === 0 ? (
              <p className="py-16 text-center text-sm text-ink-dim">{t("videos.noStoryboard")}</p>
            ) : focusShotId && filter === "audio" && focusedAudios.length === 0 ? (
              <p className="py-16 text-center text-sm text-ink-dim">{t("videos.noAudio")}</p>
            ) : (focusShotId ? filter === "videos" : true) &&
              focusedVideos.length === 0 &&
              visibleGeneratingVideos.length === 0 &&
              (focusShotId || focusedAudios.length === 0) ? (
              <div className="py-16 text-center flex flex-col items-center justify-center space-y-4">
                <div className="w-12 h-12 rounded-full bg-surface-2 border border-hairline flex items-center justify-center text-ink-faint">
                  <Icon.video size={20} strokeWidth={ICON_STROKE} />
                </div>
                <div>
                  <p className="text-sm font-medium text-ink">{t("videos.noVideos")}</p>
                </div>
                <div className="flex items-center flex-wrap gap-2.5 pt-2">
                  {focusShotId && (
                    <button
                      type="button"
                      onClick={() => {
                        setPickerError(null);
                        setShowPickerModal(true);
                      }}
                      className="px-4 py-2 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink border border-hairline transition-colors flex items-center gap-2 cursor-pointer"
                    >
                      <Icon.plus size={13} strokeWidth={ICON_STROKE} />
                      <span>{t("common.add")}</span>
                    </button>
                  )}
                  {(onTriggerGenerator || (focusShotId && onRetryShot)) && (
                    <button
                      type="button"
                      onClick={handleGenerateClick}
                      className="px-4 py-2 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink border border-hairline transition-colors flex items-center gap-2 cursor-pointer"
                    >
                      <Icon.generate size={13} strokeWidth={ICON_STROKE} className="text-accent" />
                      <span>{t("common.generate")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-4 py-2 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink border border-hairline transition-colors flex items-center gap-2 cursor-pointer"
                  >
                    <Icon.upload size={13} strokeWidth={ICON_STROKE} />
                    <span>{t("library.upload")}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-8">
                {showStoryboards && (
                  <ShotStoryboards
                    projectId={projectId}
                    aspectRatio={aspectRatio}
                    {...storyboards}
                    onRefresh={onRefresh}
                    onReusePrompt={onReuseImagePrompt}
                    onNavigateAssociated={onNavigateAssociated}
                    setNotice={setActionError}
                  />
                )}

                {/* Section 1: Video Takes */}
                {(videoStacks.length > 0 || visibleGeneratingVideos.length > 0) && (
                  <div>
                    <div className={mediaGrid(aspectRatio, focusShotId ? "large" : density)}>
                      {visibleGeneratingVideos.map((job) => (
                        <GeneratingCard key={job.id} job={job} aspectRatio={aspectRatio} onCancel={cancelJob} />
                      ))}
                      {videoStacks.map((entry) => {
                        const { item: vid, chainId, chainSize } = entry;
                        return (
                          <StackFrame key={vid.id} entry={entry} hovered={hoveredChainId} onHover={setHoveredChainId}>
                            {(ringClass) => (
                              <MediaCard
                                aspectRatio={aspectRatio}
                                videoSrc={mediaRequestUrl(vid.file_path)}
                                thumbSrc={vid.thumb_path ? mediaRequestUrl(vid.thumb_path, vid.modified_ms ?? vid.created_at) : null}
                                badge={stackBadge(entry, t)}
                                reviewScore={vid.review_score}
                                cornerBadge={focusShotId && vid.id === currentTakeId ? t("videos.current") : null}
                                isSelected={Boolean(focusShotId) && vid.id === currentTakeId}
                                isFavorite={Boolean(vid.is_favorite || vid.is_selected)}
                                onToggleFavorite={(fav) => handleSetFavorite(vid, fav)}
                                title={mediaName(vid.name)}
                                onReusePrompt={vid.shot_id && onRetryShot ? () => onRetryShot(vid.shot_id!) : undefined}
                                selectable={selection.active}
                                isChecked={selection.isSelected(chainId)}
                                onToggleCheck={() => selection.toggle(chainId)}
                                onClick={selection.active ? () => selection.toggle(chainId) : () => setSelectedVideo(vid)}
                                menuItems={[
                                  ...(onCreateAudio
                                    ? [
                                        {
                                          label: t("videos.generateSound"),
                                          icon: Icon.audio,
                                          onClick: () =>
                                            onCreateAudio({
                                              kind: "sfx",
                                              shotId: vid.shot_id ?? undefined,
                                              sourceTake: {
                                                id: vid.id,
                                                name: vid.name || t("videos.take"),
                                                duration_s: vid.duration_s,
                                                url: mediaRequestUrl(vid.file_path),
                                                filePath: vid.file_path,
                                                thumbUrl: mediaThumbRequestUrl(vid.file_path),
                                              },
                                            }),
                                        },
                                      ]
                                    : []),
                                  ...takeActions(vid),
                                  ...takeMenu(vid, {
                                    count: chainSize,
                                    onDelete: () => askDelete(chainMembersFor(videos, vid.id).map((member) => member.item.id)),
                                  }),
                                ]}
                                className={ringClass}
                              />
                            )}
                          </StackFrame>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Section 2: the shot's audio */}
                {focusShotId && visibleAudios.length > 0 && (
                  <ShotAudio
                    projectId={projectId}
                    aspectRatio={aspectRatio}
                    audios={visibleAudios}
                    selection={selection}
                    onRename={(audio, name) => actions.rename(audio, name, t("audioView.renameFailed"))}
                    onToggleFavorite={(audio, favorite) => void actions.favorite(audio.id, favorite, t("images.favoriteFailed"))}
                    onRemove={(id) => void handleRemove([id])}
                    onDelete={(id) => askDelete([id])}
                    onReuse={onReuseAudio}
                  />
                )}
              </div>
            )}

            {loading && (focusedVideos.length > 0 || focusedAudios.length > 0) && (
              <p role="status" className="mt-4 text-center text-2xs text-ink-faint">
                {t("videos.updating")}
              </p>
            )}

            {selection.active && pickableIds.length > 0 && (
              <BulkActionBar
                selection={selection}
                visibleCount={pickableIds.length}
                noun={t("videos.noun")}
                pluralNoun={t("videos.nouns")}
                actionLabel={t("library.deleteSelected")}
                busy={trashingBulk}
                onAct={() => setShowBulkTrashModal(true)}
                secondaryAction={
                  focusShotId
                    ? {
                        label: t("images.removeSelected"),
                        icon: Icon.remove,
                        onClick: () => {
                          selection.clear();
                          void handleRemove(pickedFiles);
                        },
                      }
                    : undefined
                }
              />
            )}
          </div>
        </div>
      </div>

      {/* Video Player Lightbox */}
      {selectedVideo &&
        (() => {
          const videoUrl = mediaRequestUrl(selectedVideo.file_path);
          const identifier = formatTakeIdentifier(selectedVideo);
          const { versions, versionIds, chainId: openChainId, previous, next } = stackAround(videoStacks, videos, selectedVideo.id);
          const promptOf = (vid: ProjectVideoGeneration) => vid.prompt_override || vid.shot_description || vid.shot_action || null;
          const show = (id: string) => {
            const target = videos.find((vid) => vid.id === id);
            if (target) setSelectedVideo(target);
          };

          return (
            <MediaLightbox
              isOpen
              onClose={() => setSelectedVideo(null)}
              title={selectedVideo.name}
              videoSrc={videoUrl}
              projectId={projectId}
              mediaId={selectedVideo.id}
              onPrev={previous && (() => setSelectedVideo(previous))}
              onNext={next && (() => setSelectedVideo(next))}
              history={stackHistory(
                versions,
                (item) => ({
                  title: item.name || formatTakeIdentifier(item),
                  thumb: takeThumb(item),
                  prompt: promptOf(item),
                  created_at: item.created_at,
                  isCurrent: Boolean(focusShotId) && item.id === currentTakeId,
                  isFavorite: Boolean(item.is_favorite || item.is_selected),
                }),
                t,
              )}
              onSelectHistory={show}
              onDeleteStack={versions.length > 1 ? () => askDelete(versionIds) : undefined}
              onNavigateAssociated={onNavigateAssociated}
              isFavorite={Boolean(selectedVideo.is_favorite || selectedVideo.is_selected)}
              info={{
                filename: selectedVideo.original_filename || selectedVideo.file_path.split("/").pop() || selectedVideo.name,
                created_at: selectedVideo.created_at,
                duration_s: selectedVideo.duration_s,
                width: selectedVideo.width,
                height: selectedVideo.height,
                source: selectedVideo.shot_id ? t("videos.generatedTake") : t("videos.uploadedVideo"),
                prompt: promptOf(selectedVideo),
                label: identifier,
              }}
              onRename={async (name) => {
                await actions.rename(selectedVideo, name, t("videos.renameFailed"));
              }}
              strip={videoStacks.map(({ item: vid, chainId }) => ({
                id: chainId === openChainId ? selectedVideo.id : vid.id,
                thumb: takeThumb(vid),
                label: vid.name || formatTakeIdentifier(vid),
                current: Boolean(focusShotId) && vid.id === currentTakeId,
                reviewScore: vid.review_score,
              }))}
              onStripPick={show}
              context={
                selectedVideo.shot_id && (contextBefore || contextAfter)
                  ? { take: { src: videoUrl, label: selectedVideo.name || identifier }, before: contextBefore, after: contextAfter }
                  : null
              }
              onToggleFavorite={(fav) => {
                handleSetFavorite(selectedVideo, fav);
                setSelectedVideo({ ...selectedVideo, is_favorite: fav, is_selected: fav });
              }}
              onReusePrompt={
                selectedVideo.shot_id && onRetryShot
                  ? () => {
                      setSelectedVideo(null);
                      onRetryShot(selectedVideo.shot_id!);
                    }
                  : undefined
              }
              actions={[...takeActions(selectedVideo), ...takeMenu(selectedVideo)]}
            />
          );
        })()}

      {comparing && canCompare && (
        <TakeCompare
          takes={compareTakes}
          initialIds={(comparedVersions.length ? comparedVersions : pickedStacks).map((entry) => entry.item.id)}
          onClose={() => setComparing(false)}
          onPin={(id, pinned) => {
            const vid = filteredVideos.find((item) => item.id === id);
            if (vid) void handleSetFavorite(vid, pinned);
          }}
        />
      )}

      {confirmDelete.modal}
      {showBulkTrashModal && (
        <BulkConfirmModal
          title={t("videos.bulkTitle")}
          body={tx(
            pickedFiles.length > selection.selectedIds.size
              ? "library.bulkBodyVersions"
              : pickedFiles.length === 1
                ? "videos.bulkBody_one"
                : "videos.bulkBody_other",
            { count: <strong>{pickedFiles.length}</strong> },
          )}
          confirmLabel={t("library.deleteSelected")}
          busyLabel={t("common.deleting")}
          busy={trashingBulk}
          count={pickedFiles.length}
          onCancel={() => setShowBulkTrashModal(false)}
          onConfirm={handleBulkTrash}
        />
      )}

      {showPickerModal && focusShotId && (
        <UnifiedMediaPickerModal
          isOpen={showPickerModal}
          onClose={() => setShowPickerModal(false)}
          projectId={projectId}
          projectName={folderTitle}
          title={t("videos.addTakeTo", { name: folderTitle || t("videos.shot") })}
          allowedKinds={["video"]}
          unassignedOnly={true}
          actionLabel={t("common.add")}
          error={pickerError}
          onAdd={async (items) => {
            if (items.length > 0) {
              await handleAssignVideo(items[0].id);
            }
          }}
        />
      )}
    </div>
  );
}
