"use client";
import { useMediaPage } from "../ui/useMediaPage";
import { useDebounced } from "../ui/useDebounced";

import React, { useState, useEffect, useRef } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import type { ProjectAudioGeneration } from "@/src/server/db/accessors/shots";
import { mediaGrid } from "../ui/frame";
import { MediaPager, useLibraryPage, useStepBackFromEmptyPage } from "../ui/MediaPager";
import { FileDropOverlay, useFileDrop } from "../ui/FileDrop";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { MediaCard, type MediaCardMenuItem } from "../ui/MediaCard";
import { MediaLightbox } from "../ui/MediaLightbox";
import { formatTakeIdentifier } from "../ui/identifiers";
import { BulkActionBar, BulkConfirmModal, BulkModeToggle, useBulkSelection, useConfirmDelete } from "../ui/bulkSelection";
import { useQueryClient } from "@tanstack/react-query";
import { uploadMediaFiles } from "../ui/media-upload";
import { checkedFetch } from "../ui/request";
import { callOp, trashMedia } from "../ui/ops";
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
  onRefresh: () => void;
  /** Increments when a job finishes or queue data updates */
  refreshTrigger?: number;
  /** Reuse Prompt: open the Create bar with this clip's prompt and settings. */
  onReusePrompt?: (options: AudioReuseOptions) => void;
}

