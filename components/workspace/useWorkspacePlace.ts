import { useCallback, useEffect, useRef, useState } from "react";
import { locationSearch, readLocation } from "./location";
import type { MainNavTab } from "./NavigationRail";

/** Where in the workspace: a tab, and the scene, shot or asset open in it. */
interface Opened {
  scene?: string | null;
  shot?: string | null;
  asset?: string | null;
}

/**
 * The open tab, scene, shot and asset, kept in step with the URL. `onLeave`
 * runs when Back, Forward or a link moves somewhere else.
 */
export function useWorkspacePlace(shots: Array<{ id: string; scene_id?: string | null }>, onLeave: () => void) {
  const [activeTab, setActiveTab] = useState<MainNavTab>("scenes");
  const linkedShotPending = useRef<string | null>(null);
  const [locationReady, setLocationReady] = useState(false);
  /** Drilled into a scene. Null means the scene card grid. */
  const [selectedSceneId, setSelectedSceneId] = useState<string | null>(null);
  /** Third level: the video folder opened from a shot card. */
  const [selectedShotFolderId, setSelectedShotFolderId] = useState<string | null>(null);
  /** The shot the generator makes a take for; the open folder's, unless its Storyboard tab is showing. */
  const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const leave = useRef(onLeave);
  leave.current = onLeave;

  /** Open exactly this: whatever is not named is closed. */
  const open = useCallback((tab: MainNavTab, { scene = null, shot = null, asset = null }: Opened = {}) => {
    setActiveTab(tab);
    setSelectedSceneId(scene);
    setSelectedShotFolderId(shot);
    setSelectedShotId(shot);
    setSelectedAssetId(asset);
  }, []);

  /** Open a shot's folder in the scene it belongs to, or close it. */
  const openShotFolder = useCallback((shotId: string | null) => {
    setSelectedShotFolderId(shotId);
    setSelectedShotId(shotId);
  }, []);

  /** Go where a URL points: on the first load, and on Back and Forward. */
  const applyLocation = useCallback((search: string, fromHistory = false) => {
    const linked = readLocation(search);
    // Back to the entry the project opened on, with no tab named, is Scenes.
    const tab = linked.tab ?? (fromHistory ? "scenes" : undefined);
    if (tab) setActiveTab(tab);
    setSelectedAssetId(linked.asset ?? null);
    setSelectedSceneId(linked.scene ?? null);
    linkedShotPending.current = linked.shot ?? null;
    setSelectedShotFolderId(linked.shot ?? null);
    setSelectedShotId(linked.shot ?? null);
    leave.current();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    applyLocation(window.location.search);
    setLocationReady(true);
    const onPop = () => applyLocation(window.location.search, true);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [applyLocation]);

  // The URL follows the workspace, so Back and Forward step through it and a link opens the same place.
  // It waits for the render that applied the linked location, so it never writes over the link.
  useEffect(() => {
    if (typeof window === "undefined" || !locationReady) return;
    const next = locationSearch({ tab: activeTab, scene: selectedSceneId, shot: selectedShotFolderId, asset: selectedAssetId });
    const was = readLocation(window.location.search);
    // Compared as written, so the bare entry the project opened on reads as Scenes.
    if (next === locationSearch({ tab: was.tab ?? "scenes", scene: was.scene ?? null, shot: was.shot ?? null, asset: was.asset ?? null }))
      return;
    // A linked shot gaining its scene once the shots load is the same place, not a new step.
    const sameStep = !!selectedShotFolderId && was.shot === selectedShotFolderId;
    const url = `${window.location.pathname}${next}`;
    if (sameStep) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
  }, [locationReady, activeTab, selectedSceneId, selectedShotFolderId, selectedAssetId]);

  useEffect(() => {
    const linkedShotId = linkedShotPending.current;
    if (!linkedShotId || shots.length === 0) return;
    linkedShotPending.current = null;
    if (selectedShotFolderId !== linkedShotId) return;
    const shot = shots.find((candidate) => candidate.id === linkedShotId);
    if (shot?.scene_id) setSelectedSceneId(shot.scene_id);
  }, [shots, selectedShotFolderId]);

  return {
    activeTab,
    setActiveTab,
    selectedSceneId,
    setSelectedSceneId,
    selectedShotFolderId,
    openShotFolder,
    selectedShotId,
    setSelectedShotId,
    selectedAssetId,
    setSelectedAssetId,
    open,
  };
}
