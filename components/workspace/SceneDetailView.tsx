"use client";

import React, { useState, useEffect } from "react";
import { Dialog } from "../ui/Dialog";
import { DEFAULT_DURATION_S } from "@/src/server/comfy/dims";
import { Icon, ICON_STROKE } from "../ui/icons";
import { mediaGrid } from "../ui/frame";
import { useSyncedForm } from "../ui/useSyncedForm";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { MediaCard, type MediaCardMenuItem } from "../ui/MediaCard";
import { formatShotIdentifier } from "../ui/identifiers";
import { sceneDeletionDetail, type SceneDeletionImpact } from "./scene-deletion";
import { sceneCharacters, sceneLocation } from "./scene-cast";
import { DeleteSceneDialog } from "./DeleteSceneDialog";
import { shotReferenceThumbs } from "./shot-reference-thumbs";
import { mediaRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { callOp } from "../ui/ops";
import { SaveChangesButton } from "../ui/SaveChanges";
import { useT, useTx } from "@/src/i18n";

interface SceneDetailViewProps {
  projectId: string;
  scene: any;
  shots: any[];
  allAssets?: any[];
  aspectRatio?: "16:9" | "9:16" | string;
  selectedShotId: string | null;
  onOpenShot: (id: string) => void;
  onGenerateShot: (id: string) => void;
  onBack: () => void;
  onRefresh: () => void;
}

export function SceneDetailView({
  projectId,
  scene,
  shots,
  allAssets,
  aspectRatio = "16:9",
  selectedShotId,
  onOpenShot,
  onGenerateShot,
  onBack,
  onRefresh,
}: SceneDetailViewProps) {
  const t = useT();
  const tx = useTx();
  const sceneShots = shots.filter((s) => s.scene_id === scene.id);

  const locationAsset = React.useMemo(() => sceneLocation(scene.location_asset_id, sceneShots, allAssets), [allAssets, scene.location_asset_id, sceneShots]);
  const cast = React.useMemo(() => sceneCharacters(sceneShots, allAssets), [allAssets, sceneShots]);
  const [localShots, setLocalShots] = useState<any[]>(sceneShots);
  const [draggedShotId, setDraggedShotId] = useState<string | null>(null);
  const [dragOverShotId, setDragOverShotId] = useState<string | null>(null);
  const [dropPosition, setDropPosition] = useState<"before" | "after" | null>(null);
  const [fileDropTargetShotId, setFileDropTargetShotId] = useState<string | null>(null);
  const [uploadingShotId, setUploadingShotId] = useState<string | null>(null);

  const [editSceneName, setEditSceneName] = useState("");
  const [editSceneDesc, setEditSceneDesc] = useState("");
  const [savingScene, setSavingScene] = useState(false);
  const sceneDirty = editSceneName.trim() !== (scene.name || "") || editSceneDesc.trim() !== (scene.description || "").trim();

  const handleSaveSceneEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editSceneName.trim()) return;
    setSavingScene(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/scenes/${scene.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editSceneName.trim(),
          description: editSceneDesc.trim() || null,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setActionError(data.error || t("sceneDetail.updateFailed"));
        return;
      }
      onRefresh();
    } catch (err: any) {
      console.error("Failed to update scene:", err);
      setActionError(err?.message || t("common.serverUnreachable"));
    } finally {
      setSavingScene(false);
    }
  };

  useEffect(() => {
    setLocalShots(shots.filter((s) => s.scene_id === scene.id));
  }, [shots, scene.id]);

  useSyncedForm(
    scene.id,
    { name: scene.name || "", description: scene.description || "" },
    { name: editSceneName, description: editSceneDesc },
    (saved) => { setEditSceneName(saved.name); setEditSceneDesc(saved.description); },
  );

  const handleDragStart = (shotId: string) => (e: React.DragEvent) => {
    setDraggedShotId(shotId);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", shotId);
  };

  const handleDragOver = (shotId: string) => (e: React.DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes("Files")) {
      e.dataTransfer.dropEffect = "copy";
      if (fileDropTargetShotId !== shotId) {
        setFileDropTargetShotId(shotId);
      }
      return;
    }

    e.dataTransfer.dropEffect = "move";
    if (draggedShotId === shotId) {
      if (dragOverShotId !== null) {
        setDragOverShotId(null);
        setDropPosition(null);
      }
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const midpoint = rect.left + rect.width / 2;
    const pos = e.clientX < midpoint ? "before" : "after";
    if (dragOverShotId !== shotId || dropPosition !== pos) {
      setDragOverShotId(shotId);
      setDropPosition(pos);
    }
  };

  const handleDragLeave = (shotId: string) => (e: React.DragEvent) => {
    if (fileDropTargetShotId === shotId && !e.currentTarget.contains(e.relatedTarget as Node)) {
      setFileDropTargetShotId(null);
    }
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      if (dragOverShotId === shotId) {
        setDragOverShotId(null);
        setDropPosition(null);
      }
    }
  };

  const handleDragEnd = () => {
    setDraggedShotId(null);
    setDragOverShotId(null);
    setDropPosition(null);
    setFileDropTargetShotId(null);
  };

  const handleDrop = (targetShotId: string) => async (e: React.DragEvent) => {
    e.preventDefault();
    setFileDropTargetShotId(null);

    // Handle OS video files dropped onto shot card
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const files = Array.from(e.dataTransfer.files).filter(
        (f) => f.type.startsWith("video/") || /\.(mp4|webm|mov|mkv)$/i.test(f.name)
      );
      if (files.length === 0) return;

      setUploadingShotId(targetShotId);
      try {
        for (const file of files) {
          const formData = new FormData();
          formData.append("file", file);
          formData.append("shotId", targetShotId);
          const res = await fetch(`/api/projects/${projectId}/videos`, {
            method: "POST",
            body: formData,
          });
          const data = await res.json();
          if (!res.ok || !data.success) {
            throw new Error(data.error || t("sceneDetail.uploadFailed", { name: file.name }));
          }
        }
        onRefresh();
      } catch (err: any) {
        console.error("Failed to upload video to shot:", err);
      } finally {
        setUploadingShotId(null);
      }
      return;
    }

    if (!draggedShotId || draggedShotId === targetShotId) {
      handleDragEnd();
      return;
    }

    const current = [...localShots];
    const sourceIndex = current.findIndex((s) => s.id === draggedShotId);
    let targetIndex = current.findIndex((s) => s.id === targetShotId);
    if (sourceIndex === -1 || targetIndex === -1) {
      handleDragEnd();
      return;
    }

    const [moved] = current.splice(sourceIndex, 1);
    targetIndex = current.findIndex((s) => s.id === targetShotId);
    const insertIndex = dropPosition === "after" ? targetIndex + 1 : targetIndex;
    current.splice(insertIndex, 0, moved);

    setLocalShots(current);
    handleDragEnd();

    try {
      const res = await fetch(`/api/projects/${projectId}/shots/reorder`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shotIds: current.map((s) => s.id),
          targetSceneId: scene.id,
        }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("sceneDetail.reorderFailed"));
      setActionError(null);
      onRefresh();
    } catch (err) {
      console.error("Failed to reorder shots:", err);
      setActionError(err instanceof Error ? err.message : t("sceneDetail.reorderFailed"));
      setLocalShots(shots);
      onRefresh();
    }
  };

  const moveShot = async (shotId: string, delta: -1 | 1) => {
    const current = [...localShots];
    const from = current.findIndex((shot) => shot.id === shotId);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= current.length) return;
    [current[from], current[to]] = [current[to], current[from]];
    setLocalShots(current);
    try {
      const res = await fetch(`/api/projects/${projectId}/shots/reorder`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shotIds: current.map((shot) => shot.id), targetSceneId: scene.id }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("sceneDetail.reorderFailed"));
      setActionError(null);
      onRefresh();
    } catch (error) {
      setLocalShots(sceneShots);
      setActionError(error instanceof Error ? error.message : t("sceneDetail.reorderFailed"));
    }
  };

  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  // A rejected rename or delete has to say so instead of refreshing silently.
  const [actionError, setActionError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /*
    A shot is found by the line describing it, or by the prompt behind it — the
    prompt is searched even though the card no longer shows it, because "the one
    with the iron shears" is a thing you remember from the prose.
  */
  const visibleShots = localShots.filter((s) =>
    matchesQuery(query, s.description, s.prompt_override)
  );
  /*
    Card edits, keyed by shot.

    Held only while a card is focused and written back on blur — the row stays
    the single stored representation, so the bar opening later reads the same
    text the card just saved.
  */

  const [showSceneDeleteModal, setShowSceneDeleteModal] = useState(false);
  const [sceneDeleteDetail, setSceneDeleteDetail] = useState("");
  const [deletingScene, setDeletingScene] = useState(false);
  const [shotToDelete, setShotToDelete] = useState<{ shot: any; index: number } | null>(null);
  const [deletingShot, setDeletingShot] = useState(false);

  const handleDeleteScene = async () => {
    let impact: SceneDeletionImpact = { shots: 0, takes: 0, cues: 0 };
    try {
      const res = await fetch(`/api/projects/${projectId}/scenes/${scene.id}`);
      if (res.ok) {
        const data = await res.json();
        if (data.impact) impact = data.impact;
      }
    } catch {}

    const detail = sceneDeletionDetail(impact);

    setSceneDeleteDetail(detail);
    setShowSceneDeleteModal(true);
  };

  const handleConfirmDeleteScene = async () => {
    if (deletingScene) return;
    setDeletingScene(true);
    try {
      // delete_scene: refused while any of its shots has queued or running jobs.
      await callOp(projectId, "delete_scene", { scene_id: scene.id });
      setShowSceneDeleteModal(false);
      onRefresh();
      onBack();
    } catch (err: any) {
      setActionError(err?.message || t("scenes.deleteFailed"));
    } finally {
      setDeletingScene(false);
    }
  };

  const handleAddShot = async () => {
    const res = await fetch(`/api/projects/${projectId}/shots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scene_id: scene.id,
        duration_s: DEFAULT_DURATION_S,
        intent: { action: "" },
      }),
    });
    if (res.ok) {
      const data = await res.json();
      onRefresh();
      if (data.shot) onGenerateShot(data.shot.id);
    }
  };

  const handleDeleteShot = (shot: any, index: number) => {
    setShotToDelete({ shot, index });
  };

  const handleConfirmDeleteShot = async () => {
    if (!shotToDelete || deletingShot) return;
    setDeletingShot(true);
    try {
      // delete_shot: refused while the shot has queued or running jobs.
      await callOp(projectId, "delete_shot", { shot_id: shotToDelete.shot.id });
      setShotToDelete(null);
      onRefresh();
    } catch (err: any) {
      setShotToDelete(null);
      setActionError(err?.message || t("sceneDetail.deleteShotFailed"));
    } finally {
      setDeletingShot(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-bg p-8 pb-40">
      <button
        onClick={onBack}
        className="inline-flex items-center gap-2 px-3 py-1.5 -ml-3 mb-5 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2/60 transition-colors"
      >
        <Icon.chevron size={12} strokeWidth={ICON_STROKE} className="rotate-90" />
        {t("sceneDetail.allScenes")}
      </button>

      {actionError && (
        <p className="mb-4 text-2xs text-fail bg-fail-soft p-2.5 rounded-block border border-fail/20">
          {actionError}
        </p>
      )}

      {/* Header */}
      <div className="flex items-center justify-between gap-4 mb-6">
        <h2 className="text-lg font-light text-ink">{scene.name}</h2>

        <div className="flex-1" />

        <SearchField value={query} onChange={setQuery} placeholder={t("sceneDetail.search")} />

        {/* Header Three-Dots Actions */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setHeaderMenuOpen(!headerMenuOpen)}
            className="p-1.5 rounded-full bg-surface-1 hover:bg-surface-2 text-ink-dim hover:text-ink border border-hairline transition-all shadow-sm cursor-pointer"
            title={t("sceneDetail.options")}
          >
            <Icon.more size={13} strokeWidth={ICON_STROKE} />
          </button>

          {headerMenuOpen && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setHeaderMenuOpen(false)} />
              <div className="absolute right-0 top-full mt-1.5 w-36 rounded-block bg-surface-1 border border-hairline shadow-2xl z-50 p-1 text-2xs">
                <button
                  type="button"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    handleDeleteScene();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-full text-fail hover:bg-fail/10 transition-colors text-left cursor-pointer"
                >
                  <Icon.delete size={12} strokeWidth={ICON_STROKE} />
                  <span>{t("scenes.delete")}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)]">
        <aside className="self-start rounded-block border border-hairline bg-surface-1/70 p-5 lg:sticky lg:top-0">
          <h3 className="mb-5 text-xs uppercase tracking-wider text-ink-dim">{t("sceneDetail.details")}</h3>
          <form className="space-y-5" onSubmit={handleSaveSceneEdit}>
            <div>
              <label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("common.name")}</label>
              <input value={editSceneName} onChange={(event) => setEditSceneName(event.target.value)} required className="w-full rounded-block border border-hairline bg-surface-2 px-3 py-2 text-sm text-ink outline-none focus:border-ink-faint" />
            </div>
            <div>
              <label className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{t("asset.description")}</label>
              <textarea rows={7} value={editSceneDesc} onChange={(event) => setEditSceneDesc(event.target.value)} className="w-full resize-y rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs leading-relaxed text-ink outline-none focus:border-ink-faint" />
            </div>
            <SaveChangesButton dirty={sceneDirty} saving={savingScene} disabled={!editSceneName.trim()} />
          </form>
        </aside>
        <section className="min-w-0">

      {/* Scene Setting & Cast */}
      {(locationAsset || cast.length > 0) && (
        <div className="flex flex-wrap items-center gap-4 py-2 px-3 mb-6 rounded-block bg-surface-1/80 border border-hairline text-xs">
          {locationAsset && (
            <div className="flex items-center gap-2">
              <span className="text-2xs uppercase tracking-wider text-ink-faint">{t("sceneDetail.locations")}</span>
              <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-surface-2 border border-hairline text-ink">
                {locationAsset.primary_thumb_path || locationAsset.image_path ? (
                  <img
                    src={stillPreviewUrl(locationAsset.primary_thumb_path || locationAsset.image_path)}
                    alt={locationAsset.name}
                    className="w-4 h-4 rounded-full object-cover shrink-0"
                  />
                ) : (
                  <Icon.scenes size={12} strokeWidth={ICON_STROKE} className="text-ink-dim shrink-0" />
                )}
                <span className="font-medium text-2xs">{locationAsset.name}</span>
              </div>
            </div>
          )}

          {locationAsset && cast.length > 0 && (
            <div className="w-px h-4 bg-hairline shrink-0" />
          )}

          {cast.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-2xs uppercase tracking-wider text-ink-faint">{t("sceneDetail.characters")}</span>
              <div className="flex items-center gap-1.5 flex-wrap">
                {cast.map((char) => {
                  const thumb = char.primary_thumb_path || char.image_path;
                  return (
                    <div
                      key={char.id}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-surface-2 border border-hairline text-ink"
                    >
                      {thumb ? (
                        <img
                          src={stillPreviewUrl(thumb)}
                          alt={char.name}
                          className="w-4 h-4 rounded-full object-cover shrink-0"
                        />
                      ) : (
                        <div className="w-4 h-4 rounded-full bg-surface-2 flex items-center justify-center text-2xs font-medium text-ink-dim shrink-0">
                          {char.name.slice(0, 1)}
                        </div>
                      )}
                      <span className="text-2xs font-medium">{char.name}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {sceneShots.length > 0 && visibleShots.length === 0 ? (
        <NoSearchResults query={query} noun={t("sceneDetail.shotsNoun")} />
      ) : null}

      <div className={mediaGrid(aspectRatio)}>
        {visibleShots.map((shot) => {
          const isSelected = shot.id === selectedShotId;
          // The shot's take when it has one, else its storyboard, so a shot is never blank once drawn.
          const take = shot.current_take;
          const thumb = take?.thumb_path;
          const storyboardUrl = !take && shot.opening_storyboard?.file_path
            ? mediaRequestUrl(shot.opening_storyboard.file_path, shot.opening_storyboard.modified_ms)
            : null;
          const videoUrl = take?.file_path
            ? mediaRequestUrl(take.file_path)
            : null;
          const thumbUrl = thumb
            ? mediaRequestUrl(thumb, take?.modified_ms)
            : null;
          const index = sceneShots.indexOf(shot);
          const referenceThumbs = shotReferenceThumbs(shot);

          const shotIdentifier = formatShotIdentifier({
            scene_number: shot.scene_number ?? null,
            shot_number: shot.shot_number ?? index + 1,
          });

          const menuItems: MediaCardMenuItem[] = [
            {
              label: t("scenes.moveEarlier"),
              icon: Icon.grip,
              disabled: index <= 0,
              onClick: () => moveShot(shot.id, -1),
            },
            {
              label: t("scenes.moveLater"),
              icon: Icon.grip,
              disabled: index >= sceneShots.length - 1,
              onClick: () => moveShot(shot.id, 1),
            },
            {
              label: t("sceneDetail.deleteShot"),
              icon: Icon.delete,
              tone: "danger",
              onClick: () => handleDeleteShot(shot, index),
            },
          ];

          /*
            The numbers come from the accessor's ranking, so a shot's badge here
            and its take's badge in the Videos library cannot disagree. `index`
            is the fallback for a row that has not been through it yet.
          */
          return (
            <div key={shot.id} className="relative group/shotcard">
              <MediaCard
                aspectRatio={aspectRatio}
                videoSrc={videoUrl}
                thumbSrc={thumbUrl}
                imgSrc={storyboardUrl}
                isSelected={isSelected}
                badge={
                  uploadingShotId === shot.id
                    ? t("sceneDetail.uploadingVideo")
                    : shot.description
                      ? t("sceneDetail.badgeNamed", { shot: shotIdentifier, seconds: Math.round(shot.duration_s || 5) })
                      : t("sceneDetail.badgeSeconds", { seconds: Math.round(shot.duration_s || 5) })
                }
                title={shot.description || shotIdentifier}
                referenceThumbs={referenceThumbs}
                draggable={true}
                dragHandle={true}
                isDragging={draggedShotId === shot.id}
                dragOverPosition={dragOverShotId === shot.id ? dropPosition : null}
                onDragStart={handleDragStart(shot.id)}
                onDragOver={handleDragOver(shot.id)}
                onDragLeave={handleDragLeave(shot.id)}
                onDrop={handleDrop(shot.id)}
                onDragEnd={handleDragEnd}
                onClick={() => onOpenShot(shot.id)}
                menuItems={menuItems}
                className={fileDropTargetShotId === shot.id ? "ring-2 ring-accent scale-[1.02] transition-all" : ""}
              />
              {fileDropTargetShotId === shot.id && (
                <div className="absolute inset-0 z-40 bg-surface-1/90 backdrop-blur-sm flex flex-col items-center justify-center p-3 text-center pointer-events-none border-2 border-dashed border-accent rounded-2xl animate-in fade-in duration-150">
                  <Icon.upload size={22} strokeWidth={ICON_STROKE} className="text-accent mb-1.5 animate-bounce" />
                  <span className="text-xs text-ink font-medium">{t("sceneDetail.dropVideo")}</span>
                  <span className="text-2xs text-ink-dim mt-0.5">{t("sceneDetail.videoFormats")}</span>
                </div>
              )}
            </div>
          );
        })}

        <button
          onClick={handleAddShot}
          className="min-h-[220px] rounded-block border border-dashed border-hairline hover:border-ink-faint bg-surface-1/40 hover:bg-surface-1 transition-all flex flex-col items-center justify-center gap-3 text-ink-faint hover:text-ink"
        >
          <Icon.add size={20} strokeWidth={ICON_STROKE} />
          <span className="text-xs">{t("sceneDetail.addShot")}</span>
        </button>
      </div>

      {sceneShots.length === 0 && (
        <p className="text-xs text-ink-faint mt-6">
          {t("sceneDetail.noShots")}
        </p>
      )}
        </section>
      </div>

      {/* Delete Scene Confirmation Modal */}
      {showSceneDeleteModal && (
        <DeleteSceneDialog name={scene.name} detail={sceneDeleteDetail} deleting={deletingScene} onConfirm={handleConfirmDeleteScene} onClose={() => setShowSceneDeleteModal(false)} />
      )}

      {/* Delete Shot Confirmation Modal */}
      {shotToDelete && (
        <Dialog
          label={t("sceneDetail.deleteShotTitle")}
          onClose={() => setShotToDelete(null)}
          className="w-full max-w-sm bg-surface-1 border border-fail/30 rounded-block p-6 shadow-2xl space-y-4 font-sans"
        >
            <h3 className="text-base font-light text-fail">{t("sceneDetail.deleteShotTitle")}</h3>
            <p className="text-xs text-ink font-light">
              {tx("sceneDetail.deleteShotConfirm", { shot: <strong>{t("folder.shot", { number: String(shotToDelete.index + 1).padStart(2, "0") })}</strong> })}
            </p>
            <p className="text-2xs text-ink-faint leading-relaxed">
              {t("sceneDetail.deleteShotDetail")}
            </p>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={handleConfirmDeleteShot}
                disabled={deletingShot}
                className="flex-1 py-2.5 rounded-full bg-fail text-bg text-xs font-medium hover:bg-fail/90 transition-all shadow disabled:opacity-40"
              >
                {deletingShot ? t("common.deleting") : t("common.confirmDelete")}
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => setShotToDelete(null)}
                className="px-5 py-2.5 rounded-full bg-surface-2 text-ink-dim hover:text-ink text-xs transition-colors"
              >
                {t("common.cancel")}
              </button>
            </div>
        </Dialog>
      )}



    </div>
  );
}
