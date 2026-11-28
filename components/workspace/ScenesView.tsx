"use client";

import React, { useState, useRef, useEffect, useMemo } from "react";
import { Dialog } from "../ui/Dialog";
import { Icon, ICON_STROKE } from "../ui/icons";
import { frameClass, mediaGrid } from "../ui/frame";
import { SearchField, matchesQuery, NoSearchResults } from "../ui/SearchField";
import { sceneDeletionDetail, type SceneDeletionImpact } from "./scene-deletion";
import { sceneCharacters, sceneLocation } from "./scene-cast";
import { DeleteSceneDialog } from "./DeleteSceneDialog";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { DensityToggle, useMediaDensity } from "../ui/MediaPager";
import { callOp } from "../ui/ops";
import { useT } from "@/src/i18n";

/** One shared empty array, so a scene with no shots does not remount its card. */
const EMPTY_SHOTS: any[] = [];

interface SceneCardMediaProps {
  sceneName: string;
  sceneShots: any[];
  isHovered: boolean;
}

function SceneCardMedia({ sceneName, sceneShots, isHovered }: SceneCardMediaProps) {
  const validTakes = useMemo(
    () => sceneShots.map((s) => s.current_take).filter((take) => !!take?.file_path),
    [sceneShots]
  );

  const [activeTakeIndex, setActiveTakeIndex] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);

  const currentTake = validTakes[activeTakeIndex] || validTakes[0] || null;
  // Before any take, the scene's first storyboard, so a drawn scene is never blank.
  const storyboard = useMemo(() => sceneShots.find((s) => s.opening_storyboard?.file_path)?.opening_storyboard?.file_path ?? null, [sceneShots]);
  const thumb = currentTake ? currentTake.thumb_path : storyboard;
  const videoUrl = currentTake?.file_path
    ? mediaRequestUrl(currentTake.file_path)
    : null;
  // A card is its poster until first hovered: forty acts are forty small images, not forty videos reading their headers.
  const still = thumb ? mediaRequestUrl(thumb) : currentTake?.file_path ? mediaThumbRequestUrl(currentTake.file_path) : null;
  const [played, setPlayed] = useState(false);
  useEffect(() => { if (isHovered) setPlayed(true); }, [isHovered]);

  /*
    Hover plays the act through: shot 1, then 2, then round again.

    The `<video>` element is reused and its `src` swapped, never remounted on a
    `key`. Remounting between takes tore the poster back over the picture and
    re-fetched metadata at every cut, which is the opposite of the continuous
    read-through the hover is for.
  */
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !videoUrl) return;

    if (!isHovered) {
      el.pause();
      // Park on a frame with something in it: a shot that opens on black has a
      // black first frame, and a black card says nothing about the act.
      if (el.duration > 0.1) el.currentTime = Math.min(0.5, el.duration / 2);
      return;
    }

    el.currentTime = 0;
    el.play().catch(() => {});
  }, [isHovered, videoUrl, activeTakeIndex, played]);

  // Leaving the card returns the act to its opening shot.
  useEffect(() => {
    if (!isHovered) setActiveTakeIndex(0);
  }, [isHovered]);

  if (!videoUrl && !still) {
    return (
      <div className="absolute inset-0 flex items-center justify-center text-ink-faint">
        <Icon.scenes size={24} strokeWidth={ICON_STROKE} />
      </div>
    );
  }

  return (
    <>
      {still && (
        <img
          src={still}
          alt={sceneName}
          loading="lazy"
          className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
        />
      )}
      {videoUrl && played && (
        <video
          ref={videoRef}
          src={videoUrl.includes("#") ? videoUrl : `${videoUrl}#t=0.5`}
          poster={thumb ? mediaRequestUrl(thumb) : undefined}
          preload="metadata"
          muted
          playsInline
          onEnded={() => {
            if (validTakes.length > 1) {
              setActiveTakeIndex((prev) => (prev + 1) % validTakes.length);
            } else if (videoRef.current) {
              videoRef.current.currentTime = 0;
              videoRef.current.play().catch(() => {});
            }
          }}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            if (!isHovered && el.currentTime === 0 && el.duration > 0.1) {
              el.currentTime = Math.min(0.5, el.duration / 2);
            }
          }}
          className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 pointer-events-none"
        />
      )}
    </>
  );
}

