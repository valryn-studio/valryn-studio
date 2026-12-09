"use client";

import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { pickerItemFromUpload } from "./picker-upload";
import { Icon, ICON_STROKE } from "./icons";
import { SearchField } from "./SearchField";
import { useDialogFocus } from "./useDialogFocus";
import { togglePickerSelection, selectUploadedItem, reconcilePickerItems, resolveConfirmedSelections } from "./picker-selection";
import { useT, type MessageKey } from "@/src/i18n";

const KIND_KEYS: Record<string, MessageKey> = {
  image: "media.kind.image", video: "media.kind.video", audio: "media.kind.audio",
  character: "assets.noun.character", location: "assets.noun.location", object: "assets.noun.object", storyboard: "assets.noun.storyboard",
};

export interface UnifiedMediaItem {
  id: string;
  kind: "image" | "video" | "audio";
  name: string;
  url: string;
  filePath: string;
  thumbUrl?: string | null;
  role?: string | null;
  assetId?: string | null;
  assetName?: string | null;
  assetKind?: "character" | "location" | "object" | "storyboard" | string | null;
  duration_s?: number | null;
  width?: number | null;
  height?: number | null;
  prompt?: string | null;
  created_at: string;
  source?: string | null;
}

export interface UnifiedMediaPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  projectName?: string;
  title?: string;
  /** Allowed media types. If ['image'], video and audio are excluded. Default: ['image', 'video', 'audio'] */
  allowedKinds?: Array<"image" | "video" | "audio">;
  /** Initial category: 'all' | 'image' | 'video' | 'audio' | 'character' | 'location' | 'object' | 'upload' */
  initialCategory?: string;
  /** Label on the primary action button (e.g. "Add to Prompt", "Add to Asset", "Add") */
  actionLabel?: string;
  /** Whether multiple items can be selected at once. Default false */
  multiSelect?: boolean;
  /** Currently selected IDs if pre-selected */
  initialSelectedIds?: string[];
  /** Whether to restrict results to unassigned media only */
  unassignedOnly?: boolean;
  /** Restrict selection to items eligible for this asset (already owned or unassigned) */
  targetAssetId?: string;
  /** Callback when user clicks Add */
  onAdd: (selectedItems: UnifiedMediaItem[]) => void | Promise<void>;
  /** Error message to display */
  error?: string | null;
}

