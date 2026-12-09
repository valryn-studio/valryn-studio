"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { MediaLightbox, type MediaLightboxAction } from "../ui/MediaLightbox";
import type { AttachedReference, GeneratorMode } from "../workspace/create-bar/model";
import { mediaGrid } from "../ui/frame";
import { MediaPager, useLibraryPage, useStepBackFromEmptyPage } from "../ui/MediaPager";
import { FileDropOverlay, useFileDrop } from "../ui/FileDrop";
import { useDebounced } from "../ui/useDebounced";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { MediaCard, type MediaCardMenuItem } from "../ui/MediaCard";
import { formatImageLabel } from "@/src/media/roles";
import { BulkActionBar, BulkConfirmModal, BulkModeToggle, useBulkSelection, useConfirmDelete } from "../ui/bulkSelection";
import { UnifiedMediaPickerModal } from "../ui/UnifiedMediaPickerModal";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveJobs } from "../ui/queue-state";
import { GeneratingCard } from "../ui/GeneratingCard";
import { uploadMediaFiles } from "../ui/media-upload";
import { mediaRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { callOp, trashMedia } from "../ui/ops";
import { AssetEditPanel } from "./AssetEditPanel";
import { imageReuseOptions } from "./image-reuse";
import { useMediaName } from "@/components/ui/media-names";
import { useT, useTx, type MessageKey } from "@/src/i18n";

const NOUNS_KEYS: Record<string, MessageKey> = { character: "assets.nouns.character", location: "assets.nouns.location", object: "assets.nouns.object", storyboard: "assets.nouns.storyboard" };

export interface ProjectImageItem {
  id: string;
  asset_id: string | null;
  role: string;
  name: string;
  is_favorite?: boolean;
  /** The film agent's review score, or null before one. */
  review_score?: number | null;
  label: string | null;
  file_path: string;
  width: number | null;
  height: number | null;
  source: string;
  source_job_id: string | null;
  created_at: string;
  modified_ms?: number;
  asset_name?: string | null;
  asset_kind?: "character" | "location" | "object" | "storyboard" | null;
  /** The prompt that made it, recovered from its job. Null for uploads. */
  prompt?: string | null;
  /** The reference paths that job carried. */
  reference_images?: string[];
}

interface ImagesViewProps {
  projectId: string;
  /** The project's frame. Every card takes this shape, whatever the file is. */
  aspectRatio?: "16:9" | "9:16" | string;
  allAssets: any[];
  onRefresh: () => void;
  /** Increments when a job finishes or queue data updates */
  refreshTrigger?: number;
  /** When set, this is the image folder for one character/location/object. */
  focusAssetId?: string | null;
  folderTitle?: string;
  onClearFocusAsset?: () => void;
  onTriggerGenerator?: (options: {
    mode: GeneratorMode;
    prompt?: string;
    targetAssetId?: string;
    attachedRefs?: AttachedReference[];
    locked?: boolean;
  }) => void;
}

export function ImagesView({
  projectId,
  aspectRatio = "16:9",
  allAssets,
  onRefresh,
  refreshTrigger,
  focusAssetId,
  folderTitle,
  onClearFocusAsset,
  onTriggerGenerator,
}: ImagesViewProps) {
  const t = useT();
  const confirmDelete = useConfirmDelete();
  const mediaName = useMediaName();
  const tx = useTx();
  const [allImages, setAllImages] = useState<ProjectImageItem[]>([]);
  const [loading, setLoading] = useState(true);
  // How many images the library's query holds; the grid shows one numbered page of them.
  const [total, setTotal] = useState<number | null>(null);
  const [libraryCounts, setLibraryCounts] = useState({ all: 0, unassigned: 0, character: 0, location: 0, object: 0, storyboard: 0 });
  const [filter, setFilter] = useState<"all" | "unassigned" | "character" | "location" | "object" | "storyboard">("all");
  const [selectedImage, setSelectedImage] = useState<ProjectImageItem | null>(null);
  const [uploading, setUploading] = useState(false);
  const [query, setQuery] = useState("");
  // The grid filters what it has as you type; the server is asked once the typing pauses.
  const searched = useDebounced(query);
  const library = useLibraryPage(`${projectId}|${filter}|${searched}`);
  const { density, setDensity, pageSize, page, gridScroll, showPage } = library;
  const selection = useBulkSelection();
  const [showBulkDeleteModal, setShowBulkDeleteModal] = useState(false);
  const [deletingBulk, setDeletingBulk] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [showPickerModal, setShowPickerModal] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();
  const loadRequest = useRef(0);
  const lastRefresh = useRef(refreshTrigger);

  const handleGenerateClick = () => {
    if (focusAssetId) {
      const asset = allAssets.find((a) => a.id === focusAssetId);
      const mode: GeneratorMode =
        asset?.kind === "character"
          ? "face"
          : asset?.kind === "location"
          ? "location"
          : asset?.kind === "object"
          ? "object"
          : asset?.kind === "storyboard"
          ? "media"
          : "face";
      onTriggerGenerator?.({
        mode,
        targetAssetId: focusAssetId,
        locked: true,
      });
    } else {
      onTriggerGenerator?.({
        mode: "face",
      });
    }
  };

  const handleAssignImage = async (imageId: string) => {
    if (!focusAssetId) return;
    setPickerError(null);
    try {
      const asset = allAssets.find((a) => a.id === focusAssetId);
      const defaultRole = asset?.kind === "character" ? "face" : "view";
      const res = await fetch(`/api/projects/${projectId}/images`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageId,
          assetId: focusAssetId,
          role: defaultRole,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const msg = data.error || t("images.assignFailed");
        setPickerError(msg);
        throw new Error(msg);
      }
      setShowPickerModal(false);
      loadImages(false);
      onRefresh();
    } catch (err: any) {
      console.error("Failed to assign image:", err);
      setPickerError(err?.message || t("common.serverUnreachable"));
      throw err;
    }
  };

  const loadImages = useCallback(async (isInitial = false) => {
    const requestId = ++loadRequest.current;
    try {
      if (isInitial) setLoading(true);
      setLoadError(null);
      const params = new URLSearchParams();
      if (focusAssetId) {
        params.set("assetId", focusAssetId);
      } else {
        params.set("filter", filter);
        params.set("limit", String(pageSize));
        params.set("offset", String(page * pageSize));
        params.set("q", searched);
      }
      const data = await queryClient.fetchQuery({
        queryKey: ["project-media", "images", projectId, focusAssetId || filter, focusAssetId ? "folder" : `${searched}:${page * pageSize}:${pageSize}`],
        staleTime: isInitial ? 15_000 : 0,
        queryFn: async () => {
          const res = await fetch(`/api/projects/${projectId}/images?${params.toString()}`);
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || t("images.loadFailed"));
          }
          return res.json();
        },
      });
      if (requestId !== loadRequest.current) return;
      if (data.images) setAllImages(data.images);
      setTotal(typeof data.total === "number" ? data.total : null);
      if (data.counts) setLibraryCounts(data.counts);
    } catch (err: any) {
      console.error("Failed to load project images:", err);
      if (requestId === loadRequest.current) {
        setLoadError(err?.message || t("images.loadServerFailed"));
      }
    } finally {
      if (requestId === loadRequest.current) setLoading(false);
    }
  }, [filter, focusAssetId, page, pageSize, projectId, queryClient, searched, t]);

  useEffect(() => {
    const reuseCache = lastRefresh.current === refreshTrigger;
    lastRefresh.current = refreshTrigger;
    loadImages(reuseCache);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a request counter, not a DOM ref: bumping its live value cancels any load still in flight.
    return () => { loadRequest.current++; };
  }, [loadImages, refreshTrigger]);

  // A page emptied by deletes steps back to the last page that still has items.
  useStepBackFromEmptyPage(library, focusAssetId ? null : total);

  useEffect(() => {
    setFilter("all");
    setQuery("");
  }, [focusAssetId]);

  const focusedAsset = focusAssetId ? allAssets.find((asset) => asset.id === focusAssetId) : null;

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;

    setUploading(true);
    setPickerError(null);
    setActionError(null);

    try {
      const result = await uploadMediaFiles(files, {
        projectId,
        focusAssetId,
      });

      if (result.failed.length > 0) {
        console.error("Some file uploads failed:", result.failed);
        const failMsg = result.failed.map((f) => `${f.file.name}: ${f.error}`).join("; ");
        setPickerError(failMsg);
        setActionError(failMsg);
      }

      if (result.uploaded.length > 0) {
        onRefresh();
        queryClient.invalidateQueries({ queryKey: ["project-media"] });
        if (result.counts.image > 0) {
          await loadImages(false);
        }
      }
    } catch (err: any) {
      console.error("Failed to upload files:", err);
      const msg = err?.message || t("library.uploadFailed");
      setPickerError(msg);
      setActionError(msg);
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

  const handleReusePrompt = (img: ProjectImageItem) => {
    if (!onTriggerGenerator) return;
    onTriggerGenerator(imageReuseOptions(img, allAssets));
  };

  const handleDeleteImage = async (imageId: string) => {
    setBulkNotice(null);
    setAllImages((prev) => prev.filter((img) => img.id !== imageId));
    selection.forget([imageId]);
    setSelectedImage(null);
    try {
      const { reason } = await trashMedia(projectId, [imageId]);
      if (reason) setBulkNotice(reason);
      onRefresh();
      await loadImages(false);
    } catch (err) {
      console.error("Failed to delete image:", err);
      setBulkNotice(t("images.deleteFailed"));
      await loadImages(false);
    }
  };

  const handleUnassignImage = async (imageId: string) => {
    setBulkNotice(null);
    if (focusAssetId) {
      setAllImages((prev) => prev.filter((img) => img.id !== imageId));
      selection.forget([imageId]);
      if (selectedImage?.id === imageId) setSelectedImage(null);
    }
    try {
      await callOp(projectId, "detach_image", { image_id: imageId });
      onRefresh();
      await loadImages(false);
    } catch (err: any) {
      setBulkNotice(err?.message || t("images.unassignFailed"));
      await loadImages(false);
    }
  };

  const handleBulkUnassignSelected = async () => {
    const idsToUnassign = Array.from(selection.selectedIds);
    if (idsToUnassign.length === 0) return;
    setBulkNotice(null);
    setAllImages((prev) => prev.filter((img) => !selection.selectedIds.has(img.id)));
    selection.clear();
    // detach_image, one still at a time; each is refused on its own and the rest still move.
    const refusals: string[] = [];
    for (const imageId of idsToUnassign) {
      try { await callOp(projectId, "detach_image", { image_id: imageId }); }
      catch (err: any) { refusals.push(err?.message || t("images.removeOneFailed")); }
    }
    if (refusals.length) setBulkNotice(t("images.partialRemove", { removed: idsToUnassign.length - refusals.length, kept: refusals.length, reason: refusals[0] }));
    onRefresh();
    await loadImages(false);
  };

  const handleRenameImage = async (img: ProjectImageItem, newName: string) => {
    if (!newName.trim() || newName.trim() === img.name) return;
    const res = await fetch(`/api/projects/${projectId}/images`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageId: img.id, name: newName.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setBulkNotice(data.error || t("images.renameFailed"));
      return;
    }
    setAllImages((prev) => prev.map((item) => (item.id === img.id ? { ...item, name: data.name } : item)));
    setSelectedImage((current) => (current?.id === img.id ? { ...current, name: data.name } : current));
  };

  const handleToggleFavorite = async (img: ProjectImageItem, favorite: boolean) => {
    try { await callOp(projectId, "set_favorite", { media_id: img.id, favorite: favorite }); }
    catch (err: any) { setBulkNotice(err?.message || t("images.favoriteFailed")); return; }
    setAllImages((items) =>
      items.map((item) =>
        item.id === img.id
          ? { ...item, is_favorite: favorite }
          : (img.asset_id && item.asset_id === img.asset_id && favorite ? { ...item, is_favorite: false } : item)
      )
    );
    setSelectedImage((item) => (item?.id === img.id ? { ...item, is_favorite: favorite } : item));
    onRefresh();
    await loadImages(false);
  };

  const handleBulkDeleteSelected = async () => {
    const idsToDelete = Array.from(selection.selectedIds);
    if (idsToDelete.length === 0) return;
    setDeletingBulk(true);
    setBulkNotice(null);
    // Optimistic UI update: instantly drop selected images
    setAllImages((prev) => prev.filter((img) => !selection.selectedIds.has(img.id)));
    selection.clear();
    setShowBulkDeleteModal(false);
    try {
      const { deleted, refused, reason } = await trashMedia(projectId, idsToDelete);
      if (refused) {
        setBulkNotice(t(refused === 1 ? "images.partialDelete_one" : "images.partialDelete_other", { deleted, refused, reason: reason ?? "" }));
      }
      onRefresh();
      await loadImages(false);
    } catch (err) {
      console.error("Failed to delete selected images:", err);
      setBulkNotice(t("images.bulkDeleteFailed"));
      await loadImages(false);
    } finally {
      setDeletingBulk(false);
    }
  };

  const { activeJobs, cancelJob } = useActiveJobs(projectId);

  const folderImages = focusAssetId ? allImages.filter((image) => image.asset_id === focusAssetId) : allImages;
  const unassignedCount = focusAssetId ? 0 : libraryCounts.unassigned;
  const characterCount = focusAssetId ? 0 : libraryCounts.character;
  const locationCount = focusAssetId ? 0 : libraryCounts.location;
  const objectCount = focusAssetId ? 0 : libraryCounts.object;
  const storyboardCount = focusAssetId ? 0 : libraryCounts.storyboard;

  const generatingImages = activeJobs.filter((job) => {
    if (job.type !== "image_generate") return false;
    // Work in progress heads the first page, where finished images land.
    if (!focusAssetId && page > 0) return false;
    if (focusAssetId) {
      return job.assetId === focusAssetId;
    }
    if (filter === "unassigned") {
      return !job.assetId;
    }
    if (filter === "character" || filter === "location" || filter === "object" || filter === "storyboard") {
      if (!job.assetId) return false;
      const targetAsset = allAssets.find((a) => a.id === job.assetId);
      return targetAsset?.kind === filter;
    }
    return true;
  });

  const visibleGeneratingImages = generatingImages.filter((job) =>
    matchesQuery(query, job.prompt, t("library.generating"), t("library.queued"))
  );

  const filteredImages = folderImages.filter((img) => {
    if (focusAssetId) return true;
    if (filter === "all") return true;
    if (filter === "unassigned") return !img.asset_id;
    return img.asset_kind === filter;
  });

  const visibleImages = filteredImages.filter((img) =>
    matchesQuery(query, img.name, img.asset_name, img.role, img.label, img.prompt)
  );

  const handleTabChange = (newFilter: "all" | "unassigned" | "character" | "location" | "object" | "storyboard") => {
    if (newFilter !== filter) {
      setAllImages([]);
      setLoading(true);
    }
    setFilter(newFilter);
    selection.exit();
    setBulkNotice(null);
  };

  return (
    <div
      className="flex flex-col h-full bg-bg relative"
      {...dropProps}
    >
      {/* Drag & Drop Visual Overlay */}
      {dragging && <FileDropOverlay title={focusedAsset ? t("library.dropToAdd", { name: focusedAsset.name }) : t("library.dropToUpload")} hint={t("images.autoSorted")} />}

      {/* Hidden File Input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*"
        onChange={handleUpload}
        className="hidden"
      />

      {/* Header bar */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3 p-4 md:px-6 border-b border-hairline bg-surface-1/40 flex-none">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            {focusAssetId && onClearFocusAsset ? (
              <button
                type="button"
                onClick={onClearFocusAsset}
                className="inline-flex items-center gap-1.5 text-xs text-ink-dim hover:text-ink transition-colors"
              >
                <Icon.chevron size={12} strokeWidth={ICON_STROKE} className="rotate-90 flex-none" />
                <span className="truncate">{folderTitle || t("images.title")}</span>
              </button>
            ) : (
              <>
                <Icon.image size={18} strokeWidth={ICON_STROKE} className="text-accent" />
                <h1 className="whitespace-nowrap text-sm font-medium text-ink">{t("images.title")}</h1>
              </>
            )}
            <span className="text-2xs font-mono text-ink-faint px-2 py-0.5 rounded-full bg-surface-2">
              {focusAssetId ? folderImages.length : total ?? libraryCounts[filter]}
            </span>
          </div>

          {/* Filter tabs */}
          {!focusAssetId && (
            <div className="flex items-center gap-1 whitespace-nowrap bg-surface-2/60 p-0.5 rounded-block border border-hairline text-2xs">
              <button
                type="button"
                onClick={() => handleTabChange("all")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "all" ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("images.tab.all", { count: libraryCounts.all })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("character")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "character" ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("images.tab.characters", { count: characterCount })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("location")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "location" ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("images.tab.locations", { count: locationCount })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("object")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "object" ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("images.tab.objects", { count: objectCount })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("storyboard")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "storyboard" ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("images.tab.storyboards", { count: storyboardCount })}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange("unassigned")}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filter === "unassigned" ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
                }`}
              >
                {t("images.tab.unassigned", { count: unassignedCount })}
              </button>
            </div>
          )}
        </div>

        {/* Right side: Search, Bulk Mode, Framing selector, Generate, Choose, Upload */}
        <div className="flex items-center gap-2.5 whitespace-nowrap sm:ml-auto">
          <SearchField value={query} onChange={setQuery} placeholder={t("images.search")} />

          {visibleImages.length > 0 && (
            <BulkModeToggle selection={selection} visibleIds={visibleImages.map((img) => img.id)} />
          )}

          {focusAssetId && (
            <button
              type="button"
              onClick={() => {
                setPickerError(null);
                setShowPickerModal(true);
              }}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all cursor-pointer"
            >
              <Icon.plus size={13} strokeWidth={ICON_STROKE} />
              <span>{t("common.add")}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all disabled:opacity-50 cursor-pointer"
          >
            {uploading ? (
              <Icon.spinner size={13} className="animate-spin" />
            ) : (
              <Icon.upload size={13} strokeWidth={ICON_STROKE} />
            )}
            <span>{uploading ? t("library.uploading") : t("library.upload")}</span>
          </button>
        </div>
      </div>

      {!focusAssetId && total !== null && total > 0 && (
        <MediaPager page={page} pageSize={pageSize} total={total} onPage={showPage} density={density} onDensity={setDensity} />
      )}
      <div ref={gridScroll} className="flex-1 overflow-y-auto p-4 md:p-6 pb-40">
        {actionError && (
          <div className="mb-4 p-3 rounded-block bg-fail-soft text-fail border border-fail/20 text-xs flex items-center justify-between">
            <span>{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} aria-label={t("common.close")} className="p-1 hover:opacity-70">
              <Icon.close size={14} />
            </button>
          </div>
        )}
        {loadError && (
          <div className="mb-4 p-3 rounded-block bg-fail-soft text-fail border border-fail/20 text-xs flex items-center justify-between">
            <span>{loadError}</span>
            <button type="button" onClick={() => loadImages(true)} className="underline hover:opacity-70">
              {t("library.retry")}
            </button>
          </div>
        )}

        <div className={focusAssetId ? "grid gap-6 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)]" : ""}>
          {focusAssetId && focusedAsset && (
            <aside className="self-start rounded-block border border-hairline bg-surface-1/70 p-5 lg:sticky lg:top-0">
              <h2 className="mb-5 text-xs uppercase tracking-wider text-ink-dim">{t("images.details")}</h2>
              <AssetEditPanel projectId={projectId} asset={focusedAsset} onSaved={() => { onRefresh(); loadImages(true); }} />
            </aside>
          )}
        {/* Main Image Grid */}
      <div className="min-w-0">
        {/* A new page or search keeps the current one on screen until its answer replaces it. */}
        {loading && allImages.length === 0 ? (
          <div className="flex items-center justify-center h-48 text-xs text-ink-faint">
            {t("images.loading")}
          </div>
        ) : folderImages.length === 0 && visibleGeneratingImages.length === 0 && !query.trim() ? (
          <div className="py-16 text-center flex flex-col items-center justify-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-surface-2 border border-hairline flex items-center justify-center text-ink-faint">
              <Icon.image size={20} strokeWidth={ICON_STROKE} />
            </div>
            <div>
              <p className="text-sm font-medium text-ink">{t("images.empty")}</p>
            </div>
            {focusAssetId && onTriggerGenerator && (
              <div className="flex items-center flex-wrap gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={handleGenerateClick}
                  className="px-4 py-2 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink border border-hairline transition-colors flex items-center gap-2 cursor-pointer"
                >
                  <Icon.generate size={13} strokeWidth={ICON_STROKE} className="text-accent" />
                  <span>{t("common.generate")}</span>
                </button>
              </div>
            )}
          </div>
        ) : visibleImages.length === 0 && visibleGeneratingImages.length === 0 ? (
          <NoSearchResults query={query} noun={filter === "all" ? t("images.nouns") : NOUNS_KEYS[filter] ? t(NOUNS_KEYS[filter]) : filter} />
        ) : (
          <div className={mediaGrid(aspectRatio, focusAssetId ? "large" : density)}>
            {visibleGeneratingImages.map((job) => (
              <GeneratingCard
                key={job.id}
                job={job}
                aspectRatio={aspectRatio}
                onCancel={cancelJob}
              />
            ))}
            {visibleImages.map((img) => {
              const mediaUrl = mediaRequestUrl(img.file_path);

              const menuItems: MediaCardMenuItem[] = [
                {
                  label: t("library.download"),
                  icon: Icon.download,
                  href: mediaUrl,
                  download: true,
                },
                ...(focusAssetId
                  ? [
                      {
                        label: t("images.remove"),
                        icon: Icon.remove,
                        onClick: () => handleUnassignImage(img.id),
                      },
                    ]
                  : []),
                {
                  label: t("library.delete"),
                  icon: Icon.delete,
                  tone: "danger",
                  onClick: () => confirmDelete.ask(() => handleDeleteImage(img.id)),
                },
              ];

              const referenceThumbs = (img.reference_images || []).map((filePath, i) => ({
                url: stillPreviewUrl(filePath),
                label: t("assets.refNumber", { number: i + 1 }),
              }));

              const isSelectable = selection.active;
              const isChecked = selection.isSelected(img.id);

              return (
                <MediaCard
                  key={img.id}
                  aspectRatio={aspectRatio}
                  imgSrc={mediaRequestUrl(img.file_path, img.modified_ms ?? img.created_at)}
                  title={mediaName(img.name)}
                  reviewScore={img.review_score}
                  isFavorite={Boolean(img.is_favorite)}
                  onToggleFavorite={(fav) => handleToggleFavorite(img, fav)}
                  referenceThumbs={referenceThumbs.length > 0 ? referenceThumbs : undefined}
                  onReusePrompt={img.prompt ? () => handleReusePrompt(img) : undefined}
                  selectable={isSelectable}
                  isChecked={isChecked}
                  onToggleCheck={() => selection.toggle(img.id)}
                  onClick={isSelectable ? () => selection.toggle(img.id) : () => setSelectedImage(img)}
                  menuItems={menuItems}
                />
              );
            })}
          </div>
        )}

        {selection.active && visibleImages.length > 0 && (
          <BulkActionBar
            selection={selection}
            visibleCount={visibleImages.length}
            noun={t("images.noun")}
            pluralNoun={t("images.nouns")}
            actionLabel={t("library.deleteSelected")}
            busy={deletingBulk}
            onAct={() => setShowBulkDeleteModal(true)}
            secondaryAction={
              focusAssetId
                ? {
                    label: t("images.removeSelected"),
                    icon: Icon.remove,
                    onClick: handleBulkUnassignSelected,
                  }
                : undefined
            }
          />
        )}

        {bulkNotice && (
          <p className="mt-4 text-xs text-warn">{bulkNotice}</p>
        )}

      </div>
      </div>
      </div>

      {selectedImage && (() => {
        const mediaUrl = mediaRequestUrl(selectedImage.file_path);
        const formattedLabel = formatImageLabel(selectedImage.asset_name, selectedImage.role, selectedImage.label);
        const isLightboxFav = Boolean(selectedImage.is_favorite);

        const lightboxActions: MediaLightboxAction[] = [
          {
            label: t("library.download"),
            icon: Icon.download,
            href: mediaUrl,
            download: true,
          },
          ...(focusAssetId
            ? [
                {
                  label: t("images.remove"),
                  icon: Icon.remove,
                  onClick: () => {
                    handleUnassignImage(selectedImage.id);
                    setSelectedImage(null);
                  },
                },
              ]
            : []),
          {
            label: t("library.delete"),
            icon: Icon.delete,
            tone: "danger" as const,
            onClick: () => {
              const id = selectedImage.id;
              confirmDelete.ask(async () => { await handleDeleteImage(id); setSelectedImage(null); });
            },
          },
        ];

        const position = visibleImages.findIndex((img) => img.id === selectedImage.id);
        return (
          <MediaLightbox
            isOpen={!!selectedImage}
            onClose={() => setSelectedImage(null)}
            title={selectedImage.name}
            imgSrc={mediaUrl}
            projectId={projectId}
            mediaId={selectedImage.id}
            onPrev={position > 0 ? () => setSelectedImage(visibleImages[position - 1]) : null}
            onNext={position >= 0 && position < visibleImages.length - 1 ? () => setSelectedImage(visibleImages[position + 1]) : null}
            isFavorite={isLightboxFav}
            info={{
              filename: selectedImage.file_path.split("/").pop() || selectedImage.name,
              created_at: selectedImage.created_at,
              width: selectedImage.width,
              height: selectedImage.height,
              source: selectedImage.source || t("images.uploadedImage"),
              prompt: selectedImage.prompt,
              label: formattedLabel,
            }}
            onRename={(newName) => handleRenameImage(selectedImage, newName)}
            onToggleFavorite={(fav) => {
              handleToggleFavorite(selectedImage, fav);
              setSelectedImage({ ...selectedImage, is_favorite: fav });
            }}
            onReusePrompt={
              selectedImage.prompt
                ? () => {
                    handleReusePrompt(selectedImage);
                    setSelectedImage(null);
                  }
                : undefined
            }
            actions={lightboxActions}
          />
        );
      })()}

      {confirmDelete.modal}
      {showBulkDeleteModal && (
        <BulkConfirmModal
          title={t("images.bulkTitle")}
          body={tx(selection.selectedIds.size === 1 ? "images.bulkBody_one" : "images.bulkBody_other", { count: <strong>{selection.selectedIds.size}</strong> })}
          confirmLabel={t("library.deleteSelected")}
          busyLabel={t("common.deleting")}
          busy={deletingBulk}
          count={selection.selectedIds.size}
          onCancel={() => setShowBulkDeleteModal(false)}
          onConfirm={handleBulkDeleteSelected}
        />
      )}

      {showPickerModal && focusAssetId && (
        <UnifiedMediaPickerModal
          isOpen={showPickerModal}
          onClose={() => setShowPickerModal(false)}
          projectId={projectId}
          projectName={allAssets.find((a) => a.id === focusAssetId)?.name}
          title={t("images.addTo", { name: allAssets.find((a) => a.id === focusAssetId)?.name || t("images.asset") })}
          allowedKinds={["image"]}
          unassignedOnly={true}
          actionLabel={t("common.add")}
          error={pickerError}
          onAdd={async (items) => {
            if (items.length > 0) {
              await handleAssignImage(items[0].id);
            }
          }}
        />
      )}
    </div>
  );
}