export function AudioView({
  projectId,
  onRefresh,
  refreshTrigger,
  onReusePrompt,
}: AudioViewProps) {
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
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();

  // The grid filters what it has as you type; the server is asked once the typing pauses.
  const searched = useDebounced(query);
  // Numbered pages at the card size chosen for every library, as in Images and Videos.
  const library = useLibraryPage(`${projectId}|${tab}|${searched}`);
  const { density, setDensity, pageSize, page, gridScroll, showPage } = library;
  const mediaPage = useMediaPage<ProjectAudioGeneration>(`/api/projects/${projectId}/audio?limit=${pageSize}&offset=${page * pageSize}&filter=${filter}&audioKind=${audioKind}&q=${encodeURIComponent(searched)}`, "audio");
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

  const handleRenameAudio = async (audio: ProjectAudioGeneration, newName: string) => {
    if (!newName.trim() || newName.trim() === audio.name) return;
    try {
      const res = await checkedFetch(`/api/projects/${projectId}/audio`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: audio.id, name: newName.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      setAudioList((prev) => prev.map((item) => (item.id === audio.id ? { ...item, name: data.name } : item)));
      setSelectedAudio((current) => (current?.id === audio.id ? { ...current, name: data.name } : current));
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("audioView.renameFailed"));
    }
  };

  const handleToggleFavorite = async (audio: ProjectAudioGeneration, favorite: boolean) => {
    try {
      await callOp(projectId, "set_favorite", { media_id: audio.id, favorite: favorite });
      setAudioList((items) => items.map((item) => (item.id === audio.id ? { ...item, is_favorite: favorite } : item)));
      setSelectedAudio((item) => (item?.id === audio.id ? { ...item, is_favorite: favorite } : item));
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("audioView.favoriteFailed"));
    }
  };

  const handleTrashAudio = async (audio: ProjectAudioGeneration) => {
    try {
      // delete_media: a voice someone speaks in is refused, with the reason.
      const { reason } = await trashMedia(projectId, [audio.id]);
      if (reason) {
        setActionError(reason);
        return;
      }
      setSelectedAudio(null);
      await loadAudio(false);
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("audioView.trashFailed"));
    }
  };

  const handleRemoveAudio = async (audio: ProjectAudioGeneration) => {
    try {
      await checkedFetch(`/api/projects/${projectId}/audio`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unassign', mediaIds: [audio.id] }),
      });
      await loadAudio(false);
      onRefresh();
    } catch (err: any) { setActionError(err?.message || t("audioView.removeFailed")); }
  };

  const handleAddToCut = async (audio: ProjectAudioGeneration) => {
    try {
      await callOp(projectId, 'assign_cut_audio', { media_ids: [audio.id] });
      await loadAudio(false);
      onRefresh();
    } catch (err: any) { setActionError(err?.message || t("audioView.addToCutFailed")); }
  };

  const handleBulkTrash = async () => {
    const ids = Array.from(selection.selectedIds);
    if (!ids.length) return;
    setTrashingBulk(true);
    setActionError(null);
    try {
      const { deleted, refused, reason } = await trashMedia(projectId, ids);
      if (refused) {
        setActionError(t("library.partialTrash", { deleted, refused, reason: reason ?? "" }));
        await loadAudio(false);
        onRefresh();
      } else {
        selection.exit();
        setShowBulkTrashModal(false);
        await loadAudio(false);
        onRefresh();
      }
    } catch (err: any) {
      setActionError(err?.message || t("audioView.bulkTrashFailed"));
    } finally {
      setTrashingBulk(false);
    }
  };

  const handleUploadClick = () => {
    fileInputRef.current?.click();
  };

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    setActionError(null);

    try {
      const result = await uploadMediaFiles(files, {
        projectId,
      });

      if (result.failed.length > 0) {
        console.error("Some file uploads failed:", result.failed);
        setActionError(result.failed[0].error);
      }

      if (result.uploaded.length > 0) {
        onRefresh();
        queryClient.invalidateQueries({ queryKey: ["project-media"] });
        if (result.counts.audio > 0) {
          await loadAudio(false);
        }
      }
    } catch (err: any) {
      console.error("Failed to upload files:", err);
      setActionError(err?.message || t("library.uploadFailed"));
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const files = Array.from(e.target.files);
    await uploadFiles(files);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const { dragging, dropProps } = useFileDrop(uploadFiles);

  const filteredAudio = audioList.filter((track) => {
    const assigned = !!(track.shot_id || track.asset_id || track.scene_id || track.in_cut || track.voice_of?.length);
    if (filter === 'unassigned' && assigned) return false;
    return matchesQuery(
      query,
      track.name,
      track.shot_action,
      track.shot_description,
      track.scene_name,
      track.original_filename
    );
  });

  /*
    A kind tab's counts cover that kind only, so the Unassigned tab keeps the
    total from the last read across every kind (All or Unassigned itself).
  */
  const [unassignedCount, setUnassignedCount] = useState(0);
  useEffect(() => {
    if (audioKind === "") setUnassignedCount(mediaPage.counts.unassigned);
  }, [audioKind, mediaPage.counts.unassigned]);

  return (
    <div
      className="flex flex-col h-full bg-bg relative"
      {...dropProps}
    >
      {/* Drag & Drop Visual Overlay */}
      {dragging && <FileDropOverlay title={t("library.dropToUpload")} hint={t("library.autoSorted")} />}

      {/* Header bar */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3 p-4 md:px-6 border-b border-hairline bg-surface-1/40 flex-none">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Icon.audio size={18} strokeWidth={ICON_STROKE} className="text-accent" />
            <h1 className="whitespace-nowrap text-sm font-medium text-ink">{t("audioView.title")}</h1>
            <span className="text-2xs font-mono text-ink-faint px-2 py-0.5 rounded-full bg-surface-2">
              {mediaPage.counts.all}
            </span>
          </div>

          {/* Filter tabs */}
          <div role="group" aria-label={t("audioView.filter")} className="flex items-center gap-1 whitespace-nowrap bg-surface-2/60 p-0.5 rounded-block border border-hairline text-2xs">
            {[...AUDIO_KIND_TABS.map((option) => ({ ...option, label: t(option.label) })), { value: "unassigned" as const, label: t("audioView.unassignedCount", { count: unassignedCount }) }].map((option) => (
              <button
                key={option.value || "all"}
                type="button"
                aria-pressed={tab === option.value}
                onClick={() => {
                  setTab(option.value);
                  selection.exit();
                }}
                className={`px-2.5 py-1 rounded transition-colors ${
                  tab === option.value ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {/* Right side: Search, Upload, and Bulk actions */}
        <div className="flex items-center gap-2.5 whitespace-nowrap sm:ml-auto">
          <SearchField value={query} onChange={setQuery} placeholder={t("audioView.search")} />

          {filteredAudio.length > 0 && (
            <BulkModeToggle selection={selection} visibleIds={filteredAudio.map((a) => a.id)} />
          )}

          <button
            type="button"
            onClick={handleUploadClick}
            disabled={uploading}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all disabled:opacity-50"
          >
            {uploading ? (
              <Icon.spinner size={13} className="animate-spin" />
            ) : (
              <Icon.upload size={13} strokeWidth={ICON_STROKE} />
            )}
            <span>{uploading ? t("library.uploading") : t("library.upload")}</span>
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".mp3,.wav,.m4a,.flac"
            className="hidden"
            onChange={handleFileChange}
          />
        </div>
      </div>


      {mediaPage.error && <div role="alert" className="p-3 text-fail text-xs">{mediaPage.error} <button className="underline" onClick={() => loadAudio(true)}>{t("library.retry")}</button></div>}
      {mediaPage.total !== null && mediaPage.total > 0 && (
        <MediaPager page={page} pageSize={pageSize} total={mediaPage.total} onPage={showPage} density={density} onDensity={setDensity} />
      )}
      {actionError && (
        <div className="mx-6 mt-4 p-3 rounded-block bg-fail-soft border border-fail/20 text-fail text-xs flex items-center justify-between">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} aria-label={t("common.close")} className="text-fail hover:text-fail/80">
            <Icon.close size={14} />
          </button>
        </div>
      )}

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
                <p className="text-xs text-ink-dim max-w-sm">
                  {t("audioView.emptyHint")}
                </p>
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
                ...(track.can_add_to_cut ? [{ label: t("audioView.addToCut"), icon: Icon.audio, onClick: () => handleAddToCut(track) }] : []),
                ...(track.shot_id || track.asset_id || track.scene_id || track.in_cut ? [{ label: t("library.removeFromFolder"), icon: Icon.close, onClick: () => handleRemoveAudio(track) }] : []),
                {
                  label: t("library.download"),
                  icon: Icon.download,
                  href: audioUrl,
                  download: `${track.name || "audio"}.m4a`,
                },
                {
                  label: t("library.delete"),
                  icon: Icon.delete,
                  tone: "danger",
                  onClick: () => confirmDelete.ask(() => handleTrashAudio(track)),
                },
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
          <p role="status" className="mt-4 text-center text-2xs text-ink-faint">{t("audioView.updating")}</p>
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
          body={tx(selection.selectedIds.size === 1 ? "audioView.bulkBody_one" : "audioView.bulkBody_other", { count: <strong>{selection.selectedIds.size}</strong> })}
          confirmLabel={t("library.deleteSelected")}
          busyLabel={t("common.deleting")}
          busy={trashingBulk}
          count={selection.selectedIds.size}
          onCancel={() => setShowBulkTrashModal(false)}
          onConfirm={handleBulkTrash}
        />
      )}

      {/* Audio Playback & Details Lightbox */}
      {selectedAudio && (() => {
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
              return reuse ? () => { setSelectedAudio(null); reuse(); } : undefined;
            })()}
            onToggleFavorite={(fav) => {
              handleToggleFavorite(selectedAudio, fav);
              setSelectedAudio({ ...selectedAudio, is_favorite: fav });
            }}
            actions={[
              {
                label: t("library.download"),
                icon: Icon.download,
                href: mediaRequestUrl(selectedAudio.file_path),
                download: `${selectedAudio.name || "audio"}.m4a`,
              },
              {
                label: t("library.delete"),
                icon: Icon.delete,
                tone: "danger",
                onClick: () => { const track = selectedAudio; confirmDelete.ask(() => handleTrashAudio(track)); },
              },
            ]}
          />
        );
      })()}
    </div>
  );
}