/** Where a scene stands: its shots, how many have a storyboard, how many have a take. */
export function sceneProgress(shots: Array<{ current_take?: unknown; opening_storyboard?: unknown; take_count?: number }>) {
  return {
    shots: shots.length,
    storyboarded: shots.filter((shot) => shot.opening_storyboard || shot.current_take).length,
    taken: shots.filter((shot) => shot.current_take).length,
  };
}

interface SceneCardProps {
  scene: any;
  /**
   * Its number in the film, not its position in the filtered list. A search
   * that renumbers the acts is a search that tells you the wrong thing about
   * what it found.
   */
  sceneNumber: number;
  sceneShots: any[];
  aspectRatio: string;
  activeMenuId: string | null;
  setActiveMenuId: (val: string | null) => void;
  handleDeleteScene: (id: string, name: string) => void;
  onOpenScene: (id: string) => void;
  onMove: (id: string, delta: -1 | 1) => void;
  canMoveEarlier: boolean;
  allAssets?: any[];
  canMoveLater: boolean;
  isDragging?: boolean;
  dragOverPosition?: "before" | "after" | null;
  onDragStart?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
}

function SceneCard({
  scene,
  sceneNumber,
  sceneShots,
  allAssets,
  aspectRatio,
  activeMenuId,
  setActiveMenuId,
  handleDeleteScene,
  onOpenScene,
  onMove,
  canMoveEarlier,
  canMoveLater,
  isDragging,
  dragOverPosition,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: SceneCardProps) {
  const t = useT();
  const [isHovered, setIsHovered] = useState(false);
  const seconds = sceneShots.reduce((n, s) => n + (s.duration_s || 0), 0);
  const progress = sceneProgress(sceneShots);

  const locationAsset = useMemo(() => sceneLocation(scene.location_asset_id, sceneShots, allAssets), [allAssets, scene.location_asset_id, sceneShots]);
  const cast = useMemo(() => sceneCharacters(sceneShots, allAssets), [allAssets, sceneShots]);

  return (
    <div
      draggable={true}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={`group ${frameClass(aspectRatio)} rounded-block overflow-hidden bg-surface-1 border ${
        isDragging
          ? "opacity-30 scale-[0.98] border-dashed border-accent"
          : "border-hairline hover:border-ink-faint"
      } transition-all text-left relative flex flex-col shadow-sm cursor-pointer select-none`}
    >
      <button
        type="button"
        tabIndex={0}
        aria-label={t("scenes.open", { name: scene.name })}
        onClick={() => onOpenScene(scene.id)}
        className="absolute inset-0 z-0 rounded-block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      />

      {/* Drop indicator lines */}
      {dragOverPosition === "before" && (
        <div className="absolute -left-1.5 top-0 bottom-0 w-1 bg-accent rounded-full shadow-[0_0_8px_color-mix(in_srgb,var(--accent)_50%,transparent)] z-30 pointer-events-none animate-pulse" />
      )}
      {dragOverPosition === "after" && (
        <div className="absolute -right-1.5 top-0 bottom-0 w-1 bg-accent rounded-full shadow-[0_0_8px_color-mix(in_srgb,var(--accent)_50%,transparent)] z-30 pointer-events-none animate-pulse" />
      )}

      <div className="flex-1 relative z-10 overflow-hidden bg-bg pointer-events-none">
        <SceneCardMedia sceneName={scene.name} sceneShots={sceneShots} isHovered={isHovered} />

        {/* How far the scene is: shots with a take over the whole, storyboards behind them. */}
        {progress.shots > 0 && (
          <div className="absolute inset-x-0 bottom-0 z-10 h-0.5 bg-black/40" aria-hidden>
            <div className="absolute inset-y-0 left-0 bg-white/35" style={{ width: `${(progress.storyboarded / progress.shots) * 100}%` }} />
            <div className="absolute inset-y-0 left-0 bg-white" style={{ width: `${(progress.taken / progress.shots) * 100}%` }} />
          </div>
        )}

        {/* Index Pill & 3-Dots Menu */}
        <div className="absolute top-2 left-2 right-2 z-10 flex items-center justify-between pointer-events-none">
          <div className="flex items-center gap-1 pointer-events-auto">
            <div
              className="p-1 rounded-full bg-bg/85 backdrop-blur-md text-ink-dim hover:text-ink cursor-grab active:cursor-grabbing opacity-70 group-hover:opacity-100 transition-opacity border border-hairline"
              title={t("scenes.dragToReorder")}
            >
              <Icon.grip size={12} strokeWidth={ICON_STROKE} />
            </div>
            <span className="px-2 py-0.5 rounded-full bg-bg/85 backdrop-blur-md text-2xs font-mono text-ink border border-hairline">
              {String(sceneNumber).padStart(2, "0")}
            </span>
          </div>

          {/* Standard Three-Dots Menu */}
          <div className="relative pointer-events-auto" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setActiveMenuId(activeMenuId === scene.id ? null : scene.id);
              }}
              className="p-1 rounded-full bg-bg/85 backdrop-blur-md hover:bg-surface-2 text-ink-dim hover:text-ink border border-hairline transition-all shadow-sm opacity-80 group-hover:opacity-100 cursor-pointer"
              title={t("scenes.actions")}
              aria-label={t("scenes.actions")}
            >
              <Icon.more size={12} strokeWidth={ICON_STROKE} />
            </button>

            {activeMenuId === scene.id && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setActiveMenuId(null)} />
                <div className="absolute right-0 top-full mt-1.5 w-36 rounded-block bg-surface-1 border border-hairline shadow-2xl z-50 p-1 text-2xs">
                  <button type="button" disabled={!canMoveEarlier} onClick={() => { setActiveMenuId(null); onMove(scene.id, -1); }} className="w-full px-2.5 py-1.5 rounded-full text-left text-ink-dim hover:text-ink hover:bg-surface-2 disabled:opacity-35 cursor-pointer">{t("scenes.moveEarlier")}</button>
                  <button type="button" disabled={!canMoveLater} onClick={() => { setActiveMenuId(null); onMove(scene.id, 1); }} className="w-full px-2.5 py-1.5 rounded-full text-left text-ink-dim hover:text-ink hover:bg-surface-2 disabled:opacity-35 cursor-pointer">{t("scenes.moveLater")}</button>
                  <div className="my-1 border-t border-hairline" />
                  <button
                    type="button"
                    onClick={() => {
                      setActiveMenuId(null);
                      handleDeleteScene(scene.id, scene.name);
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
      </div>

      <div className="relative z-10 p-3 space-y-1.5 bg-surface-1 pointer-events-none">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs text-ink font-medium truncate">{scene.name}</span>
          {locationAsset && (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-surface-2 text-2xs text-ink-dim shrink-0 max-w-[120px] truncate"
              title={t("scenes.setting", { name: locationAsset.name })}
            >
              {locationAsset.primary_thumb_path || locationAsset.image_path ? (
                <img
                  src={stillPreviewUrl(locationAsset.primary_thumb_path || locationAsset.image_path)}
                  alt={locationAsset.name}
                  className="w-3 h-3 rounded-full object-cover shrink-0"
                />
              ) : (
                <Icon.scenes size={10} strokeWidth={ICON_STROKE} className="text-ink-faint shrink-0" />
              )}
              <span className="truncate">{locationAsset.name}</span>
            </span>
          )}
        </div>

        <div className="flex items-center justify-between text-2xs text-ink-faint">
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span>
              {t(sceneShots.length === 1 ? "scenes.shots_one" : "scenes.shots_other", { count: sceneShots.length })}
            </span>
            {seconds > 0 && <span>· {seconds}s</span>}
            {progress.shots > 0 && (
              <span title={t("scenes.progressTitle", { taken: progress.taken, storyboarded: progress.storyboarded, shots: progress.shots })}>
                · {progress.taken === progress.shots ? t("scenes.allTaken") : t("scenes.taken", { taken: progress.taken, shots: progress.shots })}
              </span>
            )}
          </div>

          {cast.length > 0 && (
            <div className="flex items-center gap-1 pointer-events-auto">
              {cast.slice(0, 3).map((char) => {
                const thumb = char.primary_thumb_path || char.image_path;
                return (
                  <span
                    key={char.id}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-surface-2/80 text-2xs text-ink-dim border border-hairline/60 truncate max-w-[80px]"
                    title={t("scenes.character", { name: char.name })}
                  >
                    {thumb ? (
                      <img
                        src={stillPreviewUrl(thumb)}
                        alt={char.name}
                        loading="lazy"
                        className="w-2.5 h-2.5 rounded-full object-cover shrink-0"
                      />
                    ) : null}
                    <span className="truncate">{char.name}</span>
                  </span>
                );
              })}
              {cast.length > 3 && (
                <span
                  className="text-2xs text-ink-faint font-mono"
                  title={cast.slice(3).map((c: any) => c.name).join(", ")}
                >
                  +{cast.length - 3}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface ScenesViewProps {
  projectId: string;
  scenes: any[];
  shots: any[];
  allAssets?: any[];
  /** The project's frame. Every card that shows a take takes this shape. */
  aspectRatio?: "16:9" | "9:16" | string;
  onRefresh: () => void;
  /** Open the spine at this scene. */
  onOpenScene: (sceneId: string) => void;
}

export function ScenesView({ projectId, scenes, shots, allAssets, aspectRatio = "16:9", onRefresh, onOpenScene }: ScenesViewProps) {
  const t = useT();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  // A failed edit or delete has to be visible; the view used to refresh and
  // look exactly like success.
  const [actionError, setActionError] = useState<string | null>(null);
  const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
  // Escape closes the open scene menu, as it does a media card's.
  useEffect(() => {
    if (!activeMenuId) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setActiveMenuId(null); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [activeMenuId]);
  const [query, setQuery] = useState("");

  // Drag & drop state for scene reordering
  const [localScenes, setLocalScenes] = useState<any[]>(scenes);
  // The card size chosen for every library; Scenes stay one whole grid, since acts are reordered by dragging across it.
  const [density, setDensity] = useMediaDensity();
  const [draggedSceneId, setDraggedSceneId] = useState<string | null>(null);
  const [dragOverSceneId, setDragOverSceneId] = useState<string | null>(null);
  const [dropPosition, setDropPosition] = useState<"before" | "after" | null>(null);

  useEffect(() => {
    setLocalScenes(scenes);
  }, [scenes]);

  const handleDragStart = (sceneId: string) => (e: React.DragEvent) => {
    setDraggedSceneId(sceneId);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", sceneId);
  };

  const handleDragOver = (sceneId: string) => (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (draggedSceneId === sceneId) {
      if (dragOverSceneId !== null) {
        setDragOverSceneId(null);
        setDropPosition(null);
      }
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const midpoint = rect.left + rect.width / 2;
    const pos = e.clientX < midpoint ? "before" : "after";
    if (dragOverSceneId !== sceneId || dropPosition !== pos) {
      setDragOverSceneId(sceneId);
      setDropPosition(pos);
    }
  };

  const handleDragLeave = (sceneId: string) => (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      if (dragOverSceneId === sceneId) {
        setDragOverSceneId(null);
        setDropPosition(null);
      }
    }
  };

  const handleDragEnd = () => {
    setDraggedSceneId(null);
    setDragOverSceneId(null);
    setDropPosition(null);
  };

  const handleDrop = (targetSceneId: string) => async (e: React.DragEvent) => {
    e.preventDefault();
    if (!draggedSceneId || draggedSceneId === targetSceneId) {
      handleDragEnd();
      return;
    }

    const current = [...localScenes];
    const sourceIndex = current.findIndex((s) => s.id === draggedSceneId);
    let targetIndex = current.findIndex((s) => s.id === targetSceneId);
    if (sourceIndex === -1 || targetIndex === -1) {
      handleDragEnd();
      return;
    }

    const [moved] = current.splice(sourceIndex, 1);
    targetIndex = current.findIndex((s) => s.id === targetSceneId);
    const insertIndex = dropPosition === "after" ? targetIndex + 1 : targetIndex;
    current.splice(insertIndex, 0, moved);

    setLocalScenes(current);
    handleDragEnd();

    try {
      const res = await fetch(`/api/projects/${projectId}/scenes/reorder`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sceneIds: current.map((s) => s.id) }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("scenes.reorderFailed"));
      setActionError(null);
      onRefresh();
    } catch (err) {
      console.error("Failed to reorder scenes:", err);
      setActionError(err instanceof Error ? err.message : t("scenes.reorderFailed"));
      setLocalScenes(scenes);
      onRefresh();
    }
  };

  const moveScene = async (sceneId: string, delta: -1 | 1) => {
    const current = [...localScenes];
    const from = current.findIndex((scene) => scene.id === sceneId);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= current.length) return;
    [current[from], current[to]] = [current[to], current[from]];
    setLocalScenes(current);
    try {
      const res = await fetch(`/api/projects/${projectId}/scenes/reorder`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sceneIds: current.map((scene) => scene.id) }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("scenes.reorderFailed"));
      setActionError(null);
      onRefresh();
    } catch (error) {
      setLocalScenes(scenes);
      setActionError(error instanceof Error ? error.message : t("scenes.reorderFailed"));
    }
  };


  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    await fetch(`/api/projects/${projectId}/scenes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName.trim() }),
    });
    setNewName("");
    setCreating(false);
    onRefresh();
  };

  const [sceneToDelete, setSceneToDelete] = useState<{ id: string; name: string; detail: string } | null>(null);
  const [deletingScene, setDeletingScene] = useState(false);

  const handleDeleteScene = async (sceneId: string, name: string) => {
    let impact: SceneDeletionImpact = { shots: 0, takes: 0, cues: 0 };
    try {
      const res = await fetch(`/api/projects/${projectId}/scenes/${sceneId}`);
      if (res.ok) {
        const data = await res.json();
        if (data.impact) impact = data.impact;
      }
    } catch {}

    const detail = sceneDeletionDetail(impact);

    setSceneToDelete({ id: sceneId, name, detail });
  };

  const handleConfirmDeleteScene = async () => {
    if (!sceneToDelete || deletingScene) return;
    setDeletingScene(true);
    try {
      // delete_scene: refused while any of its shots has queued or running jobs.
      await callOp(projectId, "delete_scene", { scene_id: sceneToDelete.id });
      setActionError(null);
      setSceneToDelete(null);
      onRefresh();
    } catch (err: any) {
      setActionError(err?.message || t("scenes.deleteFailed"));
    } finally {
      setDeletingScene(false);
    }
  };

  // An act is found by its name or by the line describing it — the two things
  // written on its card.
  const visibleScenes = localScenes.filter((scene) => matchesQuery(query, scene.name, scene.description));

  /*
    Grouped once for the whole grid. Each card used to filter the project's
    entire shot list itself, on every render of every card.
  */
  const shotsByScene = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const shot of shots) {
      const bucket = map.get(shot.scene_id);
      if (bucket) bucket.push(shot);
      else map.set(shot.scene_id, [shot]);
    }
    return map;
  }, [shots]);

  return (
    <div className="flex-1 overflow-y-auto bg-bg p-8 pb-40">
      {/* Standard Header */}
      <div className="flex items-center justify-between gap-4 mb-6">
        <h2 className="text-lg font-light text-ink flex-none">{t("scenes.title")}</h2>

        <div className="flex items-center gap-2.5 flex-1 justify-end">
          <SearchField value={query} onChange={setQuery} placeholder={t("scenes.search")} />
          <DensityToggle density={density} onDensity={setDensity} />
        </div>

        <button
          type="button"
          onClick={() => setCreating(true)}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 transition-all flex-none shadow-sm cursor-pointer"
        >
          <Icon.add size={12} strokeWidth={ICON_STROKE} />
          <span>{t("scenes.new")}</span>
        </button>

      </div>

      {actionError && (
        <p className="mb-4 text-2xs text-fail bg-fail-soft p-2.5 rounded-block border border-fail/20">
          {actionError}
        </p>
      )}

      {localScenes.length > 0 && visibleScenes.length === 0 ? (
        <NoSearchResults query={query} noun={t("scenes.noun")} />
      ) : null}

      {localScenes.length === 0 ? (
        <p className="text-xs text-ink-faint">{t("scenes.empty")}</p>
      ) : (
        <div className={mediaGrid(aspectRatio, density)}>
          {visibleScenes.map((scene) => (
          <SceneCard
            key={scene.id}
            scene={scene}
            sceneNumber={localScenes.indexOf(scene) + 1}
            sceneShots={shotsByScene.get(scene.id) || EMPTY_SHOTS}
            allAssets={allAssets}
            aspectRatio={aspectRatio}
            activeMenuId={activeMenuId}
            setActiveMenuId={setActiveMenuId}
            handleDeleteScene={handleDeleteScene}
            onOpenScene={onOpenScene}
            onMove={moveScene}
            canMoveEarlier={localScenes.indexOf(scene) > 0}
            canMoveLater={localScenes.indexOf(scene) < localScenes.length - 1}
            isDragging={draggedSceneId === scene.id}
            dragOverPosition={dragOverSceneId === scene.id ? dropPosition : null}
            onDragStart={handleDragStart(scene.id)}
            onDragOver={handleDragOver(scene.id)}
            onDragLeave={handleDragLeave(scene.id)}
            onDrop={handleDrop(scene.id)}
            onDragEnd={handleDragEnd}
          />
        ))}
      </div>
      )}

      {/* New Scene Modal */}
      {creating && (
        <Dialog label={t("scenes.new")} onClose={() => { setCreating(false); setNewName(""); }} className="w-full max-w-sm">
          <form
            onSubmit={handleCreate}
            className="w-full max-w-sm bg-surface-1 border border-hairline rounded-block p-6 shadow-2xl space-y-4 font-sans"
          >
            <h3 className="text-base font-light text-ink">{t("scenes.new")}</h3>
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t("scenes.namePlaceholder")}
              className="w-full px-3.5 py-2 rounded-block bg-surface-2 border border-hairline text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:border-ink-faint"
            />
            <div className="flex items-center gap-2 pt-2">
              <button
                type="submit"
                disabled={!newName.trim()}
                className="flex-1 py-2.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 transition-all shadow disabled:opacity-40 cursor-pointer"
              >
                {t("scenes.add")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCreating(false);
                  setNewName("");
                }}
                className="px-5 py-2.5 rounded-full bg-surface-2 text-ink-dim hover:text-ink text-xs transition-colors cursor-pointer"
              >
                {t("common.cancel")}
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {/* Delete Scene Confirmation Modal */}
      {sceneToDelete && (
        <DeleteSceneDialog name={sceneToDelete.name} detail={sceneToDelete.detail} deleting={deletingScene} onConfirm={handleConfirmDeleteScene} onClose={() => setSceneToDelete(null)} />
      )}

    </div>
  );
}
