"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { fromOpenList } from "../ui/fromOpenList";
import { Icon, ICON_STROKE } from "../ui/icons";
import type { AssociatedTarget } from "../sequence/take-chains";
import { draftStoryboardPrompt } from "@/src/prompt/storyboard-draft";
import { STYLE_PRESET_LABELS } from "./create-bar/model";
import { NavigationRail, SectionTabs, type MainNavTab } from "./NavigationRail";
import { ScriptView } from "./ScriptView";
import { ScenesView } from "./ScenesView";
import { SceneDetailView } from "./SceneDetailView";
import { EditorView } from "./editor/EditorView";
import { CreateBar } from "./CreateBar";
import { AssetsView } from "../assets/AssetsView";
import { AudioView } from "../assets/AudioView";
import { ImagesView } from "../assets/ImagesView";
import { VideosView, type VideosFilter } from "../sequence/VideosView";
import { SettingsDrawer } from "../settings/SettingsDrawer";
import type { ProviderKind } from "../settings/providers/ProviderDetail";
import { MissingModelsDialog } from "../settings/MissingModelsDialog";
import { LogsDrawer, queueJobLabel } from "../logs/LogsDrawer";
import { CommandPalette } from "./CommandPalette";
import { ActivityPanel } from "./ActivityPanel";
import { JobNotice, useJobNotice } from "./JobNotice";
import { locationSearch } from "./location";
import { placeName as namePlace, placeThumb, workspacePlaces, type Place } from "./places";
import { ProjectLoadCover } from "./ProjectLoadCover";
import { contextClip, filmOrder, shotFolderTitle, shotNeighbours } from "./shot-folder";
import { useWorkspaceData } from "./useWorkspaceData";
import { useWorkspacePlace } from "./useWorkspacePlace";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { callOp } from "../ui/ops";
import { useT } from "@/src/i18n";

const ASSET_TABS: Record<string, MainNavTab> = { character: "characters", location: "locations", object: "objects" };

