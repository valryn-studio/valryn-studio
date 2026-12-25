"use client";
import { useMediaPage } from "../ui/useMediaPage";
import { useDebounced } from "../ui/useDebounced";

import React, { useState, useEffect, useRef } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import type { ProjectAudioGeneration } from "@/src/server/project/media-library";
import { mediaGrid } from "../ui/frame";
import { MediaPager, useLibraryPage, useStepBackFromEmptyPage } from "../ui/MediaPager";
import { ActionError } from "../ui/ActionError";
import { FileDropOverlay } from "../ui/FileDrop";
import { FilterTabs } from "../ui/FilterTabs";
import { mediaMenu } from "../ui/media-menu";
import { useMediaActions } from "../ui/useMediaActions";
import { useMediaUpload } from "../ui/useMediaUpload";
import { HeaderAction } from "../ui/HeaderAction";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { MediaCard, type MediaCardMenuItem } from "../ui/MediaCard";
import { MediaLightbox } from "../ui/MediaLightbox";
import { formatTakeIdentifier } from "../ui/identifiers";
import { BulkActionBar, BulkConfirmModal, BulkModeToggle, useBulkSelection, useConfirmDelete } from "../ui/bulkSelection";
import { callOp } from "../ui/ops";
import { mediaRequestUrl } from "@/src/media/media-url";
import { audioReuseOptions, type AudioReuseOptions } from "./audio-reuse";
import { useMediaName } from "@/components/ui/media-names";
import { useT, useTx, type MessageKey } from "@/src/i18n";

/**
 * One tab group, as in Images: every track, one kind (the `audioKind` values the
 * audio route filters on), or everything not yet in a folder.
 */
type AudioTab = "" | "speech" | "voice" | "music" | "sfx" | "unassigned";
const AUDIO_KIND_TABS: Array<{ value: Exclude<AudioTab, "unassigned">; label: MessageKey }> = [
  { value: "", label: "audioView.all" },
  { value: "speech", label: "audioKind.speech" },
  { value: "voice", label: "audioView.voices" },
  { value: "music", label: "audioKind.music" },
  { value: "sfx", label: "audioKind.sfx" },
];

interface AudioViewProps {
  projectId: string;
  /** The page's heading: its section's tabs. */
  heading?: React.ReactNode;
  onRefresh: () => void;
  /** Increments when a job finishes or queue data updates */
  refreshTrigger?: number;
  /** Reuse Prompt: open the Create bar with this clip's prompt and settings. */
  onReusePrompt?: (options: AudioReuseOptions) => void;
}

