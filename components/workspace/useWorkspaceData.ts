import { useCallback, useEffect, useRef, useState } from "react";
import type { AspectRatio, ImageQuality, VideoQuality } from "@/src/media/dims";
import type { ImageEngine, MusicEngine, VideoEngine } from "@/src/providers/fixtures";
import { subscribeQueueEvents } from "../ui/queue-state";
import type { ProviderEntry, ProviderKind } from "./create-bar/gating";
import { projectLoadState, type ProjectLoadState } from "./ProjectLoadCover";

export interface WorkspaceProject {
  id: string;
  name: string;
  aspect_ratio: AspectRatio;
  video_quality: VideoQuality;
  image_quality: ImageQuality;
  resolution: string;
  style_preset: string;
  /** The built-in models a render uses when it names none (valryn.json). */
  music_engine?: MusicEngine;
  image_engine?: ImageEngine;
  video_engine?: VideoEngine;
  script_text?: string | null;
}

/**
 * Everything the workspace shows of one project, read again whenever its
 * folder or its jobs change. `jobTick` moves with each such change, for the
 * views that load their own lists.
 */
export function useWorkspaceData(projectId: string) {
  const [project, setProject] = useState<WorkspaceProject | null>(null);
  const [loadState, setLoadState] = useState<ProjectLoadState>("loading");
  const [loadError, setLoadError] = useState("");
  const [shots, setShots] = useState<any[]>([]);
  const [scenes, setScenes] = useState<any[]>([]);
  const [assets, setAssets] = useState<any[]>([]);
  const [counts, setCounts] = useState({ images: 0, videos: 0, audio: 0 });
  const [generationProvider, setGenerationProvider] = useState<{ provider: ProviderKind; connection_id: string } | null>(null);
  const [providers, setProviders] = useState<ProviderEntry[]>([]);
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

      setCounts((known) => ({
        images: summaryData.images ?? known.images,
        videos: summaryData.videos ?? known.videos,
        audio: summaryData.audio ?? known.audio,
      }));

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

  const [jobTick, setJobTick] = useState(0);

  useEffect(() => {
    return subscribeQueueEvents((data) => {
      if (data.type === "provider-changed") {
        refreshData();
        setJobTick((tick) => tick + 1);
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
        setJobTick((tick) => tick + 1);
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
          setJobTick((tick) => tick + 1);
        }
      }
    });
  }, [refreshPendingCount, refreshData, projectId]);

  const retry = () => {
    setLoadState("loading");
    void refreshData();
  };

  return {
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
  };
}
