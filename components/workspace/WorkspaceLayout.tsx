"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import Link from "next/link";
import { Icon, ICON_STROKE } from "../ui/icons";
import { draftStoryboardPrompt } from "@/src/prompt/storyboard-draft";
import { STYLE_PRESET_LABELS } from "./create-bar/model";
import type { AspectRatio, ImageQuality, VideoQuality } from "@/src/server/comfy/dims";
import { NavigationRail, type MainNavTab } from "./NavigationRail";
import { ScriptView } from "./ScriptView";
import { ScenesView } from "./ScenesView";
import { CanvasView } from "./CanvasView";
import { Wordmark } from "../ui/Wordmark";
import { SceneDetailView } from "./SceneDetailView";
import { EditorView } from "./editor/EditorView";
import { CreateBar } from "./CreateBar";
import { AssetsView } from "../assets/AssetsView";
import { AudioView } from "../assets/AudioView";
import { ImagesView } from "../assets/ImagesView";
import { VideosView, type VideosFilter } from "../sequence/VideosView";
import { SettingsDrawer, type SettingsTab } from "../settings/SettingsDrawer";
import type { ProviderKind } from "../settings/providers/ProviderDetail";
import { MissingModelsDialog } from "../settings/MissingModelsDialog";
import { LogsDrawer, queueJobLabel } from "../logs/LogsDrawer";
import { CommandPalette } from "./CommandPalette";
import { ActivityPanel } from "./ActivityPanel";
import { JobNotice, useJobNotice } from "./JobNotice";
import { placeName as namePlace, workspacePlaces, type Place } from "./places";
import { StudioControls } from "../ui/StudioControls";
import { subscribeQueueEvents } from "../ui/queue-state";
import { callOp } from "../ui/ops";
import { useT } from "@/src/i18n";
import { mediaRequestUrl } from "@/src/media/media-url";
import { stylePresetKey } from "@/src/i18n/style-presets";

export interface WorkspaceProject {
  id: string;
  name: string;
  aspect_ratio: AspectRatio;
  video_quality: VideoQuality;
  image_quality: ImageQuality;
  resolution: string;
  style_preset: string;
  script_text?: string | null;
}

const LINKABLE_TABS: MainNavTab[] = ["canvas", "script", "images", "videos", "characters", "locations", "objects", "scenes", "assembly", "audio"];

/** Where the workspace is, as the URL names it: the tab, then the scene, shot or asset open in it. */
interface WorkspaceLocation {
  tab: MainNavTab;
  scene: string | null;
  shot: string | null;
  asset: string | null;
}

function readLocation(search: string): Partial<WorkspaceLocation> {
  const params = new URLSearchParams(search);
  const linkedTab = params.get("tab");
  const tab: MainNavTab | undefined = linkedTab && (LINKABLE_TABS as string[]).includes(linkedTab)
    ? (linkedTab as MainNavTab)
    // The Storyboard and Shots boards became the Scenes drill-down; Storyboards became Images.
    : linkedTab === "storyboard" || linkedTab === "shots" ? "scenes"
    : linkedTab === "storyboards" ? "images"
    : undefined;
  return { tab, scene: params.get("scene"), shot: params.get("shot"), asset: params.get("asset") };
}

export function locationSearch(location: WorkspaceLocation): string {
  const params = new URLSearchParams();
  params.set("tab", location.tab);
  if (location.tab === "scenes" && location.scene) params.set("scene", location.scene);
  if (location.tab === "scenes" && location.shot) params.set("shot", location.shot);
  if ((location.tab === "characters" || location.tab === "locations" || location.tab === "objects") && location.asset) params.set("asset", location.asset);
  return `?${params.toString()}`;
}

/** Every shot in film order: scenes by their order, shots by theirs within each. */
export function filmOrder<T extends { id: string; scene_id?: string | null; order_index?: number | null }>(
  scenes: Array<{ id: string; order_index?: number | null }>,
  shots: T[],
): T[] {
  const sceneRank = new Map(scenes.map((scene) => [scene.id, scene.order_index ?? 0]));
  return shots
    .filter((shot) => shot.scene_id && sceneRank.has(shot.scene_id))
    .slice()
    .sort((a, b) => (sceneRank.get(a.scene_id!)! - sceneRank.get(b.scene_id!)!) || ((a.order_index ?? 0) - (b.order_index ?? 0)));
}

/*
  Until the project's first answer lands, every view would show its empty
  state ("No scenes yet."); a link to a removed project would show that
  forever. So the views stay covered until the project is known, an unknown
  id says so, and a folder that cannot be read shows why.
*/
export type ProjectLoadState = "loading" | "ready" | "missing" | "failed";

/** The state after the project request answers. An open project keeps its view through a failed refresh. */
export function projectLoadState(previous: ProjectLoadState, status: number, found: boolean): ProjectLoadState {
  if (found) return "ready";
  if (status === 404) return "missing";
  return previous === "ready" ? "ready" : "failed";
}