export function AudioView({ projectId, heading, onRefresh, refreshTrigger, onReusePrompt }: AudioViewProps) {
  const t = useT();
  const confirmDelete = useConfirmDelete();
  const mediaName = useMediaName();
  const tx = useTx();
  const [tab, setTab] = useState<AudioTab>("");
  const filter = tab === "unassigned" ? "unassigned" : "all";
  const audioKind = tab === "unassigned" ? "" : tab;
  const [query, setQuery] = useState("");
  const selection = useBulkSelection();
  const [showBulkTrashModal, setShowBulkTrashModal] = useState(false);
  const [trashingBulk, setTrashingBulk] = useState(false);
  const [selectedAudio, setSelectedAudio] = useState<ProjectAudioGeneration | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // The grid filters what it has as you type; the server is asked once the typing pauses.
  const searched = useDebounced(query);
  // Numbered pages at the card size chosen for every library, as in Images and Videos.
  const library = useLibraryPage(`${projectId}|${tab}|${searched}`);
  const { density, setDensity, pageSize, page, gridScroll, showPage } = library;
  const mediaPage = useMediaPage<ProjectAudioGeneration>(
    `/api/projects/${projectId}/audio?limit=${pageSize}&offset=${page * pageSize}&filter=${filter}&audioKind=${audioKind}&q=${encodeURIComponent(searched)}`,
    "audio",
  );
  const { data: audioList, setData: setAudioList, loading, load: loadAudio } = mediaPage;
  // Deleting the last tracks of the last page steps back to the page before.
  useStepBackFromEmptyPage(library, mediaPage.total);

  useEffect(() => {
    loadAudio();
  }, [loadAudio, refreshTrigger]);

  // Every audio card draws the same waveform, so the badge tells them apart: the kind, then the length.
  const audioBadge = (track: ProjectAudioGeneration) => {
    const kind = track.audio_kind && track.audio_kind !== "other" ? t(`audioKind.${track.audio_kind}` as MessageKey) : null;
    const length = typeof track.duration_s === "number" ? t("bin.seconds", { seconds: track.duration_s.toFixed(1) }) : null;
    return [kind, length].filter(Boolean).join(" · ") || null;
  };

  const reuseHandler = (audio: ProjectAudioGeneration) => {
    const options = onReusePrompt ? audioReuseOptions(audio) : null;
    return options ? () => onReusePrompt!(options) : undefined;
  };

  const actions = useMediaActions({
    projectId,
    patch: (id, fields) => {
      setAudioList((items) => items.map((item) => (item.id === id ? { ...item, ...fields } : item)));
      setSelectedAudio((item) => (item?.id === id ? { ...item, ...fields } : item));
    },
    reload: () => loadAudio(false),
    onRefresh,
    setNotice: setActionError,
  });

  const handleRenameAudio = async (audio: ProjectAudioGeneration, name: string) => {
    if (await actions.rename(audio, name, t("audioView.renameFailed"))) onRefresh();
  };

  const handleToggleFavorite = (audio: ProjectAudioGeneration, favorite: boolean) =>
    actions.favorite(audio.id, favorite, t("audioView.favoriteFailed"));

  const handleTrashAudio = async (audio: ProjectAudioGeneration) => {
    if (await actions.trash([audio.id], t("audioView.trashFailed"))) setSelectedAudio(null);
  };

  const handleRemoveAudio = (audio: ProjectAudioGeneration) => actions.unassign([audio.id], t("audioView.removeFailed"));

  const handleAddToCut = async (audio: ProjectAudioGeneration) => {
    try {
      await callOp(projectId, "assign_cut_audio", { media_ids: [audio.id] });
      await loadAudio(false);
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("audioView.addToCutFailed"));
    }
  };

  const handleBulkTrash = async () => {
    setTrashingBulk(true);
    if (await actions.trash([...selection.selectedIds], t("audioView.bulkTrashFailed"))) {
      selection.exit();
      setShowBulkTrashModal(false);
    }
    setTrashingBulk(false);
  };

  const { uploading, handleUpload, dragging, dropProps } = useMediaUpload({
    projectId,
    onRefresh,
    setError: setActionError,
    onUploaded: async (counts) => {
      if (counts.audio > 0) await loadAudio(false);
    },
  });
  const handleUploadClick = () => fileInputRef.current?.click();

  const filteredAudio = audioList.filter((track) => {
    const assigned = !!(track.shot_id || track.asset_id || track.scene_id || track.in_cut || track.voice_of?.length);
    if (filter === "unassigned" && assigned) return false;
    return matchesQuery(query, track.name, track.shot_action, track.shot_description, track.scene_name, track.original_filename);
  });

  return (
    <div className="flex flex-col h-full bg-bg relative" {...dropProps}>
      {/* Drag & Drop Visual Overlay */}
      {dragging && <FileDropOverlay title={t("library.dropToUpload")} hint={t("library.autoSorted")} />}

      {/* Header bar: one row. A long folder name gives way first; a library wraps only where its filters cannot fit. */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 md:px-6 border-b border-hairline bg-surface-1/40 flex-none">
        <div className="flex min-w-0 items-center gap-3">
          {heading}

          {/* Filter tabs */}
          <FilterTabs
            label={t("audioView.filter")}
            tabs={[
              ...AUDIO_KIND_TABS.map((option) => ({ ...option, label: t(option.label) })),
              { value: "unassigned" as const, label: t("audioView.unassigned") },
            ]}
            value={tab}
            onChange={(next) => {
              setTab(next);
              selection.exit();
            }}
          />
        </div>

        {/* Right side: Search, Upload, and Bulk actions */}
        <div className="ml-auto flex flex-none items-center gap-2">
          <SearchField value={query} onChange={setQuery} placeholder={t("audioView.search")} className="relative w-44" />

          {filteredAudio.length > 0 && <BulkModeToggle selection={selection} visibleIds={filteredAudio.map((a) => a.id)} />}

          <HeaderAction
            icon={uploading ? Icon.spinner : Icon.upload}
            label={uploading ? t("library.uploading") : t("library.upload")}
            busy={uploading}
            onClick={handleUploadClick}
          />

          <input ref={fileInputRef} type="file" accept=".mp3,.wav,.m4a,.flac" className="hidden" onChange={handleUpload} />
        </div>
      </div>

      {mediaPage.error && (
        <div role="alert" className="p-3 text-fail text-xs">
          {mediaPage.error}{" "}
          <button className="underline" onClick={() => loadAudio(true)}>
            {t("library.retry")}
          </button>
        </div>
      )}
      {mediaPage.total !== null && mediaPage.total > 0 && (
        <MediaPager page={page} pageSize={pageSize} total={mediaPage.total} onPage={showPage} density={density} onDensity={setDensity} />
      )}
      <ActionError message={actionError} onClose={() => setActionError(null)} className="mx-6 mt-4" />

      {/* Main Grid View */}
      <div ref={gridScroll} className="flex-1 overflow-y-auto p-4 md:p-6">
        {loading && audioList.length === 0 ? (
          <div className="flex items-center justify-center h-48 text-ink-faint text-xs gap-2">
            <Icon.spinner size={16} className="animate-spin" />
            <span>{t("audioView.loading")}</span>
          </div>
        ) : filteredAudio.length === 0 ? (
          query ? (
            <NoSearchResults query={query} noun={t("audioView.nouns")} />
          ) : (
            <div className="flex flex-col items-center justify-center h-64 text-center border border-dashed border-hairline rounded-block bg-surface-1/20 p-8 space-y-3">
              <div className="w-12 h-12 rounded-full bg-surface-2 flex items-center justify-center text-ink-faint">
                <Icon.audio size={24} strokeWidth={ICON_STROKE} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-medium text-ink">{t("audioView.empty")}</h3>
                <p className="text-xs text-ink-dim max-w-sm">{t("audioView.emptyHint")}</p>
              </div>
              <button
                type="button"
                onClick={handleUploadClick}
                className="mt-2 flex items-center gap-2 px-4 py-2 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 transition-all shadow-sm"
              >
                <Icon.upload size={14} />
                <span>{t("audioView.uploadAudio")}</span>
              </button>
            </div>
          )
        ) : (
          <div className={mediaGrid(undefined, density)}>
            {filteredAudio.map((track) => {
              const audioUrl = mediaRequestUrl(track.file_path);

              const isFav = Boolean(track.is_favorite);
              const menuItems: MediaCardMenuItem[] = [
                ...(track.can_add_to_cut
                  ? [{ label: t("audioView.addToCut"), icon: Icon.audio, onClick: () => handleAddToCut(track) }]
                  : []),
                ...(track.shot_id || track.asset_id || track.scene_id || track.in_cut
                  ? [{ label: t("library.removeFromFolder"), icon: Icon.close, onClick: () => handleRemoveAudio(track) }]
                  : []),
                ...mediaMenu(t, {
                  url: audioUrl,
                  filename: track.original_filename || track.file_path.split("/").pop() || track.name,
                  onDelete: () => confirmDelete.ask(() => handleTrashAudio(track)),
                }),
              ];

              return (
                <MediaCard
                  key={track.id}
                  audioSrc={audioUrl}
                  title={mediaName(track.name)}
                  badge={audioBadge(track)}
                  isFavorite={isFav}
                  onToggleFavorite={(fav) => handleToggleFavorite(track, fav)}
                  onReusePrompt={reuseHandler(track)}
                  menuItems={menuItems}
                  onClick={() => setSelectedAudio(track)}
                  selectable={selection.active}
                  isChecked={selection.isSelected(track.id)}
                  onToggleCheck={() => selection.toggle(track.id)}
                />
              );
            })}
          </div>
        )}
        {loading && audioList.length > 0 && (
          <p role="status" className="mt-4 text-center text-2xs text-ink-faint">
            {t("audioView.updating")}
          </p>
        )}

        {/* Bulk Action Bar */}
        {selection.active && filteredAudio.length > 0 && (
          <BulkActionBar
            selection={selection}
            visibleCount={filteredAudio.length}
            noun={t("audioView.noun")}
            pluralNoun={t("audioView.nouns")}
            actionLabel={t("library.deleteSelected")}
            busy={trashingBulk}
            onAct={() => setShowBulkTrashModal(true)}
          />
        )}
      </div>

      {confirmDelete.modal}
      {showBulkTrashModal && (
        <BulkConfirmModal
          title={t("audioView.bulkTitle")}
          body={tx(selection.selectedIds.size === 1 ? "audioView.bulkBody_one" : "audioView.bulkBody_other", {
            count: <strong>{selection.selectedIds.size}</strong>,
          })}
          confirmLabel={t("library.deleteSelected")}
          busyLabel={t("common.deleting")}
          busy={trashingBulk}
          count={selection.selectedIds.size}
          onCancel={() => setShowBulkTrashModal(false)}
          onConfirm={handleBulkTrash}
        />
      )}

      {/* Audio Playback & Details Lightbox */}
      {selectedAudio &&
        (() => {
          const isLightboxFav = Boolean(selectedAudio.is_favorite);
          const position = filteredAudio.findIndex((track) => track.id === selectedAudio.id);
          return (
            <MediaLightbox
              isOpen={Boolean(selectedAudio)}
              onClose={() => setSelectedAudio(null)}
              title={selectedAudio.name}
              audioSrc={mediaRequestUrl(selectedAudio.file_path)}
              projectId={projectId}
              mediaId={selectedAudio.id}
              onPrev={position > 0 ? () => setSelectedAudio(filteredAudio[position - 1]) : null}
              onNext={position >= 0 && position < filteredAudio.length - 1 ? () => setSelectedAudio(filteredAudio[position + 1]) : null}
              isFavorite={isLightboxFav}
              info={{
                filename: selectedAudio.original_filename || selectedAudio.file_path.split("/").pop() || selectedAudio.name,
                created_at: selectedAudio.created_at,
                duration_s: selectedAudio.duration_s,
                source: selectedAudio.shot_id ? t("audioView.shotAudio") : t("audioView.audioUpload"),
                prompt: selectedAudio.shot_description || selectedAudio.shot_action || null,
                label: formatTakeIdentifier(selectedAudio),
              }}
              onRename={(newName) => handleRenameAudio(selectedAudio, newName)}
              onReusePrompt={(() => {
                const reuse = reuseHandler(selectedAudio);
                return reuse
                  ? () => {
                      setSelectedAudio(null);
                      reuse();
                    }
                  : undefined;
              })()}
              onToggleFavorite={(fav) => {
                handleToggleFavorite(selectedAudio, fav);
                setSelectedAudio({ ...selectedAudio, is_favorite: fav });
              }}
              actions={mediaMenu(t, {
                url: mediaRequestUrl(selectedAudio.file_path),
                filename: `${selectedAudio.name || "audio"}.m4a`,
                onDelete: () => confirmDelete.ask(() => handleTrashAudio(selectedAudio)),
              })}
            />
          );
        })()}
    </div>
  );
}