export function UnifiedMediaPickerModal({
  isOpen,
  onClose,
  projectId,
  projectName,
  title: titleProp,
  allowedKinds = ["image", "video", "audio"],
  initialCategory = "all",
  actionLabel: actionLabelProp,
  multiSelect = false,
  initialSelectedIds = [],
  unassignedOnly = false,
  targetAssetId,
  onAdd,
  error: externalError,
}: UnifiedMediaPickerModalProps) {
  const t = useT();
  const title = titleProp ?? t("picker.title");
  const actionLabel = actionLabelProp ?? t("common.add");
  const kindLabel = (kind: string) => KIND_KEYS[kind] ? t(KIND_KEYS[kind]) : kind;
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose, isOpen);

  const [category, setCategory] = useState<string>(initialCategory);
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<"recent" | "oldest" | "name">("recent");
  const [items, setItems] = useState<UnifiedMediaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pendingInitialIdsRef = useRef<Set<string>>(new Set(initialSelectedIds));
  const [selectedItemsMap, setSelectedItemsMap] = useState<Map<string, UnifiedMediaItem>>(new Map());
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(externalError || null);
  /* The server truncated the answer, so the list is a window rather than the library. */
  const [hasMore, setHasMore] = useState(false);
  /* The search box, debounced before it becomes a request. */
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const selectedIds = useMemo(() => {
    const ids = new Set(selectedItemsMap.keys());
    for (const id of pendingInitialIdsRef.current) {
      ids.add(id);
    }
    return ids;
  }, [selectedItemsMap]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const initialSelectedIdsRef = useRef(initialSelectedIds);
  initialSelectedIdsRef.current = initialSelectedIds;
  const loadRequestRef = useRef(0);
  const initialSelectedIdsKey = initialSelectedIds.join(",");
  const allowedKindsKey = allowedKinds.join(",");

  // Sync external error without resetting user selections
  useEffect(() => {
    if (externalError) setError(externalError);
  }, [externalError]);

  useEffect(() => {
    if (!isOpen) return;
    setCategory(initialCategory);
    setQuery("");
    setDebouncedQuery("");
    setSortBy("recent");
    setItems([]);
    pendingInitialIdsRef.current = new Set(initialSelectedIdsRef.current);
    setSelectedItemsMap(new Map());
    setPreviewItemId(null);
    setHasMore(false);
    setError(externalError || null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- resets when the picker opens or its target changes; a later error is shown by its own effect.
  }, [isOpen, projectId, initialCategory, initialSelectedIdsKey, targetAssetId]);

  /*
    Category, search and the cap live on the server.

    This asked for the project's whole library and narrowed it in React, which
    made the picker the heaviest request in the app and made its search a filter
    over one page of a library the user could not see the rest of. It now asks
    for what the open tab and the search box describe.
  */
  const loadMedia = useCallback(async () => {
    if (!isOpen || !projectId) return;
    const reqId = ++loadRequestRef.current;
    setLoading(true);
    setError(null);
    try {
      const requestedKind = allowedKindsKey.includes(",") ? "all" : allowedKindsKey || "all";
      const search = new URLSearchParams({ kind: requestedKind, category, sort: sortBy });
      if (unassignedOnly) search.set("unassigned", "true");
      if (targetAssetId) search.set("targetAssetId", targetAssetId);
      if (debouncedQuery) search.set("q", debouncedQuery);
      const res = await fetch(`/api/projects/${projectId}/references?${search.toString()}`);
      const data = await res.json();
      if (reqId !== loadRequestRef.current) return;
      if (res.ok && data.items) {
        setItems(data.items);
        setHasMore(Boolean(data.has_more));
        setSelectedItemsMap((prevMap) => {
          const { nextMap, remainingInitialIds } = reconcilePickerItems(
            data.items,
            pendingInitialIdsRef.current,
            prevMap
          );
          pendingInitialIdsRef.current = remainingInitialIds;
          return nextMap;
        });
      } else {
        setError(data?.error || t("picker.loadFailed"));
      }
    } catch (err: any) {
      if (reqId === loadRequestRef.current) {
        console.error("Failed to load project media:", err);
        setError(t("picker.loadFailed"));
      }
    } finally {
      if (reqId === loadRequestRef.current) {
        setLoading(false);
      }
    }
  }, [allowedKindsKey, category, debouncedQuery, isOpen, projectId, sortBy, unassignedOnly, targetAssetId, t]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    loadMedia();
  }, [loadMedia]);

  // Set default preview item when items load or filter changes
  useEffect(() => {
    if (items.length > 0 && (!previewItemId || !items.some((i) => i.id === previewItemId))) {
      setPreviewItemId(items[0].id);
    }
  }, [items, previewItemId]);

  // Upload handler
  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const file = e.target.files[0];
    setUploading(true);
    setError(null);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const uploadUrl = file.type.startsWith("video/")
        ? `/api/projects/${projectId}/videos`
        : file.type.startsWith("audio/")
        ? `/api/projects/${projectId}/audio`
        : `/api/projects/${projectId}/assets/reference-upload`;

      const res = await fetch(uploadUrl, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (res.ok) {
        const uploadedItem = pickerItemFromUpload(data, file);

        if (!multiSelect) {
          pendingInitialIdsRef.current.clear();
        } else {
          pendingInitialIdsRef.current.delete(uploadedItem.id);
        }

        setSelectedItemsMap((prev) => selectUploadedItem(uploadedItem, prev, multiSelect));
        setPreviewItemId(uploadedItem.id);
        setItems((prev) => [uploadedItem, ...prev.filter((i) => i.id !== uploadedItem.id)]);
        loadMedia();
      } else {
        setError(data.error || t("picker.uploadFailed"));
      }
    } catch (err: any) {
      console.error("Upload failed:", err);
      setError(err.message || t("picker.uploadError"));
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  // Filter categories allowed by caller
  const availableCategories = useMemo(() => {
    const cats = [{ id: "all", label: t("picker.all"), icon: Icon.grid }];
    if (allowedKinds.includes("image")) {
      cats.push({ id: "image", label: t("nav.images"), icon: Icon.image });
    }
    if (allowedKinds.includes("video")) {
      cats.push({ id: "video", label: t("nav.videos"), icon: Icon.video });
    }
    if (allowedKinds.includes("audio")) {
      cats.push({ id: "audio", label: t("picker.voices"), icon: Icon.audio });
    }
    // Unassigned-only pickers never list filed media, so folder categories would always be empty.
    if (allowedKinds.includes("image") && !unassignedOnly) {
      cats.push({ id: "character", label: t("nav.characters"), icon: Icon.user });
      cats.push({ id: "location", label: t("nav.locations"), icon: Icon.location });
      cats.push({ id: "object", label: t("nav.objects"), icon: Icon.object });
      cats.push({ id: "storyboard", label: t("assets.heading.storyboard"), icon: Icon.storyboard });
    }
    cats.push({ id: "upload", label: t("picker.uploads"), icon: Icon.upload });
    return cats;
  }, [allowedKinds, unassignedOnly, t]);

  /*
    Sorting only.

    Category and search were applied here as well as on the server, and the two
    did not agree - "Uploads" matched `source === "upload"` in SQL and the
    substring "upload" anywhere in the path here, so a server-approved row could
    be hidden by the client that asked for it. The server decides membership;
    this decides order.
  */
  const filteredItems = useMemo(() => {
    return items
      .filter((item) => allowedKinds.includes(item.kind))
      .sort((a, b) => {
        if (sortBy === "name") return a.name.localeCompare(b.name);
        if (sortBy === "oldest") return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      });
  }, [items, allowedKinds, sortBy]);

  // Active preview item
  const activePreviewItem = useMemo(() => {
    if (!previewItemId) return filteredItems[0] || null;
    return filteredItems.find((i) => i.id === previewItemId) || filteredItems[0] || null;
  }, [filteredItems, previewItemId]);

  const isItemSelectable = useCallback(
    (item: UnifiedMediaItem): boolean => {
      if (targetAssetId && item.assetId && item.assetId !== targetAssetId) {
        return false;
      }
      return true;
    },
    [targetAssetId]
  );

  const toggleSelect = (item: UnifiedMediaItem) => {
    setPreviewItemId(item.id);
    if (!isItemSelectable(item)) return;
    pendingInitialIdsRef.current.delete(item.id);
    if (!multiSelect) {
      pendingInitialIdsRef.current.clear();
    }
    setSelectedItemsMap((prev) => togglePickerSelection(item, prev, multiSelect));
  };

  const handleConfirm = async () => {
    if (submitting) return;
    const selectedItems = resolveConfirmedSelections(selectedItemsMap).filter(isItemSelectable);
    if (selectedItems.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await onAdd(selectedItems);
      onClose();
    } catch (err: any) {
      console.error("Failed to add media:", err);
      setError(err?.message || t("picker.addFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  // Portalled to the body: opened from a panel (a character's Voice sample), an
  // ancestor's stacking context would otherwise draw the page above the dialog.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 md:p-6 bg-scrim backdrop-blur-md font-sans"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-5xl h-[85vh] bg-surface-1 border border-hairline rounded-2xl shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header */}
        <div className="px-6 py-4 border-b border-hairline flex items-center justify-between gap-4 bg-surface-1/95">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5 text-sm font-medium text-ink">
              <span>{projectName || title}</span>
              {projectName && <Icon.chevronDown size={14} className="text-ink-faint" />}
            </div>
          </div>

          <div className="flex items-center gap-3 flex-1 max-w-md justify-end">
            <div className="w-full max-w-xs">
              <SearchField value={query} onChange={setQuery} placeholder={t("picker.search")} />
            </div>

            <select
              aria-label={t("picker.sortBy")}
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              className="px-3 py-1.5 rounded-full bg-surface-2 text-xs text-ink-dim border border-hairline focus:outline-none focus:text-ink cursor-pointer focus:border-ink-faint"
            >
              <option value="recent">{t("picker.sortRecent")}</option>
              <option value="oldest">{t("picker.sortOldest")}</option>
              <option value="name">{t("picker.sortName")}</option>
            </select>

            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className="p-1.5 rounded-full text-ink-faint hover:text-ink hover:bg-surface-2 transition-colors cursor-pointer"
            >
              <Icon.close size={16} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        </div>

        {error && (
          <div className="mx-6 mt-3 p-3 rounded-xl bg-fail-soft text-fail border border-fail/20 text-xs flex items-center justify-between">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} aria-label={t("common.close")} className="text-fail/70 hover:text-fail">
              <Icon.close size={12} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        )}

        {/* 3-Column Body */}
        <div className="flex-1 flex overflow-hidden">
          {/* Column 1: Categories Sidebar */}
          <div className="w-48 border-r border-hairline p-3 flex flex-col justify-between bg-surface-1/50 shrink-0">
            <div className="space-y-1">
              {availableCategories.map((cat) => {
                const IconComponent = cat.icon;
                const isActive = category === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setCategory(cat.id)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs transition-all cursor-pointer ${
                      isActive
                        ? "bg-surface-2 text-ink font-medium shadow-sm border border-hairline"
                        : "text-ink-dim hover:text-ink hover:bg-surface-2/50"
                    }`}
                  >
                    <IconComponent size={14} strokeWidth={ICON_STROKE} className={isActive ? "text-accent" : "text-ink-faint"} />
                    <span>{cat.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Bottom Pinned Upload Button */}
            <div className="pt-3 border-t border-hairline">
              <input
                ref={fileInputRef}
                type="file"
                accept={allowedKinds.map((kind) => `${kind}/*`).join(",")}
                onChange={handleUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-all cursor-pointer disabled:opacity-50"
              >
                {uploading ? (
                  <Icon.spinner size={14} className="animate-spin text-accent" />
                ) : (
                  <Icon.upload size={14} strokeWidth={ICON_STROKE} />
                )}
                <span>{uploading ? t("picker.uploading") : t("picker.uploadMedia")}</span>
              </button>
            </div>
          </div>

          {/* Column 2: Items List / Browse */}
          <div className="w-80 border-r border-hairline overflow-y-auto p-3 space-y-1 shrink-0">
            {loading ? (
              <div className="py-16 text-center text-xs text-ink-faint flex flex-col items-center justify-center gap-2">
                <Icon.spinner size={16} className="animate-spin text-accent" />
                <span>{t("picker.loading")}</span>
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="py-16 text-center text-xs text-ink-faint px-4">
                {t("picker.empty")}
              </div>
            ) : (
              <>
              {hasMore && (
                /*
                  Say that this is a window, not the library. A truncated list
                  presented as a complete one is how "it is not in the picker"
                  becomes "it does not exist".
                */
                <div className="px-2 pb-2 text-2xs text-ink-faint">
                  {t("picker.recentOnly", { count: items.length })}
                </div>
              )}
              {filteredItems.map((item) => {
                const isSelected = selectedIds.has(item.id);
                const isPreviewing = activePreviewItem?.id === item.id;
                const selectable = isItemSelectable(item);

                return (
                  <div
                    key={item.id}
                    onClick={() => toggleSelect(item)}
                    role="button"
                    aria-pressed={isSelected}
                    aria-disabled={!selectable || undefined}
                    tabIndex={selectable ? 0 : -1}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                      e.preventDefault();
                      toggleSelect(item);
                    }}
                    className={`flex items-center gap-3 p-2.5 rounded-xl focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-faint transition-all border ${
                      !selectable
                        ? "opacity-50 cursor-not-allowed border-transparent bg-surface-1/30"
                        : "cursor-pointer " +
                          (isPreviewing
                            ? "bg-surface-2 border-ink-faint shadow-sm"
                            : isSelected
                            ? "bg-surface-2/60 border-accent/30"
                            : "border-transparent hover:bg-surface-2/40")
                    }`}
                  >
                    {/* Thumbnail */}
                    <div className="w-12 h-12 rounded-lg bg-surface-2 border border-hairline overflow-hidden shrink-0 flex items-center justify-center relative">
                      {item.thumbUrl || item.url ? (
                        item.kind === "video" ? (
                          <img src={item.thumbUrl || item.url} alt="" className="w-full h-full object-cover" />
                        ) : item.kind === "audio" ? (
                          <Icon.audio size={18} className="text-ink-faint" />
                        ) : (
                          <img src={item.thumbUrl || item.url} alt="" className="w-full h-full object-cover" />
                        )
                      ) : (
                        <Icon.image size={18} className="text-ink-faint" />
                      )}
                      {isSelected && (
                        <div className="absolute top-1 right-1 w-3.5 h-3.5 rounded-full bg-accent text-bg flex items-center justify-center text-2xs font-bold">
                          ✓
                        </div>
                      )}
                    </div>

                    {/* Metadata */}
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium text-ink truncate">{item.name}</p>
                      <p className="text-2xs text-ink-faint capitalize mt-0.5">
                        {item.assetKind ? `${kindLabel(item.assetKind)} · ` : ""}
                        {kindLabel(item.kind)}
                        {item.duration_s ? ` · ${Math.round(item.duration_s)}s` : ""}
                      </p>
                      {!selectable && (
                        <p className="text-2xs text-fail mt-0.5 truncate">
                          {t("picker.belongsTo", { name: item.assetName || t("picker.anotherAsset") })}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
              </>
            )}
          </div>

          {/* Column 3: Large Preview & Inspector Pane */}
          <div className="flex-1 p-6 flex flex-col justify-between overflow-y-auto bg-surface-1/30">
            {activePreviewItem ? (
              <div className="space-y-4">
                {/* Media Preview Player */}
                <div className="w-full max-h-[380px] min-h-[220px] rounded-2xl bg-black/40 border border-hairline overflow-hidden flex items-center justify-center p-2 relative shadow-inner">
                  {activePreviewItem.kind === "video" ? (
                    <video
                      controls
                      autoPlay
                      muted
                      loop
                      src={activePreviewItem.url}
                      className="max-h-[360px] w-auto max-w-full rounded-xl object-contain"
                    />
                  ) : activePreviewItem.kind === "audio" ? (
                    <div className="flex flex-col items-center justify-center p-8 space-y-4 w-full">
                      <div className="w-16 h-16 rounded-full bg-surface-2 flex items-center justify-center text-accent shadow-md">
                        <Icon.audio size={28} strokeWidth={ICON_STROKE} />
                      </div>
                      <audio controls src={activePreviewItem.url} className="w-full max-w-md" />
                    </div>
                  ) : (
                    <img
                      src={activePreviewItem.url}
                      alt={activePreviewItem.name}
                      className="max-h-[360px] w-auto max-w-full rounded-xl object-contain"
                    />
                  )}
                </div>

                {/* Details */}
                <div className="space-y-2 pt-2">
                  <h4 className="text-sm font-medium text-ink">{activePreviewItem.name}</h4>
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-ink-dim">
                    <span className="capitalize px-2 py-0.5 rounded-full bg-surface-2 border border-hairline">
                      {kindLabel(activePreviewItem.kind)}
                    </span>
                    {activePreviewItem.width && activePreviewItem.height && (
                      <span className="px-2 py-0.5 rounded-full bg-surface-2 border border-hairline">
                        {activePreviewItem.width} × {activePreviewItem.height}
                      </span>
                    )}
                    {activePreviewItem.duration_s && (
                      <span className="px-2 py-0.5 rounded-full bg-surface-2 border border-hairline">
                        {activePreviewItem.duration_s.toFixed(1)}s
                      </span>
                    )}
                    {activePreviewItem.assetName && (
                      <span className="px-2 py-0.5 rounded-full bg-surface-2 border border-hairline">
                        {activePreviewItem.assetName}
                      </span>
                    )}
                  </div>

                  {activePreviewItem.prompt && (
                    <div className="p-3 rounded-xl bg-surface-2 border border-hairline text-2xs text-ink-dim leading-relaxed mt-2">
                      <span className="text-ink font-medium block mb-1">{t("picker.prompt")}</span>
                      {activePreviewItem.prompt}
                    </div>
                  )}

                  {activePreviewItem && !isItemSelectable(activePreviewItem) && (
                    <div className="p-2.5 rounded-xl bg-fail-soft text-fail border border-fail/20 text-2xs flex items-center gap-2 mt-2">
                      <Icon.close size={14} strokeWidth={ICON_STROKE} className="shrink-0" />
                      <span>
                        {t("picker.assignedTo", { name: activePreviewItem.assetName || t("picker.anotherAsset") })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-xs text-ink-faint space-y-2">
                <Icon.image size={32} strokeWidth={ICON_STROKE} className="text-ink-faint/50" />
                <span>{t("picker.selectToPreview")}</span>
              </div>
            )}

            {/* Bottom Action Button */}
            <div className="pt-4 border-t border-hairline mt-auto">
              <button
                type="button"
                onClick={handleConfirm}
                disabled={selectedItemsMap.size === 0 || submitting}
                className="w-full py-3 px-6 rounded-full bg-ink text-bg hover:opacity-90 text-xs font-semibold tracking-wide transition-all shadow-lg cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                <span>
                  {submitting
                    ? t("picker.adding")
                    : multiSelect && selectedItemsMap.size > 1
                      ? t("picker.actionCount", { label: actionLabel, count: selectedItemsMap.size })
                      : actionLabel}
                </span>
                {submitting ? (
                  <Icon.spinner size={14} className="animate-spin" />
                ) : (
                  <Icon.arrowRight size={14} strokeWidth={ICON_STROKE} />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  , document.body);
}