export function WorkspaceLayout({ projectId }: { projectId: string }) {
  const t = useT();
  const {
    project,
    loadState,
    loadError,
    retry,
    shots,
    scenes,
    assets,
    counts,
    generationProvider,
    setGenerationProvider,
    providers,
    pendingJobs,
    jobTick,
    refreshData,
  } = useWorkspaceData(projectId);

  /** Set when Choose on a shot sent the user to the Videos library for its takes. */
  const [takeFocusShotId, setTakeFocusShotId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const {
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
  } = useWorkspacePlace(shots, () => {
    setTakeFocusShotId(null);
    setCreateOpen(false);
  });

  // Overlays & Drawers
  const [showLogs, setShowLogs] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  /** The Settings drawer, open on this provider or on its own first page; null while closed. */
  const [settings, setSettings] = useState<{ provider?: ProviderKind } | null>(null);
  const openSettings = (provider?: ProviderKind) => setSettings({ provider });
  const [generatorTrigger, setGeneratorTrigger] = useState<any>(null);
  const [guideAudioRequest, setGuideAudioRequest] = useState<{
    id: string;
    name: string;
    file_path: string;
    shotId: string;
    nonce: number;
  } | null>(null);
  const [folderBarOpen, setFolderBarOpen] = useState(false);
  const [shotTab, setShotTab] = useState<VideosFilter>("storyboards");

  // The Projects page lists recently opened projects first.
  useEffect(() => {
    callOp(projectId, "mark_project_opened").catch(() => {});
  }, [projectId]);

  // A new tab opens on its first page, except Scenes, which keeps the scene that was open.
  const handleTabChange = (newTab: MainNavTab) => {
    if (newTab === activeTab) return;
    setSelectedAssetId(null);
    openShotFolder(null);
    setTakeFocusShotId(null);
    setActiveTab(newTab);
    // Every page starts with the generator minimized to its Generate pill.
    setCreateOpen(false);
    setGeneratorTrigger(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.key || fromOpenList(e)) return;
      const el = document.activeElement;
      const typing = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el as HTMLElement)?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((open) => !open);
        return;
      }
      // A dialog that took this Escape (Go to, the lightbox) has marked it handled: the bar under it stays.
      if (e.key === "Escape" && !e.defaultPrevented && createOpen && !typing) {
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

  const selectedScene = scenes.find((s) => s.id === selectedSceneId);
  const selectedShotFolder = shots.find((s) => s.id === selectedShotFolderId);
  const selectedShot = shots.find((s) => s.id === selectedShotId);
  // The shots either side of the open one in the film, for stepping and for playing a take in context.
  const { before: shotBefore, after: shotAfter } = shotNeighbours(filmOrder(scenes, shots), selectedShotFolder?.id);

  /** Go somewhere else in the project, leaving the generator and whatever was open. */
  const moveTo = (...place: Parameters<typeof open>) => {
    setCreateOpen(false);
    setGeneratorTrigger(null);
    setTakeFocusShotId(null);
    open(...place);
  };
  const openShot = (shot: any) => {
    setSelectedSceneId(shot.scene_id);
    openShotFolder(shot.id);
    setCreateOpen(false);
  };

  const navigateToAssociated = (target: AssociatedTarget) => {
    if (target.kind === "scene") moveTo("scenes", { scene: target.sceneId });
    else if (target.kind === "asset") moveTo(ASSET_TABS[target.assetKind], { asset: target.assetId });
    else {
      moveTo("scenes", { scene: target.sceneId, shot: target.shotId });
      if (target.shotTab) setShotTab(target.shotTab);
    }
  };
  const selectedAsset = assets.find((a) => a.id === selectedAssetId);

  /** Open a place: a tab, a scene, a shot's folder, or a reference's. */
  const goTo = (place: Place) => {
    if (place.kind === "tab") moveTo(place.tab);
    else if (place.kind === "scene") moveTo("scenes", { scene: place.id });
    else if (place.kind === "asset") {
      const tab = ASSET_TABS[assets.find((row) => row.id === place.id)?.kind];
      if (tab) moveTo(tab, { asset: place.id });
    } else {
      const shot = shots.find((row) => row.id === place.id);
      if (shot) moveTo("scenes", { scene: shot.scene_id, shot: shot.id });
    }
  };
  /** A place's own link, for a new tab: the same URL the workspace writes when it goes there. */
  const placeHref = (place: Place) => {
    const shot = place.kind === "shot" ? shots.find((row) => row.id === place.id) : null;
    const asset = place.kind === "asset" ? assets.find((row) => row.id === place.id) : null;
    const tab: MainNavTab =
      place.kind === "tab" ? place.tab : place.kind === "asset" ? (ASSET_TABS[asset?.kind] ?? "characters") : "scenes";
    return `${typeof window === "undefined" ? "" : window.location.pathname}${locationSearch({
      tab,
      scene: place.kind === "scene" ? place.id : (shot?.scene_id ?? null),
      shot: shot?.id ?? null,
      asset: place.kind === "asset" ? place.id : null,
    })}`;
  };
  const places = useMemo(() => workspacePlaces({ scenes, shots, assets, t }), [scenes, shots, assets, t]);
  const nameOf = (place: Place) => namePlace(place, { scenes, shots, assets, t });
  const thumbOf = (place: Place) => placeThumb(place, { shots, assets });
  const { notice, dismiss: dismissNotice } = useJobNotice(projectId);
  // Inside a character, location, object or shot folder the generator docks, minimized to a Generate pill until opened; a click outside minimizes it again.
  const inFolder = !!selectedShotFolder || !!selectedAsset;
  const barOpen = createOpen || (inFolder && folderBarOpen);
  // The media libraries minimize the generator to the same Generate pill, raised above their pager.
  const ofKind = (kind: string) => assets.filter((asset) => asset.kind === kind).length;
  const sectionTabs = (
    <SectionTabs
      activeTab={activeTab}
      onSelect={handleTabChange}
      counts={{ ...counts, characters: ofKind("character"), locations: ofKind("location"), objects: ofKind("object") }}
    />
  );
  const isMediaTab = activeTab === "images" || activeTab === "videos" || activeTab === "audio";
  const storyboardFolderId = selectedShotFolder
    ? (assets.find((asset) => asset.kind === "storyboard" && asset.shot_id === selectedShotFolder.id)?.id ?? null)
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
          mode: "shot",
          audioKind: "speech",
          targetShotId: selectedShotFolder.id,
          ...(line?.text ? { prompt: line.text } : {}),
          ...(speaker ? { speakerId: speaker.id } : {}),
        });
      } else {
        setSelectedShotId(selectedShotFolder.id);
        setGeneratorTrigger(null);
      }
    }
    setFolderBarOpen(true);
  }, [selectedShotFolder, shotTab, storyboardFolderId, project, assets, setSelectedShotId]);

  useEffect(() => {
    if (folderBarOpen && selectedShotFolder) armFolderBar();
  }, [shotTab]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setFolderBarOpen(false);
  }, [selectedShotFolderId, selectedAssetId]);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-bg text-ink select-none font-sans">
      <WorkspaceHeader
        name={project?.name || (loadState === "missing" ? t("workspace.notFound") : t("common.loading"))}
        stylePreset={project?.style_preset}
        pendingJobs={pendingJobs}
        onOpenPalette={() => setShowPalette(true)}
        onOpenActivity={() => setShowActivity(true)}
        onOpenJobs={() => setShowLogs(true)}
        onOpenSettings={openSettings}
        onProviderChange={(selected) => {
          setGenerationProvider(selected);
          refreshData();
        }}
        refreshTrigger={jobTick}
      />

      {/* Main Workspace Body */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left Navigation Rail */}
        <NavigationRail
          activeTab={activeTab}
          onSelect={(tab) => {
            // The section already open returns to its first page.
            if (tab === activeTab) {
              open(tab);
              setTakeFocusShotId(null);
              setCreateOpen(false);
            } else handleTabChange(tab);
          }}
        />

        {/* Middle Main Content Area */}
        <main className="flex-1 flex flex-col overflow-hidden bg-bg relative">
          <ProjectLoadCover state={loadState} error={loadError} onRetry={retry} />
          {project && (
            <div className={activeTab === "script" ? "flex flex-1 min-h-0" : "hidden"}>
              <ScriptView
                project={project}
                active={activeTab === "script"}
                onSaved={refreshData}
                shots={shots}
                onOpenShot={(id) => goTo({ kind: "shot", id })}
                shotHref={(id) => placeHref({ kind: "shot", id })}
              />
            </div>
          )}
          {activeTab === "script" ? null : activeTab === "audio" ? (
            <AudioView
              projectId={projectId}
              heading={sectionTabs}
              onRefresh={refreshData}
              refreshTrigger={jobTick}
              onReusePrompt={(opts) => {
                setGeneratorTrigger({ ...opts });
                setCreateOpen(true);
              }}
            />
          ) : activeTab === "images" ? (
            <ImagesView
              projectId={projectId}
              heading={sectionTabs}
              aspectRatio={project?.aspect_ratio || "16:9"}
              allAssets={assets}
              onRefresh={refreshData}
              refreshTrigger={jobTick}
              onTriggerGenerator={(opts) => {
                setGeneratorTrigger({ ...opts });
                setCreateOpen(true);
              }}
              onNavigateAssociated={navigateToAssociated}
            />
          ) : activeTab === "videos" ? (
            <VideosView
              projectId={projectId}
              heading={sectionTabs}
              onCreateAudio={(options) => {
                setGeneratorTrigger({
                  mode: "shot",
                  audioKind: options.kind,
                  targetShotId: options.shotId,
                  sourceTake: options.sourceTake,
                });
                setCreateOpen(true);
              }}
              aspectRatio={project?.aspect_ratio || "16:9"}
              onRefresh={refreshData}
              refreshTrigger={jobTick}
              onNavigateAssociated={navigateToAssociated}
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
              onCreateAudio={(options) => {
                setGeneratorTrigger({
                  mode: "shot",
                  audioKind: options.kind,
                  targetShotId: options.shotId ?? selectedShotFolder.id,
                  sourceTake: options.sourceTake,
                });
                setCreateOpen(true);
              }}
              aspectRatio={project?.aspect_ratio || "16:9"}
              onRefresh={refreshData}
              onFilterChange={setShotTab}
              refreshTrigger={jobTick}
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
              storyboardFolderId={storyboardFolderId}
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
              folderTitle={shotFolderTitle(scenes, selectedScene, selectedShotFolder, t)}
              contextBefore={contextClip(shotBefore, t)}
              contextAfter={contextClip(shotAfter, t)}
              onPrevShot={shotBefore ? () => openShot(shotBefore) : null}
              onNextShot={shotAfter ? () => openShot(shotAfter) : null}
              onClearFocusShot={() => {
                openShotFolder(null);
                setCreateOpen(false);
              }}
              onNavigateAssociated={navigateToAssociated}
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
                openShotFolder(id);
              }}
              onGenerateShot={(id) => {
                openShotFolder(id);
                setCreateOpen(true);
              }}
              onBack={() => {
                setSelectedSceneId(null);
                openShotFolder(null);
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
          ) : activeTab === "assembly" ? (
            <EditorView projectId={projectId} aspectRatio={project?.aspect_ratio || "16:9"} refreshTrigger={jobTick} />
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
              refreshTrigger={jobTick}
              onTriggerGenerator={(opts) => {
                setGeneratorTrigger({
                  ...opts,
                  mode:
                    ({ character: "face", location: "location", object: "object" } as Record<string, string>)[selectedAsset.kind] ??
                    opts.mode,
                  targetAssetId: selectedAsset.id,
                  locked: true,
                });
                setCreateOpen(true);
              }}
              onNavigateAssociated={navigateToAssociated}
            />
          ) : (
            <AssetsView
              projectId={projectId}
              heading={sectionTabs}
              assets={assets}
              kindFilter={activeTab === "characters" ? "character" : activeTab === "locations" ? "location" : "object"}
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
            onOpenSettingsConnections={() => openSettings(generationProvider?.provider)}
            generationProvider={generationProvider}
            providers={providers}
            projectAspectRatio={project?.aspect_ratio}
            projectVideoQuality={project?.video_quality}
            projectImageQuality={project?.image_quality}
            projectStylePreset={project?.style_preset}
            projectMusicEngine={project?.music_engine}
            projectImageEngine={project?.image_engine}
            projectVideoEngine={project?.video_engine}
            onProjectChange={refreshData}
            activeTab={activeTab}
            selectedShot={activeTab === "scenes" ? selectedShot : takeFocusShotId ? selectedShot : null}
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
              if (activeTab !== "images" && activeTab !== "videos" && !selectedShotFolder && !selectedAsset) {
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
        <LogsDrawer projectId={projectId} onClose={() => setShowLogs(false)} placeName={nameOf} placeThumb={thumbOf} onOpenPlace={goTo} />
      )}
      {showPalette && <CommandPalette places={places} onGo={goTo} onClose={() => setShowPalette(false)} />}
      {showActivity && (
        <ActivityPanel projectId={projectId} nameOf={nameOf} thumbOf={thumbOf} onGo={goTo} onClose={() => setShowActivity(false)} />
      )}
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

      <MissingModelsDialog onOpenModels={() => openSettings(generationProvider?.provider)} />

      {settings && (
        <SettingsDrawer
          projectId={projectId}
          onClose={() => setSettings(null)}
          onRefresh={refreshData}
          initialTab="providers"
          initialProvider={settings.provider}
        />
      )}
    </div>
  );
}