/** Covers the views until the project loads. */
export function ProjectLoadCover({ state, error, onRetry }: { state: ProjectLoadState; error: string; onRetry: () => void }) {
  const t = useT();
  if (state === "ready") return null;
  const back = (primary: boolean) => (
    <Link href="/" className={primary
      ? "inline-flex items-center px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90"
      : "inline-flex items-center px-3.5 py-1.5 rounded-full border border-hairline text-ink text-xs hover:bg-surface-2"}>
      {t("workspace.backToProjects")}
    </Link>
  );
  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-bg p-8">
      {state === "missing" ? (
        <div role="alert" className="max-w-sm space-y-3 text-center">
          <p className="text-sm text-ink">{t("workspace.notFound")}</p>
          <p className="text-xs text-ink-dim">{t("workspace.notFoundHint")}</p>
          {back(true)}
        </div>
      ) : state === "failed" ? (
        <div role="alert" className="max-w-md space-y-3 text-center">
          <p className="text-sm text-ink">{t("workspace.cannotOpen")}</p>
          <p className="text-xs text-ink-dim break-words">{error}</p>
          <div className="flex items-center justify-center gap-2">
            <button type="button" onClick={onRetry}
              className="inline-flex items-center px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 cursor-pointer">
              {t("common.tryAgain")}
            </button>
            {back(false)}
          </div>
        </div>
      ) : (
        <p className="text-xs text-ink-faint">{t("common.loading")}</p>
      )}
    </div>
  );
}

