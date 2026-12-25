"use client";

import React, { useState } from "react";
import { Dialog } from "../ui/Dialog";
import { Icon, ICON_STROKE } from "../ui/icons";
import { frameClass, mediaGrid } from "../ui/frame";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { MediaCard, type MediaCardMenuItem } from "../ui/MediaCard";
import { mediaRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { callOp } from "../ui/ops";
import { useRevealMore } from "../ui/useRevealMore";
import type { MessageKey } from "@/src/i18n";
import { t, useT } from "@/src/i18n";

type AssetKind = "character" | "location" | "object" | "storyboard";
const NOUN_KEYS: Record<AssetKind, MessageKey> = {
  character: "assets.noun.character",
  location: "assets.noun.location",
  object: "assets.noun.object",
  storyboard: "assets.noun.storyboard",
};
const NOUNS_KEYS: Record<AssetKind, MessageKey> = {
  character: "assets.nouns.character",
  location: "assets.nouns.location",
  object: "assets.nouns.object",
  storyboard: "assets.nouns.storyboard",
};
const nounOf = (kind: string) => (NOUN_KEYS[kind as AssetKind] ? t(NOUN_KEYS[kind as AssetKind]) : kind);
const nounsOf = (kind: string) => (NOUNS_KEYS[kind as AssetKind] ? t(NOUNS_KEYS[kind as AssetKind]) : kind);

/** Cards mounted per step of a long asset list. */
const ASSET_PAGE = 48;

interface AssetsViewProps {
  projectId: string;
  /** The page's heading: its section's tabs. */
  heading?: React.ReactNode;
  assets: any[];
  /** The section tab that is open. Storyboard folders are made per shot, never by hand. */
  kindFilter: "character" | "location" | "object" | "storyboard";
  /** The project's frame. Reference cards take this shape. */
  aspectRatio?: "16:9" | "9:16" | string;
  selectedAssetId?: string | null;
  onSelectAsset?: (id: string) => void;
  onRefresh: () => void;
  onTriggerGenerator?: (options: any) => void;
}

export function AssetsView({ projectId, heading, assets, kindFilter, aspectRatio = "16:9", onSelectAsset, onRefresh }: AssetsViewProps) {
  const t = useT();
  const [query, setQuery] = useState("");

  // Creation & Editing Modals
  const [showNewModal, setShowNewModal] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");

  // Deletion Modal
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteUsage, setDeleteUsage] = useState<number | null>(null);
  const [assetToDelete, setAssetToDelete] = useState<any | null>(null);

  // Drag and drop upload states
  const [dragOverAssetId, setDragOverAssetId] = useState<string | null>(null);
  const [uploadingAssetId, setUploadingAssetId] = useState<string | null>(null);

  const handleDragOverAsset = (assetId: string) => (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (dragOverAssetId !== assetId) {
        setDragOverAssetId(assetId);
      }
    }
  };

  const handleDragLeaveAsset = (assetId: string) => (e: React.DragEvent) => {
    if (dragOverAssetId === assetId && !e.currentTarget.contains(e.relatedTarget as Node)) {
      setDragOverAssetId(null);
    }
  };

  const handleDropOnAsset = (targetAssetId: string) => async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOverAssetId(null);

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/") || /.(png|jpe?g|webp|gif)$/i.test(f.name));
      if (files.length === 0) return;

      setUploadingAssetId(targetAssetId);
      try {
        for (const file of files) {
          const formData = new FormData();
          formData.append("file", file);
          formData.append("role", "view");
          const res = await fetch(`/api/projects/${projectId}/assets/${targetAssetId}/images`, {
            method: "POST",
            body: formData,
          });
          const data = await res.json();
          if (!res.ok || (!data.success && !data.image)) {
            console.error(`Failed to upload ${file.name}:`, data.error);
          }
        }
        onRefresh();
      } catch (err) {
        console.error("Failed to upload image to asset:", err);
      } finally {
        setUploadingAssetId(null);
      }
    }
  };

  // Storyboard folder names start with scene and shot numbers, so name order is story order.
  const kindAssets = assets
    .filter((a) => a.kind === kindFilter)
    .sort((a, b) => (kindFilter === "storyboard" ? String(a.name).localeCompare(String(b.name), undefined, { numeric: true }) : 0));
  const filteredAssets = kindAssets.filter((a) => matchesQuery(query, a.name, a.description, a.appearance_notes, a.performance_notes));
  const { shown, sentinel } = useRevealMore(ASSET_PAGE, `${kindFilter}|${query}`);

  const handleCreateAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;

    try {
      const res = await fetch(`/api/projects/${projectId}/assets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: kindFilter,
          name: newName.trim(),
          description: newDescription.trim() || undefined,
        }),
      });
      if (res.ok) {
        setNewName("");
        setNewDescription("");
        setShowNewModal(false);
        onRefresh();
      }
    } catch (err) {
      console.error("Failed to create asset:", err);
    }
  };

  const openDeleteConfirm = async (asset: any) => {
    setAssetToDelete(asset);
    try {
      const res = await fetch(`/api/projects/${projectId}/assets/${asset.id}`).then((r) => r.json());
      setDeleteUsage(res.asset?.used_in_shots_count || 0);
    } catch {
      setDeleteUsage(asset.used_in_shots_count || 0);
    }
    setShowDeleteConfirm(true);
  };

  const handleDeleteAsset = async () => {
    if (!assetToDelete) return;
    try {
      // delete_asset: refused while the asset has queued or running jobs.
      await callOp(projectId, "delete_asset", { asset_id: assetToDelete.id });
      setDeleteError(null);
      setShowDeleteConfirm(false);
      setAssetToDelete(null);
      onRefresh();
    } catch (err: any) {
      setDeleteError(err?.message || t("assets.deleteFailed"));
    }
  };

  // Helper to render modals
  const renderModals = () => {
    return (
      <>
        {/* Create Modal */}
        {showNewModal && (
          <Dialog
            label={t("assets.new", { noun: nounOf(kindFilter) })}
            onClose={() => setShowNewModal(false)}
            closeOnScrim
            overlayClassName="fixed inset-0 bg-scrim backdrop-blur-md z-50 flex items-center justify-center p-6 font-sans"
            className="bg-surface-1 border border-hairline rounded-block max-w-md w-full p-6 shadow-2xl space-y-5"
          >
            <div className="flex items-center justify-between pb-2 border-b border-hairline">
              <h3 className="text-base font-light capitalize text-ink">{t("assets.new", { noun: nounOf(kindFilter) })}</h3>
              <button
                type="button"
                aria-label={t("common.close")}
                onClick={() => setShowNewModal(false)}
                className="text-ink-faint hover:text-ink p-1 rounded-full hover:bg-surface-2"
              >
                <Icon.close size={16} strokeWidth={ICON_STROKE} />
              </button>
            </div>

            <form onSubmit={handleCreateAsset} className="space-y-4 text-xs">
              <div>
                <label className="block text-ink-dim mb-1">{t("assets.nameRequired")}</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={
                    kindFilter === "character"
                      ? t("assets.example.character")
                      : kindFilter === "location"
                        ? t("assets.example.location")
                        : t("assets.example.object")
                  }
                  className="w-full bg-surface-2 border border-hairline rounded-block px-3 py-2 text-ink focus:outline-none focus:border-accent"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-ink-dim mb-1">{t("asset.description")}</label>
                <textarea
                  rows={4}
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder={t("assets.descriptionPlaceholder")}
                  className="w-full bg-surface-2 border border-hairline rounded-block px-3 py-2 text-ink focus:outline-none focus:border-accent resize-none text-xs"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-4 border-t border-hairline">
                <button
                  type="button"
                  onClick={() => setShowNewModal(false)}
                  className="px-3.5 py-1.5 rounded-full border border-hairline text-ink-dim hover:text-ink"
                >
                  {t("common.cancel")}
                </button>
                <button type="submit" className="px-3.5 py-1.5 rounded-full bg-accent text-bg font-medium hover:bg-accent/90">
                  {t("assets.create", { noun: nounOf(kindFilter) })}
                </button>
              </div>
            </form>
          </Dialog>
        )}

        {/* Delete Confirmation Modal */}
        {showDeleteConfirm && assetToDelete && (
          <Dialog
            label={t("assets.deleteTitle", { name: assetToDelete.name })}
            onClose={() => {
              setDeleteError(null);
              setShowDeleteConfirm(false);
              setAssetToDelete(null);
            }}
            closeOnScrim
            overlayClassName="fixed inset-0 bg-scrim backdrop-blur-md z-50 flex items-center justify-center p-6 font-sans"
            className="bg-surface-1 border border-hairline rounded-block max-w-sm w-full p-6 shadow-2xl space-y-4"
          >
            <h3 className="text-base font-light text-ink">{t("assets.deleteTitle", { name: assetToDelete.name })}</h3>
            <p className="text-xs text-ink-dim font-sans leading-relaxed">
              {t("assets.deleteConfirm", { noun: nounOf(assetToDelete.kind) })}
              {deleteUsage && deleteUsage > 0 ? (
                <span className="block mt-2 text-warn">
                  {t(deleteUsage === 1 ? "assets.usedInShots_one" : "assets.usedInShots_other", { count: deleteUsage })}
                </span>
              ) : null}
            </p>
            {deleteError && (
              <p role="alert" className="text-xs text-fail font-sans leading-relaxed">
                {deleteError}
              </p>
            )}
            <div className="flex items-center justify-end gap-3 pt-3 border-t border-hairline text-xs">
              <button
                type="button"
                onClick={handleDeleteAsset}
                className="px-3.5 py-1.5 rounded-full bg-fail text-bg font-medium hover:bg-fail/90"
              >
                {t("assets.deleteAsset")}
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => {
                  setDeleteError(null);
                  setShowDeleteConfirm(false);
                  setAssetToDelete(null);
                }}
                className="px-3.5 py-1.5 rounded-full border border-hairline text-ink-dim hover:text-ink"
              >
                {t("common.cancel")}
              </button>
            </div>
          </Dialog>
        )}
      </>
    );
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-y-auto bg-bg p-8 pb-40">
      {/* Header Bar */}
      <div className="flex items-center justify-between gap-4 mb-6">
        {heading}
        <div className="flex items-center gap-2.5 flex-1 justify-end">
          <SearchField value={query} onChange={setQuery} placeholder={t("assets.search", { nouns: nounsOf(kindFilter) })} />
        </div>
      </div>

      {kindAssets.length > 0 && filteredAssets.length === 0 ? <NoSearchResults query={query} noun={nounsOf(kindFilter)} /> : null}

      {/* Grid of Assets using universal MediaCard */}
      <div className={mediaGrid(aspectRatio)}>
        {/* + New Asset Card */}
        {kindFilter !== "storyboard" && (
          <button
            onClick={() => setShowNewModal(true)}
            className={`rounded-block border border-dashed border-hairline hover:border-ink-faint bg-surface-1/40 hover:bg-surface-1 transition-all flex flex-col items-center justify-center gap-3 text-ink-faint hover:text-ink group ${frameClass(aspectRatio)}`}
          >
            <div className="w-10 h-10 rounded-full border border-dashed border-hairline group-hover:border-ink-dim flex items-center justify-center transition-colors">
              <Icon.add size={18} strokeWidth={ICON_STROKE} />
            </div>
            <span className="text-xs capitalize">{t("assets.new", { noun: nounOf(kindFilter) })}</span>
          </button>
        )}

        {filteredAssets.slice(0, shown).map((asset) => {
          const isCharacter = asset.kind === "character";

          const mediaUrl = asset.primary_thumb_path ? mediaRequestUrl(asset.primary_thumb_path, asset.primary_thumb_modified_ms) : null;

          const countParts = [];
          if (asset.image_count)
            countParts.push(t(asset.image_count === 1 ? "assets.stills_one" : "assets.stills_other", { count: asset.image_count }));
          if (asset.video_count)
            countParts.push(t(asset.video_count === 1 ? "assets.videos_one" : "assets.videos_other", { count: asset.video_count }));
          const badgeText = countParts.join(" · ");

          const blockedBy: string[] = Array.isArray(asset.blocked_by) ? asset.blocked_by : [];
          const deleteBlockedTip = blockedBy.length
            ? t("assets.deleteBlocked", {
                items:
                  blockedBy
                    .slice(0, 3)
                    .map((entry) => entry.split("/").pop() || entry)
                    .join(", ") + (blockedBy.length > 3 ? "…" : ""),
              })
            : undefined;

          const menuItems: MediaCardMenuItem[] = [
            {
              label: isCharacter
                ? t("assets.deleteCharacter")
                : asset.kind === "location"
                  ? t("assets.deleteLocation")
                  : asset.kind === "storyboard"
                    ? t("assets.deleteStoryboards")
                    : t("assets.deleteObject"),
              icon: deleteBlockedTip ? Icon.lock : Icon.delete,
              tone: "danger",
              disabled: Boolean(deleteBlockedTip),
              title: deleteBlockedTip,
              onClick: () => openDeleteConfirm(asset),
            },
          ];

          const referenceThumbs = (asset.primary_reference_images || []).map((filePath: string, i: number) => ({
            url: stillPreviewUrl(filePath),
            label: t("assets.refNumber", { number: i + 1 }),
          }));

          return (
            <div key={asset.id} className="relative group/assetcard">
              <MediaCard
                aspectRatio={aspectRatio}
                imgSrc={mediaUrl}
                badgeAtRest={uploadingAssetId === asset.id}
                badge={uploadingAssetId === asset.id ? t("assets.uploadingImage") : badgeText || null}
                title={asset.name}
                subtitle={asset.description || asset.appearance_notes || undefined}
                referenceThumbs={!isCharacter && referenceThumbs.length > 0 ? referenceThumbs : undefined}
                showPlaceholderIcon={!isCharacter}
                onClick={() => onSelectAsset?.(asset.id)}
                menuItems={menuItems}
                onDragOver={handleDragOverAsset(asset.id)}
                onDragLeave={handleDragLeaveAsset(asset.id)}
                onDrop={handleDropOnAsset(asset.id)}
                className={dragOverAssetId === asset.id ? "ring-2 ring-accent scale-[1.02] transition-all" : ""}
              />
              {dragOverAssetId === asset.id && (
                <div className="absolute inset-0 z-40 bg-surface-1/90 backdrop-blur-sm flex flex-col items-center justify-center p-3 text-center pointer-events-none border-2 border-dashed border-accent rounded-2xl animate-in fade-in duration-150">
                  <Icon.upload size={22} strokeWidth={ICON_STROKE} className="text-accent mb-1.5 animate-bounce" />
                  <span className="text-xs text-ink font-medium">{t("assets.dropToAdd", { name: asset.name })}</span>
                  <span className="text-2xs text-ink-dim mt-0.5">{t("assets.imageFormats")}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {shown < filteredAssets.length && <div ref={sentinel} aria-hidden className="h-px" />}

      {/* Modals */}
      {renderModals()}
    </div>
  );
}
