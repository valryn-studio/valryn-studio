"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import type { ProjectVideoGeneration, ProjectAudioGeneration } from "@/src/server/db/accessors/shots";
import { mediaGrid } from "../ui/frame";
import { MediaPager, useLibraryPage, useStepBackFromEmptyPage } from "../ui/MediaPager";
import { FileDropOverlay, useFileDrop } from "../ui/FileDrop";
import { SearchField, matchesQuery } from "../ui/SearchField";
import { useSyncedForm } from "../ui/useSyncedForm";
import { MediaCard, type MediaCardMenuItem } from "../ui/MediaCard";
import { MediaLightbox, type MediaLightboxAction } from "../ui/MediaLightbox";
import { formatTakeIdentifier } from "../ui/identifiers";
import { UnifiedMediaPickerModal } from "../ui/UnifiedMediaPickerModal";
import { BulkActionBar, BulkConfirmModal, BulkModeToggle, useBulkSelection, useConfirmDelete } from "../ui/bulkSelection";
import { useActiveJobs } from "../ui/queue-state";
import { callOp, trashMedia } from "../ui/ops";
import { GeneratingCard } from "../ui/GeneratingCard";
import { TakeCompare, type CompareTake } from "../ui/TakeCompare";
import { SaveChangesButton } from "../ui/SaveChanges";
import type { ContextClip } from "../ui/ContextPlayer";
import { useQueryClient } from "@tanstack/react-query";
import { uploadMediaFiles } from "../ui/media-upload";

import { useMediaPage } from "../ui/useMediaPage";
import { useDebounced } from "../ui/useDebounced";
import { checkedFetch } from "../ui/request";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { CAMERA_FRAMING_OPTIONS, CAMERA_MOVEMENT_OPTIONS, framingLabel, movementLabel } from "@/src/media/roles";
import { imageReuseOptions, type ImageReuseOptions, type ReusableImage } from "../assets/image-reuse";
import { useMediaName } from "@/components/ui/media-names";
import { useT, useTx } from "@/src/i18n";

export const formatVideoIdentifier = formatTakeIdentifier;

export type VideosFilter = "all" | "unassigned" | "shots" | "storyboards" | "videos" | "audio";

interface VideosViewProps {
  projectId: string;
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
  onCreateAudio?: (options: { kind: 'music' | 'sfx'; shotId?: string; sourceTake?: { id: string; name: string; duration_s?: number | null; url?: string; filePath?: string; thumbUrl?: string | null } }) => void;
  /** The current takes of the shots before and after in the film, for playing a take in context. */
  contextBefore?: ContextClip | null;
  contextAfter?: ContextClip | null;
  /** Step to the shot before or after in the film; null where there is none. */
  onPrevShot?: (() => void) | null;
  onNextShot?: (() => void) | null;
}