export function WorkspaceLayout({ projectId }: { projectId: string }) {
  const t = useT();
  const [activeTab, setActiveTab] = useState<MainNavTab>("canvas");
  /** The Canvas URL a card's Go to left from, while its Back to Canvas is offered. */
  const [canvasReturn, setCanvasReturn] = useState<string | null>(null);
  // Decided once, on the first load, and never over a tab named in the URL.
  const openingTabChosen = useRef(false);
  const linkedShotPending = useRef<string | null>(null);
  const [locationReady, setLocationReady] = useState(false);
  const [imageCount, setImageCount] = useState(0);
  const [videoCount, setVideoCount] = useState(0);
  const [audioCount, setAudioCount] = useState(0);

  /** Drilled into a scene. Null means the scene card grid. */
  const [selectedSceneId, setSelectedSceneId] = useState<string | null>(null);
  /** Third level: the video folder opened from a shot card. */
  const [selectedShotFolderId, setSelectedShotFolderId] = useState<string | null>(null);
  const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
  /** Set when Choose on a shot sent the user to the Videos library for its takes. */
  const [takeFocusShotId, setTakeFocusShotId] = useState<string | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [project, setProject] = useState<WorkspaceProject | null>(null);
  const [loadState, setLoadState] = useState<ProjectLoadState>("loading");
  const [loadError, setLoadError] = useState("");
  const [shots, setShots] = useState<any[]>([]);
  const [scenes, setScenes] = useState<any[]>([]);
  const [assets, setAssets] = useState<any[]>([]);

  // Overlays & Drawers
  const [showSettings, setShowSettings] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [generationProvider, setGenerationProvider] = useState<{ provider: "fal" | "local" | "modal" | "runninghub"; connection_id: string } | null>(null);
  const [providers, setProviders] = useState<Array<{
    provider: "fal" | "local" | "modal" | "runninghub";
    id: string;
    name: string;
    status: "available" | "not_setup" | "unavailable" | "not_tested";
    statusDetail?: string;
  }>>([]);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("providers");
  const [settingsProvider, setSettingsProvider] = useState<ProviderKind | undefined>(undefined);
  const [generatorTrigger, setGeneratorTrigger] = useState<any>(null);
  const [guideAudioRequest, setGuideAudioRequest] = useState<{ id: string; name: string; file_path: string; shotId: string; nonce: number } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [folderBarOpen, setFolderBarOpen] = useState(false);
  const [shotTab, setShotTab] = useState<VideosFilter>("storyboards");

  /** Go where a URL points: on the first load, and on Back and Forward. */
  const applyLocation = useCallback((search: string, fromHistory = false) => {
    const linked = readLocation(search);
    // Back to the entry the project opened on, with no tab named, is the Canvas it opened to.
    const tab = linked.tab ?? (fromHistory ? "canvas" : undefined);
    if (tab) {
      openingTabChosen.current = true;
      setActiveTab(tab);
    }
    setSelectedAssetId(linked.asset ?? null);
    setSelectedSceneId(linked.scene ?? null);
    linkedShotPending.current = linked.shot ?? null;
    setSelectedShotFolderId(linked.shot ?? null);
    setSelectedShotId(linked.shot ?? null);
    setTakeFocusShotId(null);
    setCreateOpen(false);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    applyLocation(window.location.search);
    setLocationReady(true);
    const onPop = () => applyLocation(window.location.search, true);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [applyLocation]);

  // Back on the Canvas, by the pill, Back or the rail, there is nothing left to return to.
  useEffect(() => {
    if (activeTab === "canvas") setCanvasReturn(null);
  }, [activeTab]);

  // The URL follows the workspace, so Back and Forward step through it and a link opens the same place.
  // It waits for the render that applied the linked location, so it never writes over the link.
  useEffect(() => {
    if (typeof window === "undefined" || !locationReady) return;
    const next = locationSearch({ tab: activeTab, scene: selectedSceneId, shot: selectedShotFolderId, asset: selectedAssetId });
    const was = readLocation(window.location.search);
    // Compared as written, so the bare entry the project opened on reads as its Canvas.
    if (next === locationSearch({ tab: was.tab ?? "canvas", scene: was.scene ?? null, shot: was.shot ?? null, asset: was.asset ?? null })) return;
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

  // The Projects page lists recently opened projects first.
  useEffect(() => {
    callOp(projectId, "mark_project_opened").catch(() => {});
  }, [projectId]);

  const [pendingJobs, setPendingJobs] = useState(0);

  const refreshPendingCount = useCallback(async () => {
    try {
      const res = await fetch(`/api/queue?projectId=${projectId}`);
      if (!res.ok) return;
      const data = await res.json();
      setPendingJobs(data.pending || 0);
    } catch {}
  }, [projectId]);

  /*
    Refreshes overlap (each folder change asks for one); only the newest may
    apply, or an older answer that arrives last puts stale shots back, or
    another project's after a switch.
  */
  const refreshSeq = useRef(0);
  const refreshData = useCallback(async () => {
    const seq = ++refreshSeq.current;
    try {
      const [projRes, shotsRes, scenesRes, assetsRes, summaryRes, queueRes, settingsRes] = await Promise.all([
        fetch(`/api/projects/${projectId}`),
        fetch(`/api/projects/${projectId}/shots`),
        fetch(`/api/projects/${projectId}/scenes`),
        fetch(`/api/projects/${projectId}/assets`),
        fetch(`/api/projects/${projectId}/summary`),
        fetch(`/api/queue?projectId=${projectId}`),
        fetch("/api/settings"),
      ]);
      const [projData, shotsData, scenesData, assetsData, summaryData, queueData, sData] = await Promise.all([
        projRes.json().catch(() => ({})),
        shotsRes.json(),
        scenesRes.json(),
        assetsRes.json(),
        summaryRes.json(),
        queueRes.ok ? queueRes.json() : null,
        settingsRes.ok ? settingsRes.json() : null,
      ]);
      if (seq !== refreshSeq.current) return;

      const current = projData.project;
      if (current) setProject(current);
      else setLoadError(typeof projData.error === "string" ? projData.error : `HTTP ${projRes.status}`);
      setLoadState((state) => projectLoadState(state, projRes.status, !!current));

      if (shotsData.shots) setShots(shotsData.shots);
      if (scenesData.scenes) setScenes(scenesData.scenes);
      if (assetsData.assets) setAssets(assetsData.assets);

      if (typeof summaryData.images === "number") setImageCount(summaryData.images);
      if (typeof summaryData.videos === "number") setVideoCount(summaryData.videos);
      if (typeof summaryData.audio === "number") setAudioCount(summaryData.audio);

      if (queueData) setPendingJobs(queueData.pending || 0);

      if (sData) {
        if (sData.generationProvider) setGenerationProvider(sData.generationProvider);
        if (Array.isArray(sData.providers)) setProviders(sData.providers);
      }
    } catch (err) {
      if (seq !== refreshSeq.current) return;
      console.error("Failed to load workspace data:", err);
      setLoadError(err instanceof Error ? err.message : String(err));
      setLoadState((state) => (state === "loading" ? "failed" : state));
    }
  }, [projectId]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  // When switching tabs, reset subselection
  const handleTabChange = (newTab: MainNavTab) => {
    if (newTab !== activeTab) {
      setSelectedAssetId(null);
      setSelectedShotId(null);
      setSelectedShotFolderId(null);
      setTakeFocusShotId(null);
      setActiveTab(newTab);
      // Every page starts with the generator minimized to its Generate pill.
      setCreateOpen(false);
      setGeneratorTrigger(null);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.key) return;
      const el = document.activeElement;
      const typing =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        (el as HTMLElement)?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((open) => !open);
        return;
      }
      if (e.key === "Escape" && createOpen && !typing) {
        setCreateOpen(false);
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "c") {
        if (activeTab === "images" || activeTab === "videos") {
          e.preventDefault();
          setCreateOpen(true);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [createOpen, activeTab]);

  const [jobCompletionTick, setJobCompletionTick] = useState(0);

  useEffect(() => {
    return subscribeQueueEvents((data) => {
      if (data.type === 'provider-changed') {
        refreshData();
        setJobCompletionTick((t) => t + 1);
        return;
      }
      if (typeof data.pending === "number") {
        setPendingJobs(data.pending);
      }
      // Another project's job changes nothing on this screen but the pending count.
      if (data.projectId && data.projectId !== projectId) return;
      // The project folder changed (an agent's edit, a landed render); read it again.
      if (data.status === "synced") {
        refreshData();
        setJobCompletionTick((t) => t + 1);
        return;
      }
      if (
        data.status === "queued" ||
        data.status === "done" ||
        data.status === "failed" ||
        data.status === "cancelled" ||
        data.status === "canceled"
      ) {
        refreshPendingCount();
        if (data.status !== "queued") {
          setJobCompletionTick((t) => t + 1);
        }
      }
    });
  }, [refreshPendingCount, refreshData, projectId]);

  const selectedScene = scenes.find((s) => s.id === selectedSceneId);
  const selectedSceneNumber = selectedScene
    ? scenes
        .slice()
        .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0))
        .findIndex((s) => s.id === selectedScene.id) + 1
    : 1;

  const selectedShotFolder = shots.find((s) => s.id === selectedShotFolderId);
  const selectedShot = shots.find((s) => s.id === selectedShotId);
  // The shots either side of the open one in the film, for stepping and for playing a take in context.
  const orderedShots = filmOrder(scenes, shots);
  const openShotIndex = selectedShotFolder ? orderedShots.findIndex((shot) => shot.id === selectedShotFolder.id) : -1;
  const shotBefore = openShotIndex > 0 ? orderedShots[openShotIndex - 1] : null;
  const shotAfter = openShotIndex >= 0 && openShotIndex < orderedShots.length - 1 ? orderedShots[openShotIndex + 1] : null;
  const contextClip = (shot: any) => shot?.current_take?.file_path
    ? {
        src: mediaRequestUrl(shot.current_take.file_path),
        duration_s: shot.current_take.duration_s,
        label: t("folder.shotOfScene", { scene: String(shot.scene_number ?? (shot.scene_order_index ?? 0) + 1).padStart(2, "0"), shot: String(shot.shot_number ?? (shot.order_index ?? 0) + 1).padStart(2, "0") }),
      }
    : null;
  const openShot = (shot: any) => {
    setSelectedSceneId(shot.scene_id);
    setSelectedShotFolderId(shot.id);
    setSelectedShotId(shot.id);
    setCreateOpen(false);
  };
  const selectedAsset = assets.find((a) => a.id === selectedAssetId);

  /** Open a place: a tab, a scene, a shot's folder, or a reference's. */
  const goTo = (place: Place) => {
    setTakeFocusShotId(null);
    setCreateOpen(false);
    setGeneratorTrigger(null);
    if (place.kind === "tab") {
      setSelectedAssetId(null);
      setSelectedSceneId(null);
      setSelectedShotFolderId(null);
      setSelectedShotId(null);
      setActiveTab(place.tab);
      return;
    }
    if (place.kind === "asset") {
      const asset = assets.find((row) => row.id === place.id);
      const tab: MainNavTab | null = asset?.kind === "character" ? "characters" : asset?.kind === "location" ? "locations" : asset?.kind === "object" ? "objects" : null;
      if (!tab) return;
      setSelectedSceneId(null);
      setSelectedShotFolderId(null);
      setSelectedShotId(null);
      setActiveTab(tab);
      setSelectedAssetId(place.id);
      return;
    }
    setSelectedAssetId(null);
    setActiveTab("scenes");
    if (place.kind === "scene") {
      setSelectedSceneId(place.id);
      setSelectedShotFolderId(null);
      setSelectedShotId(null);
      return;
    }
    const shot = shots.find((row) => row.id === place.id);
    if (shot) openShot(shot);
  };
  /** A place's own link, for a new tab: the same URL the workspace writes when it goes there. */
  const placeHref = (place: Place) => {
    const shot = place.kind === "shot" ? shots.find((row) => row.id === place.id) : null;
    const asset = place.kind === "asset" ? assets.find((row) => row.id === place.id) : null;
    const tab: MainNavTab = place.kind === "tab" ? place.tab
      : place.kind === "asset" ? (asset?.kind === "location" ? "locations" : asset?.kind === "object" ? "objects" : "characters")
      : "scenes";
    return `${typeof window === "undefined" ? "" : window.location.pathname}${locationSearch({
      tab,
      scene: place.kind === "scene" ? place.id : shot?.scene_id ?? null,
      shot: shot?.id ?? null,
      asset: place.kind === "asset" ? place.id : null,
    })}`;
  };
  /** Going from the Canvas to a card's place keeps the Canvas, open scene and shot included, to come back to. */
  const goFromCanvas = (place: Place) => {
    setCanvasReturn(window.location.search);
    goTo(place);
  };
  const backToCanvas = () => {
    const search = canvasReturn ?? "?tab=canvas";
    window.history.pushState(null, "", `${window.location.pathname}${search}`);
    applyLocation(search, true);
  };
  const places = useMemo(() => workspacePlaces({ scenes, shots, assets, t }), [scenes, shots, assets, t]);
  const nameOf = (place: Place) => namePlace(place, { scenes, shots, assets, t });
  const { notice, dismiss: dismissNotice } = useJobNotice(projectId);
  // Inside a character, location, object or shot folder the generator docks, minimized to a Generate pill until opened; a click outside minimizes it again.
  const inFolder = !!selectedShotFolder || !!selectedAsset;
  const barOpen = createOpen || (inFolder && folderBarOpen);
  // The media libraries minimize the generator to the same Generate pill, raised above their pager.
  const isMediaTab = activeTab === "images" || activeTab === "videos" || activeTab === "audio";
  const storyboardFolderId = selectedShotFolder
    ? assets.find((asset) => asset.kind === "storyboard" && asset.shot_id === selectedShotFolder.id)?.id ?? null
    : null;

  /*
    A shot folder's generator follows its tab: Storyboard is one film still for
    the storyboard folder, Audio the speaker's line in their voice, Videos the shot's take.
    Assets need no setup; the bar already drafts their reference sheet.
  */
  const armFolderBar = useCallback(() => {
    if (selectedShotFolder) {
      if (shotTab === "storyboards") {
        setSelectedShotId(null);
        setGeneratorTrigger({
          mode: "media",
          ...(storyboardFolderId ? { targetAssetId: storyboardFolderId } : {}),
          prompt: draftStoryboardPrompt({
            aspectRatio: project?.aspect_ratio || "16:9",
            style: STYLE_PRESET_LABELS[project?.style_preset || "cinematic"] || null,
            description: selectedShotFolder.description,
          }),
          locked: true,
        });
      } else if (shotTab === "audio") {
        setSelectedShotId(selectedShotFolder.id);
        // The shot's speaker is known: they speak, and their line arrives filled in.
        const line = selectedShotFolder.intent?.dialogue?.[0];
        const speaker = line && assets.find((asset) => asset.kind === "character" && asset.name === line.speaker);
        setGeneratorTrigger({
          mode: "shot", audioKind: "speech", targetShotId: selectedShotFolder.id,
          ...(line?.text ? { prompt: line.text } : {}),
          ...(speaker ? { speakerId: speaker.id } : {}),
        });
      } else {
        setSelectedShotId(selectedShotFolder.id);
        setGeneratorTrigger(null);
      }
    }
    setFolderBarOpen(true);
  }, [selectedShotFolder, shotTab, storyboardFolderId, project, assets]);

  useEffect(() => {
    if (folderBarOpen && selectedShotFolder) armFolderBar();
  }, [shotTab]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setFolderBarOpen(false); }, [selectedShotFolderId, selectedAssetId]);

  const shotFolderTitle = (() => {
    if (!selectedScene || !selectedShotFolder) return t("nav.videos");
    const sceneNum = String(selectedSceneNumber).padStart(2, "0");
    const sceneName = selectedScene.name.replace(/^\s*\d+\s*[-—–:]\s*/, "").trim();
    const shotNum = String(selectedShotFolder.shot_number || 1).padStart(2, "0");

    // Only use an explicit, short description — never fall back to full prompt action prose
    const desc = selectedShotFolder.description?.trim();
    const isProseAction = desc && desc === selectedShotFolder.intent?.action?.trim();
    const shortDesc =
      desc && !isProseAction
        ? desc.length > 36
          ? desc.slice(0, 34).trim() + "…"
          : desc
        : null;

    const scenePart = sceneName ? t("folder.sceneNamed", { number: sceneNum, name: sceneName }) : t("folder.scene", { number: sceneNum });
    const shotPart = shortDesc ? t("folder.shotNamed", { number: shotNum, name: shortDesc }) : t("folder.shot", { number: shotNum });

    return `${scenePart} · ${shotPart}`;
  })();

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-bg text-ink select-none font-sans">
      {/* Top Application Bar */}
      <header className="h-12 border-b border-hairline bg-surface-1/40 flex items-center justify-between px-4 z-20 flex-none select-none">
        {/* Left: project name & breadcrumb */}
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/"
            className="flex items-center gap-2 text-ink hover:opacity-80 transition-opacity group flex-none"
            title={t("workspace.backToProjects")}
          >
            <Wordmark className="h-4 w-auto" />
          </Link>

          <span className="text-ink-faint">/</span>

          <span className="text-xs font-light text-ink truncate max-w-xs">{project?.name || (loadState === "missing" ? t("workspace.notFound") : t("common.loading"))}</span>

          {stylePresetKey(project?.style_preset) && (
            <span className="hidden sm:inline-block text-2xs px-2 py-0.5 rounded-full bg-surface-2 text-ink-dim border border-hairline">
              {t(stylePresetKey(project?.style_preset)!)}
            </span>
          )}
        </div>

        {/* Right: Actions & Drawers */}
        <div className="flex items-center gap-2 flex-none">
          <button
            type="button"
            onClick={() => setShowPalette(true)}
            className="px-2.5 py-1 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors flex items-center gap-1.5 border border-hairline"
            title={t("palette.open")}
            aria-label={t("palette.title")}
          >
            <Icon.search size={13} strokeWidth={ICON_STROKE} />
            <kbd className="hidden md:inline font-mono text-2xs text-ink-dim">Ctrl K</kbd>
          </button>
          <button
            type="button"
            onClick={() => setShowActivity(true)}
            className="px-2.5 py-1 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors flex items-center gap-1.5 border border-hairline"
            title={t("activity.open")}
          >
            <Icon.activity size={13} strokeWidth={ICON_STROKE} />
            <span className="hidden sm:inline">{t("activity.title")}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowLogs(true)}
            className="px-2.5 py-1 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors flex items-center gap-1.5 border border-hairline"
            title={t("workspace.openJobs")}
          >
            <Icon.queue size={13} strokeWidth={ICON_STROKE} className={pendingJobs > 0 ? "text-accent" : ""} />
            <span className="hidden sm:inline">{t("workspace.jobs")}</span>
            {pendingJobs > 0 && (
              <span className="px-1.5 py-px rounded-full bg-accent text-bg font-mono text-2xs font-medium">
                {pendingJobs}
              </span>
            )}
          </button>

          <StudioControls
            onOpenSettings={(provider) => {
              setSettingsTab("providers");
              setSettingsProvider(provider);
              setShowSettings(true);
            }}
            onProviderChange={(p) => {
              setGenerationProvider(p);
              refreshData();
            }}
            refreshTrigger={jobCompletionTick}
          />
        </div>
      </header>

      {/* Main Workspace Body */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left Navigation Rail */}
        <NavigationRail
          activeTab={activeTab}
          setActiveTab={handleTabChange}
          imageCount={imageCount}
          videoCount={videoCount}
          audioCount={audioCount}
          scenes={scenes.map((s) => ({
            id: s.id,
            name: s.name,
            shotCount: shots.filter((shot) => shot.scene_id === s.id).length,
          }))}
          characterCount={assets.filter((a) => a.kind === "character").length}
          locationCount={assets.filter((a) => a.kind === "location").length}
          objectCount={assets.filter((a) => a.kind === "object").length}
        />

        {/* Middle Main Content Area */}
        <main className="flex-1 flex flex-col overflow-hidden bg-bg relative">
          <ProjectLoadCover state={loadState} error={loadError} onRetry={() => { setLoadState("loading"); refreshData(); }} />
          {canvasReturn && activeTab !== "canvas" && (
            <button type="button" onClick={backToCanvas}
              className="absolute top-3 left-1/2 -translate-x-1/2 z-30 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium shadow-sm hover:bg-accent/90 cursor-pointer">
              <Icon.stepBack size={12} strokeWidth={ICON_STROKE} />
              <span>{t("canvas.back")}</span>
            </button>
          )}
          {project && <div className={activeTab === "script" ? "flex flex-1 min-h-0" : "hidden"}><ScriptView project={project} active={activeTab === "script"} onSaved={refreshData} shots={shots}
            onOpenShot={(id) => goTo({ kind: "shot", id })} shotHref={(id) => placeHref({ kind: "shot", id })} /></div>}
          {activeTab === "script" ? null : activeTab === "audio" ? (
            <AudioView
              projectId={projectId}
              onRefresh={refreshData}
              refreshTrigger={jobCompletionTick}
              onReusePrompt={(opts) => {
                setGeneratorTrigger({ ...opts });
                setCreateOpen(true);
              }}
            />
          ) : activeTab === "images" ? (
            <ImagesView
              projectId={projectId}
              aspectRatio={project?.aspect_ratio || "16:9"}
              allAssets={assets}
              onRefresh={refreshData}
              refreshTrigger={jobCompletionTick}
              onTriggerGenerator={(opts) => {
                setGeneratorTrigger({ ...opts });
                setCreateOpen(true);
              }}
            />
          ) : activeTab === "videos" ? (
            <VideosView
              projectId={projectId}
              onCreateAudio={(options) => { setGeneratorTrigger({ mode: 'shot', audioKind: options.kind, targetShotId: options.shotId, sourceTake: options.sourceTake }); setCreateOpen(true); }}
              aspectRatio={project?.aspect_ratio || "16:9"}
              onRefresh={refreshData}
              refreshTrigger={jobCompletionTick}
              onRetryShot={(id) => {
                setSelectedShotId(id);
                setTakeFocusShotId(id);
                setCreateOpen(true);
              }}
              onTriggerGenerator={(opts) => {
                if (opts?.shotId) {
                  setSelectedShotId(opts.shotId);
                  setTakeFocusShotId(opts.shotId);
                } else {
                  setSelectedShotId(null);
                  setTakeFocusShotId(null);
                }
                setCreateOpen(true);
              }}
              focusShotId={takeFocusShotId}
              onClearFocusShot={() => {
                setTakeFocusShotId(null);
                setSelectedShotId(null);
              }}
            />
          ) : activeTab === "scenes" && selectedScene && selectedShotFolder ? (
            <VideosView
              projectId={projectId}
              onCreateAudio={(options) => { setGeneratorTrigger({ mode: 'shot', audioKind: options.kind, targetShotId: options.shotId ?? selectedShotFolder.id, sourceTake: options.sourceTake }); setCreateOpen(true); }}
              aspectRatio={project?.aspect_ratio || "16:9"}
              onRefresh={refreshData}
              onFilterChange={setShotTab}
              refreshTrigger={jobCompletionTick}
              onRetryShot={(id) => {
                setSelectedShotId(id);
                setCreateOpen(true);
              }}
              onTriggerGenerator={() => {
                setSelectedShotId(selectedShotFolder.id);
                setCreateOpen(true);
              }}
              focusShotId={selectedShotFolder.id}
              focusShot={selectedShotFolder}
              storyboardFolderId={assets.find((asset) => asset.kind === "storyboard" && asset.shot_id === selectedShotFolder.id)?.id ?? null}
              onReuseImagePrompt={(opts) => {
                // An image prompt, not the shot's: the bar leaves shot mode for the storyboard's folder.
                setSelectedShotId(null);
                setGeneratorTrigger({ ...opts, locked: true });
                setCreateOpen(true);
              }}
              onReuseAudio={(audio) => {
                setGeneratorTrigger(null);
                setSelectedShotId(selectedShotFolder.id);
                setGuideAudioRequest({ ...audio, shotId: selectedShotFolder.id, nonce: Date.now() });
                setCreateOpen(true);
              }}
              folderTitle={shotFolderTitle}
              contextBefore={contextClip(shotBefore)}
              contextAfter={contextClip(shotAfter)}
              onPrevShot={shotBefore ? () => openShot(shotBefore) : null}
              onNextShot={shotAfter ? () => openShot(shotAfter) : null}
              onClearFocusShot={() => {
                setSelectedShotFolderId(null);
                setSelectedShotId(null);
                setCreateOpen(false);
              }}
            />
          ) : activeTab === "scenes" && selectedScene ? (
            <SceneDetailView
              projectId={projectId}
              scene={selectedScene}
              shots={shots}
              allAssets={assets}
              aspectRatio={project?.aspect_ratio || "16:9"}
              selectedShotId={selectedShotFolderId}
              onOpenShot={(id) => {
                setSelectedShotFolderId(id);
                setSelectedShotId(id);
              }}
              onGenerateShot={(id) => {
                setSelectedShotFolderId(id);
                setSelectedShotId(id);
                setCreateOpen(true);
              }}
              onBack={() => {
                setSelectedSceneId(null);
                setSelectedShotFolderId(null);
                setSelectedShotId(null);
                setCreateOpen(false);
              }}
              onRefresh={refreshData}
            />
          ) : activeTab === "scenes" ? (
            <ScenesView
              projectId={projectId}
              scenes={scenes}
              shots={shots}
              allAssets={assets}
              aspectRatio={project?.aspect_ratio || "16:9"}
              onRefresh={refreshData}
              onOpenScene={(sceneId) => setSelectedSceneId(sceneId)}
            />
          ) : activeTab === "canvas" ? (
            <CanvasView
              projectName={project?.name || ""}
              scenes={scenes}
              shots={shots}
              assets={assets}
              aspectRatio={project?.aspect_ratio || "16:9"}
              goTo={{ href: placeHref, go: goFromCanvas }}
            />
          ) : activeTab === "assembly" ? (
            <EditorView projectId={projectId} aspectRatio={project?.aspect_ratio || "16:9"} refreshTrigger={jobCompletionTick} />
          ) : selectedAsset ? (
            <ImagesView
              projectId={projectId}
              aspectRatio={project?.aspect_ratio || "16:9"}
              allAssets={assets}
              focusAssetId={selectedAsset.id}
              folderTitle={t("folder.assetImages", { name: selectedAsset.name })}
              onClearFocusAsset={() => {
                setSelectedAssetId(null);
                setCreateOpen(false);
              }}
              onRefresh={refreshData}
              refreshTrigger={jobCompletionTick}
              onTriggerGenerator={(opts) => {
                const targetMode =
                  selectedAsset.kind === "character"
                    ? "face"
                    : selectedAsset.kind === "location"
                    ? "location"
                    : selectedAsset.kind === "object"
                    ? "object"
                    : opts.mode;
                setGeneratorTrigger({
                  ...opts,
                  mode: targetMode,
                  targetAssetId: selectedAsset.id,
                  locked: true,
                });
                setCreateOpen(true);
              }}
            />
          ) : (
            <AssetsView
              projectId={projectId}
              assets={assets}
              kindFilter={
                activeTab === "characters"
                  ? "character"
                  : activeTab === "locations"
                  ? "location"
                  : "object"
              }
              aspectRatio={project?.aspect_ratio || "16:9"}
              selectedAssetId={selectedAssetId}
              onSelectAsset={(id) => {
                setSelectedAssetId(id);
              }}
              onRefresh={refreshData}
              onTriggerGenerator={(opts) => {
                setGeneratorTrigger({ ...opts });
                setCreateOpen(true);
              }}
            />
          )}

          {(inFolder || isMediaTab) && !barOpen && (
            <button
              type="button"
              onClick={inFolder ? armFolderBar : () => setCreateOpen(true)}
              className={`absolute ${inFolder ? "bottom-6" : "bottom-16"} left-1/2 -translate-x-1/2 z-40 px-5 py-2.5 rounded-full bg-surface-1 hover:bg-surface-2 text-xs text-ink border border-hairline shadow-2xl transition-colors flex items-center gap-2 cursor-pointer`}
            >
              <Icon.generate size={13} strokeWidth={ICON_STROKE} className="text-accent" />
              <span>{t("common.generate")}</span>
            </button>
          )}

          {/* Create Bar / Generator */}
          <CreateBar
            projectId={projectId}
            audioShots={shots}
            onOpenSettingsConnections={() => {
              setSettingsTab("providers");
              setSettingsProvider(generationProvider?.provider);
              setShowSettings(true);
            }}
            generationProvider={generationProvider}
            providers={providers}
            projectAspectRatio={project?.aspect_ratio}
            projectVideoQuality={project?.video_quality}
            projectImageQuality={project?.image_quality}
            projectStylePreset={project?.style_preset}
            onProjectChange={refreshData}
            activeTab={activeTab}
            selectedShot={activeTab === "scenes" ? selectedShot : (takeFocusShotId ? selectedShot : null)}
            selectedAsset={selectedAsset}
            allAssets={assets}
            open={barOpen}
            onOpenChange={(next) => {
              setCreateOpen(next);
              if (!next) setFolderBarOpen(false);
              if (!next && !inFolder && (activeTab === "scenes" || activeTab === "videos")) setSelectedShotId(null);
              // A take's SFX shortcut ends when the bar closes, so a docked bar returns to video.
              if (!next) setGeneratorTrigger((trigger: any) => (trigger?.audioKind ? null : trigger));
            }}
            onCreated={() => {
              // The SFX shortcut is one track; afterwards the bar is the view's own generator again.
              setGeneratorTrigger((trigger: any) => (trigger?.audioKind ? null : trigger));
              if (
                activeTab !== "images" &&
                activeTab !== "videos" &&
                !selectedShotFolder &&
                !selectedAsset
              ) {
                setCreateOpen(false);
                setGeneratorTrigger(null);
              }
              refreshData();
            }}
            externalTrigger={generatorTrigger}
            guideAudioRequest={guideAudioRequest}
            docked={inFolder && barOpen}
          />
        </main>

        </div>

      {/* Slide-out Drawers & Overlays */}
      {showLogs && (
        <LogsDrawer
          projectId={projectId}
          onClose={() => setShowLogs(false)}
          placeName={nameOf}
          onOpenPlace={goTo}
        />
      )}
      {showPalette && <CommandPalette places={places} onGo={goTo} onClose={() => setShowPalette(false)} />}
      {showActivity && <ActivityPanel projectId={projectId} nameOf={nameOf} onGo={goTo} onClose={() => setShowActivity(false)} />}
      {notice && (
        <JobNotice
          notice={notice}
          placeName={nameOf}
          kindLabel={queueJobLabel}
          onOpen={goTo}
          onOpenJobs={() => setShowLogs(true)}
          onDismiss={dismissNotice}
        />
      )}

      <MissingModelsDialog
        onOpenModels={() => {
          setSettingsTab("providers");
          setSettingsProvider(generationProvider?.provider);
          setShowSettings(true);
        }}
      />

      {showSettings && (
        <SettingsDrawer
          projectId={projectId}
          onClose={() => setShowSettings(false)}
          onRefresh={refreshData}
          initialTab={settingsTab}
          initialProvider={settingsProvider}
        />
      )}
    </div>
  );
}
