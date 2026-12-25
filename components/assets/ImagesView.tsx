"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { MediaLightbox } from "../ui/MediaLightbox";
import type { AttachedReference, GeneratorMode } from "../workspace/create-bar/model";
import { mediaGrid } from "../ui/frame";
import { MediaPager, useLibraryPage, useStepBackFromEmptyPage } from "../ui/MediaPager";
import { ActionError } from "../ui/ActionError";
import { FileDropOverlay } from "../ui/FileDrop";
import { FilterTabs } from "../ui/FilterTabs";
import { mediaMenu } from "../ui/media-menu";
import { stackAround, stackBadge, StackFrame, stackHistory } from "../ui/MediaStack";
import { useMediaActions } from "../ui/useMediaActions";
import { useMediaUpload } from "../ui/useMediaUpload";
import { useDebounced } from "../ui/useDebounced";
import { HeaderAction } from "../ui/HeaderAction";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { MediaCard } from "../ui/MediaCard";
import { formatImageLabel } from "@/src/media/roles";
import { BulkActionBar, BulkConfirmModal, BulkModeToggle, useBulkSelection, useConfirmDelete } from "../ui/bulkSelection";
import { UnifiedMediaPickerModal } from "../ui/UnifiedMediaPickerModal";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveJobs } from "../ui/queue-state";
import { GeneratingCard } from "../ui/GeneratingCard";
import { mediaRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { AssetEditPanel } from "./AssetEditPanel";
import { imageReuseOptions } from "./image-reuse";
import { useMediaName } from "@/components/ui/media-names";
import { chainMembersFor, searchTakeChains, stackFileIds, type AssociatedTarget } from "../sequence/take-chains";
import { useT, useTx, type MessageKey } from "@/src/i18n";

const NOUNS_KEYS: Record<string, MessageKey> = {
  character: "assets.nouns.character",
  location: "assets.nouns.location",
  object: "assets.nouns.object",
  storyboard: "assets.nouns.storyboard",
};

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
  parent_image_id?: string | null;
  parent_name?: string | null;
  blocked_by?: string[];
}

type ImagesFilter = "all" | "character" | "location" | "object" | "storyboard" | "unassigned";
const FILTERS: Array<{ value: ImagesFilter; label: MessageKey }> = [
  { value: "all", label: "images.tab.all" },
  { value: "character", label: "images.tab.characters" },
  { value: "location", label: "images.tab.locations" },
  { value: "object", label: "images.tab.objects" },
  { value: "storyboard", label: "images.tab.storyboards" },
  { value: "unassigned", label: "images.tab.unassigned" },
];

interface ImagesViewProps {
  projectId: string;
  /** The page's heading: its section's tabs. */
  heading?: React.ReactNode;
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
  onNavigateAssociated?: (target: AssociatedTarget) => void;
}