export function VideosView({
  projectId,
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
}: VideosViewProps) {
  const t = useT();
  const confirmDelete = useConfirmDelete();
  const mediaName = useMediaName();
  const tx = useTx();
  const [audios, setAudios] = useState<ProjectAudioGeneration[]>([]);
  type ShotStoryboard = ReusableImage & { width: number | null; height: number | null; created_at: string; modified_ms?: number; is_favorite?: boolean; review_score?: number | null };
  const [shotStoryboards, setShotStoryboards] = useState<ShotStoryboard[]>([]);
  const [openStoryboard, setOpenStoryboard] = useState<ShotStoryboard | null>(null);
  const [storyboardReload, setStoryboardReload] = useState(0);
  // The same image calls Images makes: a storyboard is an ordinary image.
  const toggleStoryboardFavorite = async (image: ShotStoryboard, favorite: boolean) => {
    try {
      await callOp(projectId, "set_favorite", { media_id: image.id, favorite: favorite });
      setStoryboardReload((n) => n + 1);
    } catch (err: any) { setActionError(err?.message || t("images.favoriteFailed")); }
  };
  const deleteStoryboard = async (image: ShotStoryboard) => {
    try {
      const { reason } = await trashMedia(projectId, [image.id]);
      if (reason) setActionError(reason);
    } catch (err: any) { setActionError(err?.message || t("images.deleteFailed")); }
    setStoryboardReload((n) => n + 1);
    onRefresh();
  };
  useEffect(() => {
    if (!storyboardFolderId) {
      setShotStoryboards([]);
      return;
    }
    let live = true;
    fetch(`/api/projects/${projectId}/images?assetId=${encodeURIComponent(storyboardFolderId)}`)
      .then((res) => res.json())
      .then((data) => live && setShotStoryboards(Array.isArray(data?.images) ? data.images : []))
      .catch(() => live && setShotStoryboards([]));
    return () => {
      live = false;
    };
  }, [projectId, storyboardFolderId, refreshTrigger, storyboardReload]);
  const [filter, setFilter] = useState<VideosFilter>("all");
  useEffect(() => { onFilterChange?.(filter); }, [filter]); // eslint-disable-line react-hooks/exhaustive-deps
  const [query, setQuery] = useState("");
  // The grid filters what it has as you type; the server is asked once the typing pauses.
  const searched = useDebounced(query);
  // The library shows one numbered page at a time; a new filter, search or card size starts at the first.
  const library = useLibraryPage(`${projectId}|${filter}|${searched}`);
  const { density, setDensity, pageSize, page, gridScroll, showPage } = library;
  const mediaPage = useMediaPage<ProjectVideoGeneration>(`/api/projects/${projectId}/videos?${focusShotId ? `shotId=${focusShotId}` : `limit=${pageSize}&offset=${page * pageSize}&filter=${filter === "shots" ? "assigned" : filter === "unassigned" ? "unassigned" : "all"}&q=${encodeURIComponent(searched)}`}`, "videos");
  const { data: videos, setData: setVideos, loading, load: loadVideos } = mediaPage;
  // A page emptied by deletes steps back to the last page that still has items.
  useStepBackFromEmptyPage(library, focusShotId ? null : mediaPage.total);
  const audioScope = useRef("");
  audioScope.current = `${projectId}:${focusShotId || ""}`;
  const audioRequest = useRef(0);
  const selection = useBulkSelection();
  const [showBulkTrashModal, setShowBulkTrashModal] = useState(false);
  const [trashingBulk, setTrashingBulk] = useState(false);
  const [selectedVideo, setSelectedVideo] = useState<ProjectVideoGeneration | null>(null);
  const [comparing, setComparing] = useState(false);
  const [selectedAudio, setSelectedAudio] = useState<ProjectAudioGeneration | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [showPickerModal, setShowPickerModal] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [editShotName, setEditShotName] = useState("");
  const [editShotDescription, setEditShotDescription] = useState("");
  const [editSpeaker, setEditSpeaker] = useState("");
  const [editLine, setEditLine] = useState("");
  const [editShotFraming, setEditShotFraming] = useState("Medium");
  const [editShotMovement, setEditShotMovement] = useState("Static");
  const [savingShot, setSavingShot] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();

  // The shot's fields as saved, which the form starts from and is compared against.
  const savedShot = focusShot ? {
    name: focusShot.intent?.name || focusShot.description || "",
    description: focusShot.intent?.action || focusShot.description || "",
    speaker: focusShot.intent?.dialogue?.[0]?.speaker || "",
    line: focusShot.intent?.dialogue?.[0]?.text || "",
    framing: CAMERA_FRAMING_OPTIONS.find((value) => value.toLowerCase() === String(focusShot.intent?.shot_size || "medium").toLowerCase().replace(/_/g, "-")) || "Medium",
    movement: CAMERA_MOVEMENT_OPTIONS.find((value) => value.toLowerCase() === String(focusShot.intent?.camera?.motion || "static").toLowerCase()) || "Static",
  } : null;
  const shotDirty = !!savedShot && (
    editShotName.trim() !== savedShot.name.trim() || editShotDescription.trim() !== savedShot.description.trim()
    || editSpeaker !== savedShot.speaker || editLine.trim() !== savedShot.line.trim()
    || editShotFraming !== savedShot.framing || editShotMovement !== savedShot.movement
  );
  useSyncedForm<{ name: string; description: string; speaker: string; line: string; framing: string; movement: string }>(
    focusShot?.id,
    savedShot,
    { name: editShotName, description: editShotDescription, speaker: editSpeaker, line: editLine, framing: editShotFraming, movement: editShotMovement },
    (saved) => {
      setEditShotName(saved.name);
      setEditShotDescription(saved.description);
      setEditSpeaker(saved.speaker);
      setEditLine(saved.line);
      setEditShotFraming(saved.framing);
      setEditShotMovement(saved.movement);
    },
  );

  const saveFocusedShot = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!focusShot) return;
    setSavingShot(true);
    try {
      const intent = {
        ...(focusShot.intent || {}),
        name: editShotName.trim() || undefined,
        action: editShotDescription.trim() || undefined,
        shot_size: editShotFraming.toLowerCase(),
        dialogue: (() => {
          const [first, ...rest] = focusShot.intent?.dialogue || [];
          if (!editLine.trim()) return rest;
          return [{ ...(first || {}), speaker: editSpeaker, text: editLine.trim() }, ...rest];
        })(),
        camera: { ...(focusShot.intent?.camera || {}), motion: editShotMovement.toLowerCase() },
      };
      const response = await fetch(`/api/projects/${projectId}/shots/${focusShot.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: editShotName.trim() || editShotDescription.trim() || null, intent }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || t("videos.saveShotFailed"));
      }
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("videos.saveShotFailed"));
    } finally {
      setSavingShot(false);
    }
  };

  const handleGenerateClick = () => {
    if (filter === 'audio' && onCreateAudio) {
      onCreateAudio({ kind: 'sfx', shotId: focusShotId ?? undefined });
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

  const loadAudios = useCallback(async () => {
    const id = ++audioRequest.current;
    const scope = `${projectId}:${focusShotId || ""}`;
    if (!focusShotId) { setAudios([]); return; }
    try {
      const url = focusShotId
        ? `/api/projects/${projectId}/audio?filter=all&shotId=${focusShotId}`
        : `/api/projects/${projectId}/audio?filter=all`;
      const res = await checkedFetch(url);
      if (res.ok) {
        const data = await res.json();
        if (audioScope.current === scope && id === audioRequest.current) setAudios(data.audio || []);
      }
    } catch (err: any) {
      if (audioScope.current === scope && id === audioRequest.current) setActionError(err.message);
    }
  }, [focusShotId, projectId]);

  useEffect(() => {
    loadVideos(true);
    loadAudios();
  }, [loadAudios, loadVideos, refreshTrigger]);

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

  const handleSetFavorite = async (video: ProjectVideoGeneration, favorite: boolean) => {
    setActionError(null);
    try {
      // A shot's favorite take is its pinned take; any other video is a favorite.
      if (video.shot_id) await callOp(projectId, "pin_take", { shot_id: video.shot_id, take_id: favorite ? video.id : null });
      else await callOp(projectId, "set_favorite", { media_id: video.id, favorite: favorite });
      onRefresh();
      await loadVideos(false);
    } catch (err: any) {
      setActionError(err?.message || t("videos.favoriteFailed"));
    }
  };

  const handleRenameVideo = async (video: ProjectVideoGeneration, newName: string) => {
    if (!newName.trim() || newName.trim() === video.name) return;
    const res = await fetch(`/api/projects/${projectId}/videos`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: video.id, name: newName.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setActionError(data.error || t("videos.renameFailed"));
      return;
    }
    setVideos((prev) => prev.map((item) => (item.id === video.id ? { ...item, name: data.name } : item)));
    setSelectedVideo((current) => (current?.id === video.id ? { ...current, name: data.name } : current));
  };

  const handleRenameAudio = async (audio: ProjectAudioGeneration, newName: string) => {
    if (!newName.trim() || newName.trim() === audio.name) return;
    const res = await fetch(`/api/projects/${projectId}/audio`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: audio.id, name: newName.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setActionError(data.error || t("audioView.renameFailed"));
      return;
    }
    setAudios((prev) => prev.map((item) => (item.id === audio.id ? { ...item, name: data.name } : item)));
    setSelectedAudio((current) => (current?.id === audio.id ? { ...current, name: data.name } : current));
  };

  const handleToggleAudioFavorite = async (audio: ProjectAudioGeneration, favorite: boolean) => {
    try { await callOp(projectId, "set_favorite", { media_id: audio.id, favorite: favorite }); }
    catch (err: any) { setActionError(err?.message || t("images.favoriteFailed")); return; }
    setAudios((items) => items.map((item) => (item.id === audio.id ? { ...item, is_favorite: favorite } : item)));
    setSelectedAudio((item) => (item?.id === audio.id ? { ...item, is_favorite: favorite } : item));
    onRefresh();
  };

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;

    setUploading(true);
    setActionError(null);

    try {
      const result = await uploadMediaFiles(files, {
        projectId,
        focusShotId,
      });

      if (result.failed.length > 0) {
        console.error("Some file uploads failed:", result.failed);
        setActionError(result.failed[0].error);
      }

      if (result.uploaded.length > 0) {
        onRefresh();
        queryClient.invalidateQueries({ queryKey: ["project-media"] });
        if (result.counts.video > 0) {
          await loadVideos(false);
        }
        if (result.counts.audio > 0) {
          await loadAudios();
        }
      }
    } catch (err: any) {
      console.error("Failed to upload files:", err);
      setActionError(err?.message || t("library.uploadFailed"));
    } finally {
      setUploading(false);
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const files = Array.from(e.target.files);
    await uploadFiles(files);
    e.target.value = "";
  };

  const { dragging, dropProps } = useFileDrop(uploadFiles);

  const handleAudioUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const file = e.target.files[0];
    setUploading(true);
    setActionError(null);

    const formData = new FormData();
    formData.append("file", file);
    if (focusShotId) {
      formData.append("shotId", focusShotId);
    }

    try {
      const res = await fetch(`/api/projects/${projectId}/audio`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (res.ok && data.success) {
        onRefresh();
        await loadAudios();
      } else {
        setActionError(data.error || t("videos.uploadAudioFailed"));
      }
    } catch (err: any) {
      console.error("Failed to upload audio:", err);
      setActionError(err?.message || t("videos.uploadAudioFailed"));
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  const handleTrashTake = async (mediaId: string) => {
    setActionError(null);
    setVideos((prev) => prev.filter((v) => v.id !== mediaId));
    setAudios((prev) => prev.filter((a) => a.id !== mediaId));
    selection.forget([mediaId]);
    if (selectedVideo?.id === mediaId) setSelectedVideo(null);
    if (selectedAudio?.id === mediaId) setSelectedAudio(null);
    try {
      const { reason } = await trashMedia(projectId, [mediaId]);
      if (reason) {
        setActionError(reason);
        await loadVideos(false);
        await loadAudios();
        return;
      }
      onRefresh();
      await loadVideos(false);
      await loadAudios();
    } catch (err: any) {
      console.error("Failed to trash take:", err);
      setActionError(err.message || t("videos.trashFailed"));
      await loadVideos(false);
      await loadAudios();
    }
  };

  const handleBulkTrashSelected = async () => {
    const idsToTrash = Array.from(selection.selectedIds);
    if (idsToTrash.length === 0) return;
    setTrashingBulk(true);
    setActionError(null);
    setVideos((prev) => prev.filter((v) => !selection.selectedIds.has(v.id)));
    setAudios((prev) => prev.filter((a) => !selection.selectedIds.has(a.id)));
    if (selectedVideo && selection.selectedIds.has(selectedVideo.id)) setSelectedVideo(null);
    if (selectedAudio && selection.selectedIds.has(selectedAudio.id)) setSelectedAudio(null);
    selection.clear();
    setShowBulkTrashModal(false);
    try {
      const { deleted, refused, reason } = await trashMedia(projectId, idsToTrash);
      if (refused) setActionError(t("library.partialTrash", { deleted, refused, reason: reason ?? "" }));
      onRefresh();
      await loadVideos(false);
      await loadAudios();
    } catch (err: any) {
      console.error("Failed to bulk trash selected items:", err);
      setActionError(err.message || t("videos.bulkTrashFailed"));
      await loadVideos(false);
      await loadAudios();
    } finally {
      setTrashingBulk(false);
    }
  };

  const handleUnassignVideo = async (mediaId: string) => {
    setActionError(null);
    if (focusShotId) {
      setVideos((prev) => prev.filter((v) => v.id !== mediaId));
      setAudios((prev) => prev.filter((a) => a.id !== mediaId));
      selection.forget([mediaId]);
      if (selectedVideo?.id === mediaId) setSelectedVideo(null);
      if (selectedAudio?.id === mediaId) setSelectedAudio(null);
    }
    try {
      const res = await fetch(`/api/projects/${projectId}/videos`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unassign", mediaId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setActionError(data.error || t("videos.removeFailed"));
        await loadVideos(false);
        await loadAudios();
        return;
      }
      onRefresh();
      await loadVideos(false);
      await loadAudios();
    } catch (err: any) {
      console.error("Failed to unassign take:", err);
      setActionError(err.message || t("videos.removeError"));
      await loadVideos(false);
      await loadAudios();
    }
  };

  const handleBulkUnassignSelected = async () => {
    const idsToUnassign = Array.from(selection.selectedIds);
    if (idsToUnassign.length === 0) return;
    setActionError(null);
    setVideos((prev) => prev.filter((v) => !selection.selectedIds.has(v.id)));
    setAudios((prev) => prev.filter((a) => !selection.selectedIds.has(a.id)));
    if (selectedVideo && selection.selectedIds.has(selectedVideo.id)) setSelectedVideo(null);
    if (selectedAudio && selection.selectedIds.has(selectedAudio.id)) setSelectedAudio(null);
    selection.clear();
    try {
      const res = await fetch(`/api/projects/${projectId}/videos`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unassign", mediaIds: idsToUnassign }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setActionError(data.error || t("videos.removeSelectedFailed"));
      }
      onRefresh();
      await loadVideos(false);
      await loadAudios();
    } catch (err: any) {
      console.error("Failed to unassign selected items:", err);
      setActionError(err.message || t("videos.removeSelectedError"));
      await loadVideos(false);
      await loadAudios();
    }
  };

  const { activeJobs, cancelJob } = useActiveJobs(projectId);

  const focusedVideos = focusShotId ? videos.filter((v) => v.shot_id === focusShotId) : videos;
  const focusedAudios = focusShotId ? audios.filter((a) => a.shot_id === focusShotId) : [];
  const visibleStoryboards = focusShotId && (filter === "all" || filter === "storyboards") ? shotStoryboards : [];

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
    matchesQuery(query, job.prompt, t("library.generating"), t("library.queued"))
  );

  const unassignedCount = focusShotId ? focusedVideos.filter((v) => !v.shot_id).length : mediaPage.counts.unassigned;
  const shotsCount = focusShotId ? focusedVideos.filter((v) => !!v.shot_id).length : mediaPage.counts.assigned;

  const filteredVideos = focusedVideos.filter((v) => {
    if (focusShotId) {
      if (filter === "audio" || filter === "storyboards") return false;
      return true;
    }
    if (filter === "shots") return !!v.shot_id;
    if (filter === "unassigned") return !v.shot_id;
    return true;
  });

  const visibleVideos = filteredVideos.filter((v) =>
    matchesQuery(
      query,
      v.name,
      v.shot_description,
      v.scene_name,
      v.shot_action,
      formatVideoIdentifier(v),
      v.shot_order_index !== null && v.shot_order_index !== undefined
        ? t("media.shotNumber", { shot: v.shot_order_index + 1 })
        : null
    )
  );

  const visibleAudios = focusedAudios.filter((a) => {
    if (filter === "videos" || filter === "storyboards") return false;
    return matchesQuery(query, a.name, a.shot_description, a.scene_name, a.shot_action, a.original_filename);
  });

  const visibleMedia = focusShotId ? [...visibleVideos, ...visibleAudios] : visibleVideos;
  // The shot's current take (pinned, else newest) is marked wherever its takes are listed.
  const currentTakeId: string | null = focusShot?.current_take?.id ?? null;
  const takeThumb = (vid: ProjectVideoGeneration) => (vid.thumb_path ? mediaRequestUrl(vid.thumb_path) : mediaThumbRequestUrl(vid.file_path));
  const compareTakes: CompareTake[] = visibleVideos.map((vid) => ({
    id: vid.id,
    src: mediaRequestUrl(vid.file_path),
    thumb: takeThumb(vid),
    label: vid.name || formatVideoIdentifier(vid),
    reviewScore: vid.review_score,
    current: vid.id === currentTakeId,
    pinned: Boolean(vid.is_favorite || vid.is_selected),
  }));
  const canCompare = Boolean(focusShotId) && filter === "videos" && visibleVideos.length >= 2;
  const selectedAudioPosition = selectedAudio ? visibleAudios.findIndex((a) => a.id === selectedAudio.id) : -1;

  const handleTabChange = (newFilter: VideosFilter) => {
    setFilter(newFilter);
    selection.exit();
  };

  return (
    <div
      className="flex flex-col h-full bg-bg relative"
      {...dropProps}
    >
      {/* Drag & Drop Visual Overlay */}
      {dragging && <FileDropOverlay title={focusShotId ? t("videos.dropToShot") : t("library.dropToUpload")} hint={t("videos.autoSorted")} />}

      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="video/mp4,video/webm,video/quicktime,video/*"
        onChange={handleUpload}
        className="hidden"
      />
      <input
        ref={audioFileInputRef}
        type="file"
        accept=".mp3,.wav,.m4a,.flac"
        onChange={handleAudioUpload}
        className="hidden"
      />

      {/* Header bar */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3 p-4 md:px-6 border-b border-hairline bg-surface-1/40 flex-none">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            {focusShotId && onClearFocusShot ? (
              <>
              <button
                type="button"
                onClick={onClearFocusShot}
                className="inline-flex items-center gap-1.5 text-xs text-ink-dim hover:text-ink transition-colors"
              >
                <Icon.chevron size={12} strokeWidth={ICON_STROKE} className="rotate-90 flex-none" />
                <span className="truncate">{folderTitle || t("videos.title")}</span>
              </button>
              {(onPrevShot !== undefined || onNextShot !== undefined) && (
                <span className="flex items-center gap-0.5 flex-none">
                  <button
                    type="button"
                    onClick={onPrevShot ?? undefined}
                    disabled={!onPrevShot}
                    className="p-1 rounded-full text-ink-dim hover:text-ink hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    title={t("videos.prevShot")}
                    aria-label={t("videos.prevShot")}
                  >
                    <Icon.stepBack size={14} strokeWidth={ICON_STROKE} />
                  </button>
                  <button
                    type="button"
                    onClick={onNextShot ?? undefined}
                    disabled={!onNextShot}
                    className="p-1 rounded-full text-ink-dim hover:text-ink hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    title={t("videos.nextShot")}
                    aria-label={t("videos.nextShot")}
                  >
                    <Icon.stepForward size={14} strokeWidth={ICON_STROKE} />
                  </button>
                </span>
              )}
              </>
            ) : (
              <>
                <Icon.video size={18} strokeWidth={ICON_STROKE} className="text-accent" />
                <h1 className="text-sm font-medium text-ink">{t("videos.title")}</h1>
              </>
            )}
            <span className="text-2xs font-mono text-ink-faint px-2 py-0.5 rounded-full bg-surface-2">
              {focusShotId ? focusedVideos.length + focusedAudios.length + shotStoryboards.length : mediaPage.total ?? focusedVideos.length}
            </span>
          </div>

          {/* Filter tabs */}
          {focusShotId ? (
            // A shot folder shows one kind of its media at a time, in making order.
            <div className="flex items-center gap-1 bg-surface-2/60 p-0.5 rounded-block border border-hairline text-2xs">
              {([["storyboards", t("videos.tab.storyboard")], ["audio", t("videos.tab.audio")], ["videos", t("videos.title")]] as const).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => handleTabChange(tab)}
                  className={`px-2.5 py-1 rounded transition-colors ${
                    filter === tab ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-1 bg-surface-2/60 p-0.5 rounded-block border border-hairline text-2xs">
              <button
                type="button"
                onClick={() => handleTabChange("all")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "all"
                    ? "bg-surface-1 text-ink shadow-sm font-medium"
                    : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("videos.tab.all", { count: focusShotId ? focusedVideos.length : mediaPage.counts.all })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("shots")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "shots"
                    ? "bg-surface-1 text-ink shadow-sm font-medium"
                    : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("videos.tab.shots", { count: shotsCount })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("unassigned")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "unassigned"
                    ? "bg-surface-1 text-ink shadow-sm font-medium"
                    : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("videos.tab.unassigned", { count: unassignedCount })}
              </button>
            </div>
          )}
        </div>

        {/* Right side: Search, Bulk Mode, Generate, Choose, Upload. It wraps rather than running off a narrow window. */}
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          <SearchField value={query} onChange={setQuery} placeholder={t("videos.search")} />

          {canCompare && (
            <button
              type="button"
              onClick={() => setComparing(true)}
              className="flex items-center gap-1.5 whitespace-nowrap px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all cursor-pointer"
              title={t("compare.open")}
            >
              <Icon.compare size={13} strokeWidth={ICON_STROKE} />
              <span>{t("compare.button")}</span>
            </button>
          )}

          {visibleMedia.length > 0 && (
            <BulkModeToggle selection={selection} visibleIds={visibleMedia.map((m) => m.id)} />
          )}

          {focusShotId && filter !== "storyboards" && (
            <button
              type="button"
              onClick={() => {
                setPickerError(null);
                setShowPickerModal(true);
              }}
              className="flex items-center gap-1.5 whitespace-nowrap px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all cursor-pointer"
            >
              <Icon.plus size={13} strokeWidth={ICON_STROKE} />
              <span>{t("common.add")}</span>
            </button>
          )}

          {!(focusShotId && filter === "storyboards") && <button
            type="button"
            onClick={() => (focusShotId && filter === "audio" ? audioFileInputRef : fileInputRef).current?.click()}
            disabled={uploading}
            className="flex items-center gap-1.5 whitespace-nowrap px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all disabled:opacity-50 cursor-pointer"
          >
            {uploading ? (
              <Icon.spinner size={13} className="animate-spin" />
            ) : (
              <Icon.upload size={13} strokeWidth={ICON_STROKE} />
            )}
            <span>{uploading ? t("library.uploading") : t("library.upload")}</span>
          </button>}
        </div>
      </div>

      {!focusShotId && mediaPage.total !== null && mediaPage.total > 0 && (
        <MediaPager page={page} pageSize={pageSize} total={mediaPage.total} onPage={showPage} density={density} onDensity={setDensity} />
      )}
      <div ref={gridScroll} className="flex-1 overflow-y-auto p-4 md:p-6 pb-40">
        {mediaPage.error && <div role="alert" className="mb-4 text-fail text-xs">{mediaPage.error} <button onClick={() => loadVideos(true)} className="underline">{t("library.retry")}</button></div>}
        {actionError && (
          <div className="mb-4 p-3 rounded-block bg-fail-soft text-fail border border-fail/20 text-xs flex items-center justify-between">
            <span>{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} aria-label={t("common.close")} className="text-fail/70 hover:text-fail">
              <Icon.close size={12} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        )}

        {continuing && (
          <div className="mb-4 p-3 rounded-block bg-surface-2 border border-hairline text-ink text-xs flex items-center gap-2">
            <Icon.spinner size={14} className="animate-spin text-accent" />
            <span>{t("videos.continuing")}</span>
          </div>
        )}

        <div className={focusShotId ? "grid gap-6 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)]" : ""}>
          {focusShotId && focusShot && (
            <aside className="self-start rounded-block border border-hairline bg-surface-1/70 p-5 lg:sticky lg:top-0">
              <form className="space-y-5" onSubmit={saveFocusedShot}>
                <div><label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("common.name")}</label><input value={editShotName} onChange={(event) => setEditShotName(event.target.value)} className="w-full rounded-block border border-hairline bg-surface-2 px-3 py-2 text-sm text-ink outline-none focus:border-ink-faint" /></div>
                <div><label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("asset.description")}</label><textarea rows={6} value={editShotDescription} onChange={(event) => setEditShotDescription(event.target.value)} className="w-full resize-y rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs leading-relaxed text-ink outline-none focus:border-ink-faint" /></div>
                <div><label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("videos.character")}</label><select value={editSpeaker} onChange={(event) => setEditSpeaker(event.target.value)} className="w-full rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs text-ink"><option value="">{t("common.none")}</option>{[...new Set([...(focusShot.attached_assets || []).filter((asset: any) => asset.asset_kind === "character").map((asset: any) => asset.asset_name), ...(editSpeaker ? [editSpeaker] : [])])].map((name: any) => <option key={name} value={name}>{name}</option>)}</select></div>
                <div><label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("videos.line")}</label><textarea rows={3} value={editLine} onChange={(event) => setEditLine(event.target.value)} className="w-full resize-y rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs leading-relaxed text-ink outline-none focus:border-ink-faint" /></div>
                <div><label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("videos.framing")}</label><select value={editShotFraming} onChange={(event) => setEditShotFraming(event.target.value)} className="w-full rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs text-ink">{CAMERA_FRAMING_OPTIONS.map((value) => <option key={value} value={value}>{framingLabel(value)}</option>)}</select></div>
                <div><label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("videos.movement")}</label><select value={editShotMovement} onChange={(event) => setEditShotMovement(event.target.value)} className="w-full rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs text-ink">{CAMERA_MOVEMENT_OPTIONS.map((value) => <option key={value} value={value}>{movementLabel(value)}</option>)}</select></div>
                <SaveChangesButton dirty={shotDirty} saving={savingShot} />
              </form>
            </aside>
          )}
        {/* Main Grid Area */}
        <div className="min-w-0">
          {loading && focusedVideos.length === 0 && focusedAudios.length === 0 ? (
            <div className="flex items-center justify-center h-48 text-xs text-ink-faint">
              {t("videos.loadingMedia")}
            </div>
          ) : focusShotId && filter === "storyboards" && shotStoryboards.length === 0 ? (
            <p className="py-16 text-center text-sm text-ink-dim">{t("videos.noStoryboard")}</p>
          ) : focusShotId && filter === "audio" && focusedAudios.length === 0 ? (
            <p className="py-16 text-center text-sm text-ink-dim">{t("videos.noAudio")}</p>
          ) : (focusShotId ? filter === "videos" : true) && focusedVideos.length === 0 && visibleGeneratingVideos.length === 0 && (focusShotId || focusedAudios.length === 0) ? (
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
          {loading && (focusedVideos.length > 0 || focusedAudios.length > 0) && (
            <p role="status" className="mt-4 text-center text-2xs text-ink-faint">{t("videos.updating")}</p>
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
              {/* The shot's storyboards: ordinary images from its storyboard folder */}
              {visibleStoryboards.length > 0 && (
                <div className={mediaGrid(aspectRatio)}>
                  {visibleStoryboards.map((image) => (
                    <MediaCard
                      key={image.id}
                      aspectRatio={aspectRatio}
                      imgSrc={mediaRequestUrl(image.file_path, image.modified_ms ?? image.created_at)}
                      title={mediaName(image.name)}
                      reviewScore={image.review_score}
                      isFavorite={Boolean(image.is_favorite)}
                      onToggleFavorite={(favorite) => void toggleStoryboardFavorite(image, favorite)}
                      referenceThumbs={image.reference_images?.length ? image.reference_images.map((filePath, i) => ({ url: stillPreviewUrl(filePath), label: t("assets.refNumber", { number: i + 1 }) })) : undefined}
                      onReusePrompt={image.prompt && onReuseImagePrompt ? () => onReuseImagePrompt(imageReuseOptions(image, [])) : undefined}
                      onClick={() => setOpenStoryboard(image)}
                      menuItems={[
                        { label: t("library.download"), icon: Icon.download, href: mediaRequestUrl(image.file_path), download: true },
                        { label: t("library.delete"), icon: Icon.delete, tone: "danger", onClick: () => confirmDelete.ask(() => deleteStoryboard(image)) },
                      ]}
                    />
                  ))}
                </div>
              )}

              {/* Section 1: Video Takes */}
              {(visibleVideos.length > 0 || visibleGeneratingVideos.length > 0) && (
                <div>
                  <div className={mediaGrid(aspectRatio, focusShotId ? "large" : density)}>
                    {visibleGeneratingVideos.map((job) => (
                      <GeneratingCard
                        key={job.id}
                        job={job}
                        aspectRatio={aspectRatio}
                        onCancel={cancelJob}
                      />
                    ))}
                    {visibleVideos.map((vid) => {
                    const videoUrl = mediaRequestUrl(vid.file_path);
                    const thumbUrl = vid.thumb_path
                      ? mediaRequestUrl(vid.thumb_path, vid.modified_ms ?? vid.created_at)
                      : null;

                    const isFav = Boolean(vid.is_favorite || vid.is_selected);

                    const menuItems: MediaCardMenuItem[] = [
                      ...(onCreateAudio ? [{ label: t("videos.generateSound"), icon: Icon.audio,
                        onClick: () => onCreateAudio({ kind: 'sfx', shotId: vid.shot_id ?? undefined, sourceTake: { id: vid.id, name: vid.name || t("videos.take"), duration_s: vid.duration_s, url: mediaRequestUrl(vid.file_path), filePath: vid.file_path, thumbUrl: mediaThumbRequestUrl(vid.file_path) } }) }] : []),
                      ...(vid.shot_id && vid.prompt_mode !== "remove_bg" ? [{
                        label: t("videos.continueShot"),
                        icon: Icon.film,
                        onClick: () => void handleContinueShot(vid),
                      }] : []),
                      {
                        label: t("library.download"),
                        icon: Icon.download,
                        href: videoUrl,
                        download: true,
                      },
                      ...(focusShotId
                        ? [
                            {
                              label: t("images.remove"),
                              icon: Icon.remove,
                              onClick: () => handleUnassignVideo(vid.id),
                            },
                          ]
                        : []),
                      {
                        label: t("library.delete"),
                        icon: Icon.delete,
                        tone: "danger",
                        onClick: () => confirmDelete.ask(() => handleTrashTake(vid.id)),
                      },
                    ];

                    const isSelectable = selection.active;
                    const isChecked = selection.isSelected(vid.id);

                    return (
                      <MediaCard
                        key={vid.id}
                        aspectRatio={aspectRatio}
                        videoSrc={videoUrl}
                        thumbSrc={thumbUrl}
                        reviewScore={vid.review_score}
                        cornerBadge={focusShotId && vid.id === currentTakeId ? t("videos.current") : null}
                        isSelected={Boolean(focusShotId) && vid.id === currentTakeId}
                        isFavorite={isFav}
                        onToggleFavorite={(fav) => handleSetFavorite(vid, fav)}
                        title={mediaName(vid.name)}
                        onReusePrompt={vid.shot_id && onRetryShot ? () => onRetryShot(vid.shot_id!) : undefined}
                        selectable={isSelectable}
                        isChecked={isChecked}
                        onToggleCheck={() => selection.toggle(vid.id)}
                        onClick={isSelectable ? () => selection.toggle(vid.id) : () => setSelectedVideo(vid)}
                        menuItems={menuItems}
                      />
                    );
                  })}
                </div>
              </div>
            )}

            {/* Section 2: Audio Tracks (Separated in shot folder) */}
            {focusShotId && visibleAudios.length > 0 && (
              <div>
                <div className={mediaGrid(aspectRatio)}>
                  {visibleAudios.map((audio) => {
                    const audioUrl = mediaRequestUrl(audio.file_path);
                    const isAudioFav = Boolean(audio.is_favorite);
                    const audioMenuItems: MediaCardMenuItem[] = [
                      {
                        label: t("library.download"),
                        icon: Icon.download,
                        href: audioUrl,
                        download: `${audio.name || "audio"}.m4a`,
                      },
                      ...(focusShotId
                        ? [
                            {
                              label: t("images.remove"),
                              icon: Icon.remove,
                              onClick: () => handleUnassignVideo(audio.id),
                            },
                          ]
                        : []),
                      {
                        label: t("library.delete"),
                        icon: Icon.delete,
                        tone: "danger",
                        onClick: () => confirmDelete.ask(() => handleTrashTake(audio.id)),
                      },
                    ];

                    const isSelectable = selection.active;
                    const isChecked = selection.isSelected(audio.id);

                    return (
                      <div key={audio.id}>
                      <MediaCard
                        key={audio.id}
                        aspectRatio={aspectRatio}
                        audioSrc={audioUrl}
                        title={mediaName(audio.name)}
                        isFavorite={isAudioFav}
                        onToggleFavorite={(fav) => handleToggleAudioFavorite(audio, fav)}
                        onReusePrompt={onReuseAudio ? () => onReuseAudio({ id: audio.id, name: audio.name, file_path: audio.file_path }) : undefined}
                        reusePromptTooltip={t("videos.useInTake")}
                        menuItems={audioMenuItems}
                        onClick={isSelectable ? () => selection.toggle(audio.id) : () => setSelectedAudio(audio)}
                        selectable={isSelectable}
                        isChecked={isChecked}
                        onToggleCheck={() => selection.toggle(audio.id)}
                      />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {selection.active && visibleMedia.length > 0 && (
          <BulkActionBar
            selection={selection}
            visibleCount={visibleMedia.length}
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
                    onClick: handleBulkUnassignSelected,
                  }
                : undefined
            }
          />
        )}
        </div>
      </div>
      </div>

      {/* Video Player Lightbox */}
      {openStoryboard && (() => {
        const position = visibleStoryboards.findIndex((image) => image.id === openStoryboard.id);
        return (
        <MediaLightbox
          isOpen
          onClose={() => setOpenStoryboard(null)}
          title={openStoryboard.name}
          meta={null}
          imgSrc={mediaRequestUrl(openStoryboard.file_path)}
          projectId={projectId}
          mediaId={openStoryboard.id}
          onPrev={position > 0 ? () => setOpenStoryboard(visibleStoryboards[position - 1]) : null}
          onNext={position >= 0 && position < visibleStoryboards.length - 1 ? () => setOpenStoryboard(visibleStoryboards[position + 1]) : null}
          info={{ created_at: openStoryboard.created_at, width: openStoryboard.width, height: openStoryboard.height, prompt: openStoryboard.prompt }}
        />
        );
      })()}
      {selectedVideo && (() => {
        const videoUrl = mediaRequestUrl(selectedVideo.file_path);

        const identifier = formatVideoIdentifier(selectedVideo);
        const title = selectedVideo.name;
        const isFav = Boolean(selectedVideo.is_favorite || selectedVideo.is_selected);
        const position = visibleVideos.findIndex((vid) => vid.id === selectedVideo.id);

        const actions: MediaLightboxAction[] = [
          {
            label: t("library.download"),
            icon: Icon.download,
            href: videoUrl,
            download: true,
          },
          ...(selectedVideo.shot_id && selectedVideo.prompt_mode !== "remove_bg"
            ? [{
                label: t("videos.continueShot"),
                icon: Icon.film,
                onClick: () => {
                  const video = selectedVideo;
                  setSelectedVideo(null);
                  void handleContinueShot(video);
                },
              }]
            : []),
          ...(focusShotId
            ? [
                {
                  label: t("images.remove"),
                  icon: Icon.remove,
                  onClick: () => {
                    handleUnassignVideo(selectedVideo.id);
                    setSelectedVideo(null);
                  },
                },
              ]
            : []),
          {
            label: t("library.delete"),
            icon: Icon.delete,
            tone: "danger" as const,
            onClick: () => {
              const id = selectedVideo.id;
              confirmDelete.ask(async () => { await handleTrashTake(id); setSelectedVideo(null); });
            },
          },
        ];

        return (
          <MediaLightbox
            isOpen={!!selectedVideo}
            onClose={() => setSelectedVideo(null)}
            title={title}
            videoSrc={videoUrl}
            projectId={projectId}
            mediaId={selectedVideo.id}
            onPrev={position > 0 ? () => setSelectedVideo(visibleVideos[position - 1]) : null}
            onNext={position >= 0 && position < visibleVideos.length - 1 ? () => setSelectedVideo(visibleVideos[position + 1]) : null}
            isFavorite={isFav}
            info={{
              filename: selectedVideo.original_filename || selectedVideo.file_path.split("/").pop() || selectedVideo.name,
              created_at: selectedVideo.created_at,
              duration_s: selectedVideo.duration_s,
              width: selectedVideo.width,
              height: selectedVideo.height,
              source: selectedVideo.shot_id ? t("videos.generatedTake") : t("videos.uploadedVideo"),
              prompt: selectedVideo.prompt_override || selectedVideo.shot_description || selectedVideo.shot_action || null,
              label: identifier,
            }}
            onRename={(newName) => handleRenameVideo(selectedVideo, newName)}
            strip={visibleVideos.map((vid) => ({
              id: vid.id,
              thumb: takeThumb(vid),
              label: vid.name || formatVideoIdentifier(vid),
              current: Boolean(focusShotId) && vid.id === currentTakeId,
              reviewScore: vid.review_score,
            }))}
            onStripPick={(id) => {
              const next = visibleVideos.find((vid) => vid.id === id);
              if (next) setSelectedVideo(next);
            }}
            context={selectedVideo.shot_id && (contextBefore || contextAfter)
              ? { take: { src: videoUrl, label: title || identifier }, before: contextBefore, after: contextAfter }
              : null}
            onToggleFavorite={(fav) => {
              handleSetFavorite(selectedVideo, fav);
              setSelectedVideo({ ...selectedVideo, is_favorite: fav, is_selected: fav });
            }}
            onReusePrompt={
              selectedVideo.shot_id && onRetryShot
                ? () => {
                    const shotId = selectedVideo.shot_id!;
                    setSelectedVideo(null);
                    onRetryShot(shotId);
                  }
                : undefined
            }
            actions={actions}
          />
        );
      })()}

      {comparing && canCompare && (
        <TakeCompare
          takes={compareTakes}
          initialIds={selection.active ? Array.from(selection.selectedIds) : []}
          onClose={() => setComparing(false)}
          onPin={(id, pinned) => {
            const vid = visibleVideos.find((item) => item.id === id);
            if (vid) void handleSetFavorite(vid, pinned);
          }}
        />
      )}

      {/* Audio Player Lightbox */}
      {selectedAudio && (
        <MediaLightbox
          isOpen={Boolean(selectedAudio)}
          onClose={() => setSelectedAudio(null)}
          title={selectedAudio.name}
          audioSrc={mediaRequestUrl(selectedAudio.file_path)}
          projectId={projectId}
          mediaId={selectedAudio.id}
          onPrev={selectedAudioPosition > 0 ? () => setSelectedAudio(visibleAudios[selectedAudioPosition - 1]) : null}
          onNext={selectedAudioPosition >= 0 && selectedAudioPosition < visibleAudios.length - 1 ? () => setSelectedAudio(visibleAudios[selectedAudioPosition + 1]) : null}
          isFavorite={Boolean(selectedAudio.is_favorite)}
          info={{
            filename: selectedAudio.original_filename || selectedAudio.file_path.split("/").pop() || selectedAudio.name,
            created_at: selectedAudio.created_at,
            duration_s: selectedAudio.duration_s,
            source: selectedAudio.shot_id ? t("audioView.shotAudio") : t("audioView.audioUpload"),
            prompt: selectedAudio.shot_description || selectedAudio.shot_action || null,
            label: formatTakeIdentifier(selectedAudio),
          }}
          onRename={(newName) => handleRenameAudio(selectedAudio, newName)}
          onToggleFavorite={(fav) => {
            handleToggleAudioFavorite(selectedAudio, fav);
            setSelectedAudio({ ...selectedAudio, is_favorite: fav });
          }}
          actions={[
            {
              label: t("library.download"),
              icon: Icon.download,
              href: mediaRequestUrl(selectedAudio.file_path),
              download: `${selectedAudio.name || "audio"}.m4a`,
            },
            ...(focusShotId
              ? [
                  {
                    label: t("images.remove"),
                    icon: Icon.remove,
                    onClick: () => {
                      handleUnassignVideo(selectedAudio.id);
                      setSelectedAudio(null);
                    },
                  },
                ]
              : []),
            {
              label: t("library.delete"),
              icon: Icon.delete,
              tone: "danger",
              onClick: () => {
                const id = selectedAudio.id;
                confirmDelete.ask(async () => { await handleTrashTake(id); setSelectedAudio(null); });
              },
            },
          ]}
        />
      )}

      {confirmDelete.modal}
      {showBulkTrashModal && (
        <BulkConfirmModal
          title={t("videos.bulkTitle")}
          body={tx(selection.selectedIds.size === 1 ? "videos.bulkBody_one" : "videos.bulkBody_other", { count: <strong>{selection.selectedIds.size}</strong> })}
          confirmLabel={t("library.deleteSelected")}
          busyLabel={t("common.deleting")}
          busy={trashingBulk}
          count={selection.selectedIds.size}
          onCancel={() => setShowBulkTrashModal(false)}
          onConfirm={handleBulkTrashSelected}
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