export function ImagesView({
  projectId,
  heading,
  aspectRatio = "16:9",
  allAssets,
  onRefresh,
  refreshTrigger,
  focusAssetId,
  folderTitle,
  onClearFocusAsset,
  onTriggerGenerator,
  onNavigateAssociated,
}: ImagesViewProps) {
  const t = useT();
  const confirmDelete = useConfirmDelete();
  const mediaName = useMediaName();
  const tx = useTx();
  const [allImages, setAllImages] = useState<ProjectImageItem[]>([]);
  const [loading, setLoading] = useState(true);
  // How many images the library's query holds; the grid shows one numbered page of them.
  const [total, setTotal] = useState<number | null>(null);
  const [filter, setFilter] = useState<ImagesFilter>("all");
  const [selectedImage, setSelectedImage] = useState<ProjectImageItem | null>(null);
  const [query, setQuery] = useState("");
  const [hoveredChainId, setHoveredChainId] = useState<string | null>(null);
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

  const loadImages = useCallback(
    async (isInitial = false) => {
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
          queryKey: [
            "project-media",
            "images",
            projectId,
            focusAssetId || filter,
            focusAssetId ? "folder" : `${searched}:${page * pageSize}:${pageSize}`,
          ],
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
      } catch (err: any) {
        console.error("Failed to load project images:", err);
        if (requestId === loadRequest.current) {
          setLoadError(err?.message || t("images.loadServerFailed"));
        }
      } finally {
        if (requestId === loadRequest.current) setLoading(false);
      }
    },
    [filter, focusAssetId, page, pageSize, projectId, queryClient, searched, t],
  );

  useEffect(() => {
    const reuseCache = lastRefresh.current === refreshTrigger;
    lastRefresh.current = refreshTrigger;
    loadImages(reuseCache);
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- a request counter, not a DOM ref: bumping its live value cancels any load still in flight.
      loadRequest.current++;
    };
  }, [loadImages, refreshTrigger]);

  // A page emptied by deletes steps back to the last page that still has items.
  useStepBackFromEmptyPage(library, focusAssetId ? null : total);

  useEffect(() => {
    setFilter("all");
    setQuery("");
  }, [focusAssetId]);

  const focusedAsset = focusAssetId ? allAssets.find((asset) => asset.id === focusAssetId) : null;

  const { uploading, handleUpload, dragging, dropProps } = useMediaUpload({
    projectId,
    focusAssetId,
    onRefresh,
    setError: setActionError,
    onUploaded: async (counts) => {
      if (counts.image > 0) await loadImages(false);
    },
  });

  const handleReusePrompt = (img: ProjectImageItem) => {
    if (!onTriggerGenerator) return;
    onTriggerGenerator(imageReuseOptions(img, allAssets));
  };

  const actions = useMediaActions({
    projectId,
    drop: (ids) => {
      const gone = new Set(ids);
      setAllImages((items) => items.filter((item) => !gone.has(item.id)));
      setSelectedImage((item) => (item && gone.has(item.id) ? null : item));
      selection.forget(ids);
    },
    patch: (id, fields) => {
      setAllImages((items) => {
        // A folder has one favorite: a new one replaces it.
        const folder = fields.is_favorite ? items.find((item) => item.id === id)?.asset_id : null;
        return items.map((item) =>
          item.id === id ? { ...item, ...fields } : folder && item.asset_id === folder ? { ...item, is_favorite: false } : item,
        );
      });
      setSelectedImage((item) => (item?.id === id ? { ...item, ...fields } : item));
    },
    reload: () => loadImages(false),
    onRefresh,
    setNotice: setBulkNotice,
  });

  const handleDelete = (ids: string[]) => actions.trash(ids, t("images.deleteFailed"));
  const handleUnassign = (ids: string[]) => actions.detach(ids, t("images.unassignFailed"));

  const handleToggleFavorite = async (img: ProjectImageItem, favorite: boolean) => {
    if (await actions.favorite(img.id, favorite, t("images.favoriteFailed"))) await loadImages(false);
  };

  const handleBulkDelete = async () => {
    setDeletingBulk(true);
    setShowBulkDeleteModal(false);
    selection.clear();
    await actions.trash(pickedFiles, t("images.bulkDeleteFailed"));
    setDeletingBulk(false);
  };

  const { activeJobs, cancelJob } = useActiveJobs(projectId);

  const folderImages = focusAssetId ? allImages.filter((image) => image.asset_id === focusAssetId) : allImages;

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
    matchesQuery(query, job.prompt, t("library.generating"), t("library.queued")),
  );

  const filteredImages = folderImages.filter((img) => {
    if (focusAssetId) return true;
    if (filter === "all") return true;
    if (filter === "unassigned") return !img.asset_id;
    return img.asset_kind === filter;
  });

  const matchesSearch = (img: ProjectImageItem) => matchesQuery(query, img.name, img.asset_name, img.role, img.label, img.prompt);
  const imageStacks = searchTakeChains(filteredImages, matchesSearch);
  // Bulk mode ticks a whole stack, by its chain.
  const pickedFiles = stackFileIds(filteredImages, selection.selectedIds);

  const handleTabChange = (newFilter: ImagesFilter) => {
    if (newFilter !== filter) {
      setAllImages([]);
      setLoading(true);
    }
    setFilter(newFilter);
    selection.exit();
    setBulkNotice(null);
  };

  return (
    <div className="flex flex-col h-full bg-bg relative" {...dropProps}>
      {/* Drag & Drop Visual Overlay */}
      {dragging && (
        <FileDropOverlay
          title={focusedAsset ? t("library.dropToAdd", { name: focusedAsset.name }) : t("library.dropToUpload")}
          hint={t("images.autoSorted")}
        />
      )}

      {/* Hidden File Input */}
      <input ref={fileInputRef} type="file" multiple accept="image/*" onChange={handleUpload} className="hidden" />

      {/* Header bar: one row. A long folder name gives way first; it wraps only in a window too narrow for its controls. */}
      <div
        className={`flex flex-wrap items-center justify-between gap-3 p-4 md:px-6 border-b border-hairline bg-surface-1/40 flex-none ${focusAssetId ? "md:flex-nowrap" : ""}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex min-w-0 items-center gap-2">
            {focusAssetId && onClearFocusAsset ? (
              <button
                type="button"
                onClick={onClearFocusAsset}
                title={folderTitle}
                className="inline-flex min-w-0 items-center gap-1.5 text-xs text-ink-dim hover:text-ink transition-colors"
              >
                <Icon.chevron size={12} strokeWidth={ICON_STROKE} className="rotate-90 flex-none" />
                <span className="truncate">{folderTitle || t("images.title")}</span>
              </button>
            ) : (
              heading
            )}
            {focusAssetId && focusedAsset && (
              <AssetEditPanel
                projectId={projectId}
                asset={focusedAsset}
                onSaved={() => {
                  onRefresh();
                  loadImages(true);
                }}
                onNavigateAssociated={onNavigateAssociated}
              />
            )}
          </div>

          {/* Filter tabs */}
          {!focusAssetId && (
            <FilterTabs tabs={FILTERS.map((option) => ({ ...option, label: t(option.label) }))} value={filter} onChange={handleTabChange} />
          )}
        </div>

        {/* Right side: Search, then the actions */}
        <div className="ml-auto flex flex-none items-center gap-2">
          <SearchField value={query} onChange={setQuery} placeholder={t("images.search")} className="relative w-44" />

          {imageStacks.length > 0 && <BulkModeToggle selection={selection} visibleIds={imageStacks.map((entry) => entry.chainId)} />}

          {focusAssetId && (
            <HeaderAction
              icon={Icon.plus}
              label={t("common.add")}
              onClick={() => {
                setPickerError(null);
                setShowPickerModal(true);
              }}
            />
          )}

          <HeaderAction
            icon={uploading ? Icon.spinner : Icon.upload}
            label={uploading ? t("library.uploading") : t("library.upload")}
            busy={uploading}
            onClick={() => fileInputRef.current?.click()}
          />
        </div>
      </div>

      {!focusAssetId && total !== null && total > 0 && (
        <MediaPager page={page} pageSize={pageSize} total={total} onPage={showPage} density={density} onDensity={setDensity} />
      )}
      <div ref={gridScroll} className="flex-1 overflow-y-auto p-4 md:p-6 pb-40">
        <ActionError message={actionError} onClose={() => setActionError(null)} />
        {loadError && (
          <div className="mb-4 p-3 rounded-block bg-fail-soft text-fail border border-fail/20 text-xs flex items-center justify-between">
            <span>{loadError}</span>
            <button type="button" onClick={() => loadImages(true)} className="underline hover:opacity-70">
              {t("library.retry")}
            </button>
          </div>
        )}

        <div>
          {/* Main Image Grid */}
          <div className="min-w-0">
            {/* A new page or search keeps the current one on screen until its answer replaces it. */}
            {loading && allImages.length === 0 ? (
              <div className="flex items-center justify-center h-48 text-xs text-ink-faint">{t("images.loading")}</div>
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
            ) : imageStacks.length === 0 && visibleGeneratingImages.length === 0 ? (
              <NoSearchResults
                query={query}
                noun={filter === "all" ? t("images.nouns") : NOUNS_KEYS[filter] ? t(NOUNS_KEYS[filter]) : filter}
              />
            ) : (
              <div className={mediaGrid(aspectRatio, focusAssetId ? "large" : density)}>
                {visibleGeneratingImages.map((job) => (
                  <GeneratingCard key={job.id} job={job} aspectRatio={aspectRatio} onCancel={cancelJob} />
                ))}
                {imageStacks.map((entry) => {
                  const { item: img, chainId, chainSize } = entry;
                  const ask = (ids: string[]) => confirmDelete.ask(() => handleDelete(ids), ids.length);
                  const referenceThumbs = (img.reference_images || []).map((filePath, i) => ({
                    url: stillPreviewUrl(filePath),
                    label: t("assets.refNumber", { number: i + 1 }),
                  }));

                  return (
                    <StackFrame key={img.id} entry={entry} hovered={hoveredChainId} onHover={setHoveredChainId}>
                      {(ringClass) => (
                        <MediaCard
                          aspectRatio={aspectRatio}
                          imgSrc={mediaRequestUrl(img.file_path, img.modified_ms ?? img.created_at)}
                          badge={stackBadge(entry, t)}
                          title={mediaName(img.name)}
                          reviewScore={img.review_score}
                          isFavorite={Boolean(img.is_favorite)}
                          onToggleFavorite={(fav) => handleToggleFavorite(img, fav)}
                          referenceThumbs={referenceThumbs.length > 0 ? referenceThumbs : undefined}
                          onReusePrompt={img.prompt ? () => handleReusePrompt(img) : undefined}
                          selectable={selection.active}
                          isChecked={selection.isSelected(chainId)}
                          onToggleCheck={() => selection.toggle(chainId)}
                          onClick={selection.active ? () => selection.toggle(chainId) : () => setSelectedImage(img)}
                          menuItems={mediaMenu(t, {
                            url: mediaRequestUrl(img.file_path),
                            blockedBy: img.blocked_by,
                            onRemove: focusAssetId ? () => handleUnassign([img.id]) : undefined,
                            onDelete: () => ask([img.id]),
                            stack: {
                              count: chainSize,
                              onDelete: () => ask(chainMembersFor(allImages, img.id).map((member) => member.item.id)),
                            },
                          })}
                          className={ringClass}
                        />
                      )}
                    </StackFrame>
                  );
                })}
              </div>
            )}

            {selection.active && imageStacks.length > 0 && (
              <BulkActionBar
                selection={selection}
                visibleCount={imageStacks.length}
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
                        onClick: () => {
                          selection.clear();
                          void handleUnassign(pickedFiles);
                        },
                      }
                    : undefined
                }
              />
            )}

            {bulkNotice && <p className="mt-4 text-xs text-warn">{bulkNotice}</p>}
          </div>
        </div>
      </div>

      {selectedImage &&
        (() => {
          const { versions, versionIds, previous, next } = stackAround(imageStacks, allImages, selectedImage.id);
          return (
            <MediaLightbox
              isOpen
              onClose={() => setSelectedImage(null)}
              title={selectedImage.name}
              imgSrc={mediaRequestUrl(selectedImage.file_path)}
              projectId={projectId}
              mediaId={selectedImage.id}
              onPrev={previous && (() => setSelectedImage(previous))}
              onNext={next && (() => setSelectedImage(next))}
              history={stackHistory(
                versions,
                (item) => ({
                  title: item.name,
                  thumb: mediaRequestUrl(item.file_path, item.modified_ms ?? item.created_at),
                  prompt: item.prompt,
                  created_at: item.created_at,
                  isFavorite: Boolean(item.is_favorite),
                }),
                t,
              )}
              onSelectHistory={(id) => {
                const target = allImages.find((img) => img.id === id);
                if (target) setSelectedImage(target);
              }}
              onDeleteStack={versions.length > 1 ? () => confirmDelete.ask(() => handleDelete(versionIds), versionIds.length) : undefined}
              onNavigateAssociated={onNavigateAssociated}
              isFavorite={Boolean(selectedImage.is_favorite)}
              info={{
                filename: selectedImage.file_path.split("/").pop() || selectedImage.name,
                created_at: selectedImage.created_at,
                width: selectedImage.width,
                height: selectedImage.height,
                source: selectedImage.source || t("images.uploadedImage"),
                prompt: selectedImage.prompt,
                label: formatImageLabel(selectedImage.asset_name, selectedImage.role, selectedImage.label),
              }}
              onRename={async (name) => {
                await actions.rename(selectedImage, name, t("images.renameFailed"));
              }}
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
              actions={mediaMenu(t, {
                url: mediaRequestUrl(selectedImage.file_path),
                blockedBy: selectedImage.blocked_by,
                onRemove: focusAssetId ? () => handleUnassign([selectedImage.id]) : undefined,
                onDelete: () => confirmDelete.ask(() => handleDelete([selectedImage.id])),
              })}
            />
          );
        })()}

      {confirmDelete.modal}
      {showBulkDeleteModal && (
        <BulkConfirmModal
          title={t("images.bulkTitle")}
          body={tx(
            pickedFiles.length > selection.selectedIds.size
              ? "library.bulkBodyVersions"
              : pickedFiles.length === 1
                ? "images.bulkBody_one"
                : "images.bulkBody_other",
            { count: <strong>{pickedFiles.length}</strong> },
          )}
          confirmLabel={t("library.deleteSelected")}
          busyLabel={t("common.deleting")}
          busy={deletingBulk}
          count={pickedFiles.length}
          onCancel={() => setShowBulkDeleteModal(false)}
          onConfirm={handleBulkDelete}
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
