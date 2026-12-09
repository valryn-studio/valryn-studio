"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Dialog } from '@/components/ui/Dialog';
import { Icon, ICON_STROKE } from "@/components/ui/icons";
import { mediaRequestUrl, mediaThumbRequestUrl } from "@/src/media/media-url";
import { parentFolder, projectGroups } from "@/components/projects/groups";
import { callOp, callStudioOp } from "@/components/ui/ops";
import { subscribeQueueEvents } from "@/components/ui/queue-state";
import { useProjectVoices, voiceKey, VoiceListenButton, VoicePicker, type VoiceRef } from "@/components/ui/VoicePicker";
import { StudioControls } from "@/components/ui/StudioControls";
import { SearchField, matchesQuery, NoSearchResults } from "@/components/ui/SearchField";
import { Chips } from "@/components/ui/Chips";
import { Wordmark } from "@/components/ui/Wordmark";
import { SettingsDrawer } from "@/components/settings/SettingsDrawer";
import type { ProviderKind } from "@/components/settings/providers/ProviderDetail";
import { LogsDrawer } from "@/components/logs/LogsDrawer";
import { useT, useTx, uiLocale } from "@/src/i18n";
import { stylePresetKey } from "@/src/i18n/style-presets";
import { VIDEO_QUALITIES } from "@/src/server/comfy/dims";


interface ProjectSummary {
  id: string;
  name: string;
  aspect_ratio: string;
  video_quality?: string;
  image_quality?: string;
  resolution: string;
  style_preset: string;
  audio_dialogue: "native" | "post";
  audio_music: "native" | "post";
  audio_sfx: "native" | "post";
  created_at: string;
  updated_at: string;
  /** When the workspace last opened it (mark_project_opened). */
  last_opened_at: string;
  /** Where the project folder is on disk; shown, never edited here (moving it is rename_project's job). */
  absolute_path?: string;
  unavailable?: boolean;
  /** list_projects' glance, from folder listings alone: the newest film's poster or a character still, and counts. */
  cover?: string | null;
  scene_count?: number;
  character_count?: number;
  last_export_at?: string | null;
}

type ProjectSort = 'recent' | 'name' | 'created';

/** How many recently opened projects show as cards above the list. */
const RECENT_COUNT = 6;

export default function ProjectsPage() {
  const t = useT();
  const tx = useTx();
  const [showSettings, setShowSettings] = useState(false);
  const [settingsProvider, setSettingsProvider] = useState<ProviderKind | undefined>(undefined);
  const [showJobs, setShowJobs] = useState(false);
  const [pendingJobs, setPendingJobs] = useState(0);
  const [folderProjects, setFolderProjects] = useState<ProjectSummary[]>([]);
  const [folderParent, setFolderParent] = useState('');
  const [folderName, setFolderName] = useState('');
  const [folderError, setFolderError] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderDialog, setFolderDialog] = useState<'new' | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ProjectSort>('recent');

  const [aspectRatio, setAspectRatio] = useState("16:9");
  const [videoQuality, setVideoQuality] = useState("768p");
  const [imageQuality, setImageQuality] = useState("1080p");
  const [stylePreset, setStylePreset] = useState("cinematic");

  // Edit Project Modal State
  const [editProject, setEditProject] = useState<ProjectSummary | null>(null);
  const [editName, setEditName] = useState("");
  const [editAspectRatio, setEditAspectRatio] = useState("16:9");
  const [editVideoQuality, setEditVideoQuality] = useState("768p");
  const [editImageQuality, setEditImageQuality] = useState("1080p");
  const [editStylePreset, setEditStylePreset] = useState("cinematic");
  const editVoices = useProjectVoices(editProject?.id);
  const [editNarrator, setEditNarrator] = useState<VoiceRef | null | undefined>(undefined);
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete Project Modal State
  const [deleteTarget, setDeleteTarget] = useState<ProjectSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const chooseFolder = async (): Promise<string | null> => {
    setFolderError(null);
    setFolderBusy(true);
    try {
      const response = await fetch('/api/folder-picker', { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t('home.chooseFolderFailed'));
      return data.path || null;
    } catch (error) { setFolderError((error as Error).message); return null; }
    finally { setFolderBusy(false); }
  };

  useEffect(() => {
    void loadFolderProjects();
    setFolderParent(window.localStorage.getItem('valryn-folder-parent') ?? '');
  }, []);

  const loadFolderProjects = async () => {
    try {
      const data = await callStudioOp<{ projects: ProjectSummary[] }>('list_projects');
      setFolderProjects(data.projects ?? []);
      setListError(null);
    } catch (error) {
      console.error('Failed to list project folders:', error);
      setListError(error instanceof Error ? error.message : String(error));
    }
    finally { setLoading(false); }
  };

  const submitFolder = async (body: Record<string, string>) => {
    setFolderBusy(true);
    setFolderError(null);
    try {
      // create_project with a parent and name, else open_project, which refuses a folder that does not validate.
      const data = body.parent
        ? await callStudioOp<{ project_id: string }>('create_project', body)
        : await callStudioOp<{ opened: boolean; project_id?: string; issues: Array<{ path: string; pointer: string; message: string }> }>('open_project', { path: body.path });
      if ('opened' in data && !data.opened) {
        const first = data.issues[0];
        throw new Error(first
          ? t('home.cannotOpen', { detail: `${first.path}${first.pointer}: ${first.message}` })
          : t('home.cannotOpenInvalid'));
      }
      await loadFolderProjects();
      window.location.href = `/workspace/${data.project_id}`;
    } catch (error) { setFolderError((error as Error).message); }
    finally { setFolderBusy(false); }
  };

  const openProject = async () => {
    const selected = await chooseFolder();
    if (selected) await submitFolder({ path: selected });
  };

  const openEditModal = (p: ProjectSummary, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setEditProject(p);
    setEditError(null);
    setEditName(p.name);
    setEditAspectRatio(p.aspect_ratio || "16:9");
    setEditVideoQuality(p.video_quality || "768p");
    setEditImageQuality(p.image_quality || "1080p");
    setEditStylePreset(p.style_preset || "cinematic");
    setEditNarrator(undefined);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editProject || !editName.trim() || savingEdit) return;

    setSavingEdit(true);
    try {
      const res = await fetch(`/api/projects/${editProject.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editName.trim(),
          aspect_ratio: editAspectRatio,
          video_quality: editVideoQuality,
          image_quality: editImageQuality,
          style_preset: editStylePreset,
          // Sent only when changed here, so an edit made elsewhere is never overwritten.
          ...(editNarrator !== undefined ? { narrator: editNarrator } : {}),
        }),
      });

      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || t("home.editFailed"));
      setEditProject(null);
      await loadFolderProjects();
    } catch (err: any) {
      setEditError(err?.message || t("home.editFailed"));
    } finally {
      setSavingEdit(false);
    }
  };

  const openDeleteModal = (p: ProjectSummary, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDeleteError(null);
    setDeleteTarget(p);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;

    setDeleting(true);
    setDeleteError(null);
    try {
      // unregister_project: refused while the project has queued or running jobs; the folder stays.
      await callOp(deleteTarget.id, "unregister_project");
      setDeleteTarget(null);
      await loadFolderProjects();
    } catch (err: any) {
      console.error("Failed to remove project:", err);
      setDeleteError(err?.message || t("home.removeFailed"));
    } finally {
      setDeleting(false);
    }
  };

  // Every project's queued and running jobs, kept current by the queue's event stream.
  useEffect(() => {
    const refreshPending = () => fetch("/api/queue").then((res) => res.ok ? res.json() : null)
      .then((data) => { if (typeof data?.pending === "number") setPendingJobs(data.pending); })
      .catch(() => {});
    void refreshPending();
    return subscribeQueueEvents((data) => {
      if (data.jobId && data.status !== "running") void refreshPending();
    });
  }, []);

  // Past the recent cards, every project is a tile under its parent folder: searchable, sortable, and never read deeper than list_projects' glance.
  const hasAllList = folderProjects.length > RECENT_COUNT;
  const listedGroups = useMemo(() => {
    const matching = folderProjects.filter((p) => matchesQuery(query, p.name, p.absolute_path));
    const sorted = sort === 'name' ? [...matching].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
      : sort === 'created' ? [...matching].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
      : matching;
    return projectGroups(sorted, sort === 'name');
  }, [folderProjects, query, sort]);

  return (
    <div className="h-screen overflow-y-auto bg-bg text-ink flex flex-col selection:bg-ink selection:text-bg">
      {/* Top Header */}
      <header className="flex items-center gap-3 px-10 pt-8 pb-4 border-b border-hairline">
        <Wordmark className="h-5 w-auto flex-none" />

        <div className="flex-1" />
        <div className="flex items-center gap-2 flex-none">
          <button
            type="button"
            onClick={() => setShowJobs(true)}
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
          <StudioControls onOpenSettings={(provider) => { setSettingsProvider(provider); setShowSettings(true); }} />
        </div>
      </header>
      {showSettings && <SettingsDrawer onClose={() => setShowSettings(false)} onRefresh={() => {}} initialProvider={settingsProvider} />}
      {showJobs && <LogsDrawer
        projectNames={Object.fromEntries(folderProjects.map((p) => [p.id, p.name]))}
        onClose={() => setShowJobs(false)}
      />}

      {/* Main Content */}
      <main className="flex-1 px-10 py-12 max-w-7xl w-full mx-auto">
        <div className="flex items-center justify-between gap-4 mb-8">
          <h1 className="text-2xl font-extralight tracking-tight text-ink">{t('home.title')}</h1>
          <div className="flex gap-2">
            <button type="button" onClick={() => setFolderDialog('new')} className="whitespace-nowrap rounded-full bg-accent px-3.5 py-1.5 text-xs font-medium text-bg hover:bg-accent/90">{t('home.newProject')}</button>
            <button type="button" onClick={() => void openProject()} disabled={folderBusy} className="whitespace-nowrap rounded-full border border-hairline bg-surface-2 px-3.5 py-1.5 text-xs font-medium text-ink-dim hover:text-ink hover:bg-surface-2/70 disabled:opacity-50">{t('home.openProject')}</button>
          </div>
        </div>
        {folderError && !folderDialog && <p role="alert" className="mb-4 text-xs text-fail">{folderError}</p>}
        {loading ? (
          <div className="text-ink-faint text-sm py-20 text-center">{t('home.loading')}</div>
        ) : folderProjects.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-24 rounded-block border border-hairline bg-surface-1">
            {listError ? (
              <>
                <p role="alert" className="text-sm text-fail">{t('home.loadFailed', { detail: listError })}</p>
                <button type="button" onClick={() => { setLoading(true); void loadFolderProjects(); }}
                  className="rounded-full border border-hairline bg-surface-2 px-3.5 py-1.5 text-xs font-medium text-ink-dim hover:text-ink hover:border-ink-faint">{t('home.retry')}</button>
              </>
            ) : <p className="text-sm text-ink-dim">{t('home.empty')}</p>}
          </div>
        ) : (
          <>
            {/* The most recently opened projects as cards; list_projects already orders them. */}
            {!query.trim() && (
              <section className={hasAllList ? "mb-12" : ""}>
                {hasAllList && <h2 className="mb-4 text-2xs font-medium uppercase tracking-[0.18em] text-ink-faint">{t('home.recent')}</h2>}
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 items-start">
                  {folderProjects.slice(0, RECENT_COUNT).map((p) => (
                    <ProjectCard key={p.id} project={p} onEdit={openEditModal} onRemove={openDeleteModal} />
                  ))}
                </div>
              </section>
            )}
            {hasAllList && (
              <section>
                <div className="mb-4 flex flex-wrap items-center gap-3">
                  <h2 className="text-2xs font-medium uppercase tracking-[0.18em] text-ink-faint whitespace-nowrap">{t('home.allProjects', { count: folderProjects.length })}</h2>
                  <SearchField value={query} onChange={setQuery} placeholder={t('home.searchPlaceholder')} />
                  <div className="flex-1" />
                  <Chips label={t('home.sortBy')} value={sort} onChange={setSort} options={[
                    { value: 'recent', label: t('home.sortRecent') },
                    { value: 'name', label: t('home.sortName') },
                    { value: 'created', label: t('home.sortCreated') },
                  ]} />
                </div>
                {listedGroups.length === 0 ? (
                  <NoSearchResults query={query.trim()} noun={t('home.projectsNoun')} />
                ) : (
                  <div className="space-y-8">
                    {listedGroups.map((group) => (
                      <section key={group.parent} aria-label={group.label || t('home.otherFolders')}>
                        <h3 className="mb-3 flex items-baseline gap-2 border-b border-hairline pb-2">
                          <span className="text-sm text-ink">{group.label || t('home.otherFolders')}</span>
                          <span className="font-mono text-2xs tabular-nums text-ink-faint">{group.projects.length}</span>
                          <span className="min-w-0 truncate font-mono text-2xs text-ink-faint" title={group.parent}>{group.parent}</span>
                        </h3>
                        <ul className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-x-4 gap-y-5">
                          {group.projects.map((p) => (
                            <ProjectTile key={p.id} project={p} sort={sort} showFolder={!group.parent} onEdit={openEditModal} onRemove={openDeleteModal} />
                          ))}
                        </ul>
                      </section>
                    ))}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </main>

      {folderDialog && <Dialog label={t('newProject.title')} onClose={() => { setFolderDialog(null); setFolderError(null); }}
        overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4" className="w-full max-w-md">
        <form className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-block border border-hairline bg-surface-1 p-6 space-y-4" onSubmit={(event) => {
          event.preventDefault();
          window.localStorage.setItem('valryn-folder-parent', folderParent);
          void submitFolder({ parent: folderParent, name: folderName, aspect_ratio: aspectRatio,
            video_quality: videoQuality, image_quality: imageQuality, style_preset: stylePreset });
        }}>
          <div className="flex justify-between items-center"><h2 className="text-base font-light">{t('newProject.title')}</h2>
            <button type="button" aria-label={t('common.close')} onClick={() => { setFolderDialog(null); setFolderError(null); }}><Icon.close size={16} /></button></div>
          <div className="flex gap-2">
            <input required aria-label={t('newProject.parentFolder')} placeholder={t('newProject.parentPlaceholder')}
              value={folderParent} onChange={(event) => setFolderParent(event.target.value)}
              className="min-w-0 flex-1 rounded-block border border-hairline bg-bg px-3 py-2 text-xs font-mono" />
            <button type="button" disabled={folderBusy} onClick={() => { void chooseFolder().then((selected) => { if (selected) setFolderParent(selected); }); }}
              className="rounded-full border border-hairline bg-surface-2 px-3.5 text-xs font-medium text-ink-dim hover:text-ink">{t('newProject.browse')}</button>
          </div>
          <input required aria-label={t('newProject.name')} placeholder={t('newProject.name')} value={folderName}
            onChange={(event) => setFolderName(event.target.value)} className="w-full rounded-block border border-hairline bg-bg px-3 py-2 text-xs font-normal" />
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-ink-dim">{t('common.aspectRatio')}
              <select aria-label={t('common.aspectRatio')} value={aspectRatio} onChange={(event) => setAspectRatio(event.target.value)} className="mt-1 w-full rounded-block bg-surface-2 px-3 py-2 text-ink"><option value="16:9">{t('newProject.landscape')}</option><option value="9:16">{t('newProject.portrait')}</option></select>
            </label>
            <label className="text-xs text-ink-dim">{t('common.videoQuality')}
              <select aria-label={t('common.videoQuality')} value={videoQuality} onChange={(event) => setVideoQuality(event.target.value)} className="mt-1 w-full rounded-block bg-surface-2 px-3 py-2 text-ink">{VIDEO_QUALITIES.map((tier) => <option key={tier} value={tier}>{tier}</option>)}</select>
            </label>
            <label className="text-xs text-ink-dim">{t('common.imageQuality')}
              <select aria-label={t('common.imageQuality')} value={imageQuality} onChange={(event) => setImageQuality(event.target.value)} className="mt-1 w-full rounded-block bg-surface-2 px-3 py-2 text-ink"><option value="1080p">1080p</option><option value="2K">2K</option></select>
            </label>
            <label className="text-xs text-ink-dim">{t('common.stylePreset')}
              <select aria-label={t('common.stylePreset')} value={stylePreset} onChange={(event) => setStylePreset(event.target.value)} className="mt-1 w-full rounded-block bg-surface-2 px-3 py-2 text-ink"><option value="cinematic">{t('style.cinematic')}</option><option value="3d-animation">{t('style.3dAnimation')}</option><option value="corporate">{t('style.corporate')}</option><option value="documentary">{t('style.documentary')}</option><option value="anime">{t('style.anime')}</option><option value="social-media">{t('style.socialMedia')}</option></select>
            </label>
          </div>
          {folderError && <p role="alert" className="text-xs text-fail">{folderError}</p>}
          <button disabled={folderBusy} className="rounded-full bg-accent px-4 py-2 text-xs font-medium text-bg hover:bg-accent/90 disabled:opacity-50">
            {folderBusy ? t('newProject.creating') : t('newProject.create')}
          </button>
        </form>
      </Dialog>}
      {/* Edit Project Modal */}
      {editProject && (
        <Dialog
          label={t('editProject.title')}
          onClose={() => setEditProject(null)}
          overlayClassName="fixed inset-0 bg-scrim backdrop-blur-sm z-50 flex items-center justify-center p-4"
          className="w-full max-w-md bg-surface-1 border border-hairline rounded-block p-6 shadow-2xl space-y-5"
        >
            <h3 className="text-base font-light text-ink">{t('editProject.title')}</h3>

            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div>
                <label htmlFor="edit-project-name" className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">
                  {t('common.name')}
                </label>
                <input
                  id="edit-project-name"
                  type="text"
                  required
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-block bg-surface-2 border border-hairline text-sm text-ink focus:outline-none focus:border-ink-faint"
                  autoFocus
                />
              </div>

              {editProject.absolute_path && (
                <div>
                  <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">{t('common.folder')}</label>
                  <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 px-3.5 py-2 rounded-block bg-surface-2 border border-hairline text-xs font-mono text-ink-dim break-all select-text">
                      {editProject.absolute_path}
                    </p>
                    <button type="button" onClick={() => void navigator.clipboard.writeText(editProject.absolute_path!).catch(() => {})}
                      className="px-3 py-2 rounded-full bg-surface-2 border border-hairline hover:border-ink-faint text-xs text-ink-dim hover:text-ink">
                      {t('common.copy')}
                    </button>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">
                  {t('common.aspectRatio')}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {["16:9", "9:16"].map((ratio) => (
                    <button
                      type="button"
                      key={ratio}
                      aria-pressed={editAspectRatio === ratio}
                      onClick={() => setEditAspectRatio(ratio)}
                      className={`py-2 rounded-block text-xs font-mono border transition-all ${
                        editAspectRatio === ratio
                          ? "bg-accent text-bg border-accent font-medium shadow-sm"
                          : "bg-surface-2 text-ink-dim border-hairline hover:border-ink-faint"
                      }`}
                    >
                      {ratio}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">
                  {t('common.videoQuality')}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {VIDEO_QUALITIES.map((tier) => (
                    <button
                      type="button"
                      key={tier}
                      aria-pressed={editVideoQuality === tier}
                      onClick={() => setEditVideoQuality(tier)}
                      className={`py-2 rounded-block text-xs font-mono border transition-all ${
                        editVideoQuality === tier
                          ? "bg-accent text-bg border-accent font-medium shadow-sm"
                          : "bg-surface-2 text-ink-dim border-hairline hover:border-ink-faint"
                      }`}
                    >
                      {tier}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">
                  {t('common.imageQuality')}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {["1080p", "2K"].map((tier) => (
                    <button
                      type="button"
                      key={tier}
                      aria-pressed={editImageQuality === tier}
                      onClick={() => setEditImageQuality(tier)}
                      className={`py-2 rounded-block text-xs font-mono border transition-all ${
                        editImageQuality === tier
                          ? "bg-accent text-bg border-accent font-medium shadow-sm"
                          : "bg-surface-2 text-ink-dim border-hairline hover:border-ink-faint"
                      }`}
                    >
                      {tier}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label htmlFor="edit-project-style" className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">
                  {t('common.stylePreset')}
                </label>
                <select
                  id="edit-project-style"
                  value={editStylePreset}
                  onChange={(e) => setEditStylePreset(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-block bg-surface-2 border border-hairline text-xs text-ink focus:outline-none focus:border-ink-faint"
                >
                  <option value="cinematic">{t('style.cinematic')}</option>
                  <option value="3d-animation">{t('style.3dAnimation')}</option>
                  <option value="corporate">{t('style.corporate')}</option>
                  <option value="documentary">{t('style.documentary')}</option>
                  <option value="anime">{t('style.anime')}</option>
                  <option value="social-media">{t('style.socialMedia')}</option>
                </select>
              </div>

              <div className="text-xs text-ink-dim flex items-center gap-3">
                <span className="shrink-0">{t('editProject.narrator')}</span>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <VoicePicker
                    voices={editVoices.voices}
                    value={editNarrator === undefined ? editVoices.narratorVoice : editNarrator}
                    emptyLabel={t('common.none')}
                    onChange={setEditNarrator}
                  />
                  {(() => {
                    const current = editNarrator === undefined ? editVoices.narratorVoice : editNarrator;
                    return current ? <VoiceListenButton key={voiceKey(current)} voice={current} voices={editVoices.voices} /> : null;
                  })()}
                </div>
              </div>
              {editError && (
                <p role="alert" className="text-2xs text-fail bg-fail/10 border border-fail/20 rounded-block px-3 py-2">
                  {editError}
                </p>
              )}
              <div className="flex items-center gap-2 pt-2">
                <button
                  type="submit"
                  disabled={savingEdit || !editName.trim()}
                  className="flex-1 py-2.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 transition-all disabled:opacity-40 shadow"
                >
                  {savingEdit ? t('common.saving') : t('common.saveChanges')}
                </button>
                <button
                  type="button"
                  onClick={() => setEditProject(null)}
                  className="px-5 py-2.5 rounded-full bg-surface-2 text-ink-dim hover:text-ink text-xs transition-colors"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </form>
        </Dialog>
      )}

      {/* Delete Project Confirmation Modal */}
      {deleteTarget && (
        <Dialog
          label={t('removeProject.title')}
          onClose={() => { setDeleteTarget(null); setDeleteError(null); }}
          overlayClassName="fixed inset-0 bg-scrim backdrop-blur-sm z-50 flex items-center justify-center p-4"
          className="w-full max-w-sm bg-surface-1 border border-hairline rounded-block p-6 shadow-2xl space-y-4"
        >
            <h3 className="text-base font-light text-ink">{t('removeProject.title')}</h3>
            <p className="text-xs text-ink font-light">
              {tx('removeProject.confirm', {
                name: <strong>&ldquo;{deleteTarget.name}&rdquo;</strong>,
              })}
            </p>
            <p className="text-xs text-ink-dim leading-relaxed">
              {t('removeProject.explain')}
            </p>

            {deleteError && (
              <p className="text-2xs text-fail bg-fail/10 border border-fail/20 rounded-block px-3 py-2">
                {deleteError}
              </p>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button
                onClick={handleConfirmDelete}
                disabled={deleting}
                className={`flex-1 py-2.5 rounded-full text-bg text-xs font-medium transition-all shadow disabled:opacity-50 bg-accent hover:bg-accent/90`}
              >
                {deleting ? t('removeProject.removing') : t('home.removeProject')}
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError(null);
                }}
                className="px-5 py-2.5 rounded-full bg-surface-2 text-ink-dim hover:text-ink text-xs transition-colors"
              >
                {t('common.cancel')}
              </button>
            </div>
        </Dialog>
      )}
    </div>
  );
}

type ProjectAction = (p: ProjectSummary, e: React.MouseEvent) => void;

function ProjectActions({ project, onEdit, onRemove, className }: { project: ProjectSummary; onEdit: ProjectAction; onRemove: ProjectAction; className: string }) {
  const t = useT();
  return (
    <div className={`flex items-center gap-1 ${className}`}>
      <button
        type="button"
        onClick={(e) => onEdit(project, e)}
        className="p-1.5 rounded-full bg-surface-2 text-ink-dim hover:text-ink border border-hairline hover:border-ink-faint transition-colors shadow-sm"
        title={t('home.editSettings')}
        aria-label={t('home.editSettings')}
      >
        <Icon.settings size={13} strokeWidth={ICON_STROKE} />
      </button>
      <button
        type="button"
        onClick={(e) => onRemove(project, e)}
        className="p-1.5 rounded-full bg-surface-2 hover:bg-fail/20 text-ink-dim hover:text-fail border border-hairline hover:border-fail/30 transition-colors shadow-sm"
        title={t('home.removeProject')}
        aria-label={t('home.removeProject')}
      >
        <Icon.delete size={13} strokeWidth={ICON_STROKE} />
      </button>
    </div>
  );
}

/** A project's cover: a small cached poster or still, loaded as it nears the screen, in the project's own frame. */
function ProjectCover({ project: p, className }: { project: ProjectSummary; className: string }) {
  const t = useT();
  return (
    <div className={`w-full aspect-video rounded-block bg-surface-2 flex items-center justify-center relative overflow-hidden border border-hairline ${className}`}>
      {/*
        Every cover is the same widescreen stage, so a row of projects lines
        up. A 9:16 project sits inside it as a full-height portrait frame.
      */}
      <div className={`relative overflow-hidden flex items-center justify-center ${p.aspect_ratio === "9:16" ? "h-full aspect-[9/16] border-x border-hairline bg-surface-1" : "w-full h-full"}`}>
        {p.cover ? (
          <img src={/\.(mp4|mov|webm)$/i.test(p.cover) ? `${mediaRequestUrl(p.cover)}?cover=1` : mediaThumbRequestUrl(p.cover)} alt="" loading="lazy" decoding="async"
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
        ) : (
          <Icon.video size={24} strokeWidth={ICON_STROKE} className="text-ink-faint/40" />
        )}
      </div>
      <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-full bg-scrim/80 backdrop-blur text-2xs text-ink-dim border border-hairline">
        {p.aspect_ratio} {t(stylePresetKey(p.style_preset) ?? "style.cinematic")}
      </span>
    </div>
  );
}

/** Scenes and characters, from list_projects' glance. */
function projectCounts(p: ProjectSummary, t: ReturnType<typeof useT>): string {
  return [
    t(p.scene_count === 1 ? "home.sceneCount_one" : "home.sceneCount_other", { count: p.scene_count ?? 0 }),
    t(p.character_count === 1 ? "home.characterCount_one" : "home.characterCount_other", { count: p.character_count ?? 0 }),
  ].join(" · ");
}

function ProjectCard({ project: p, onEdit, onRemove }: { project: ProjectSummary; onEdit: ProjectAction; onRemove: ProjectAction }) {
  const t = useT();
  return (
    <div className="group relative p-5 rounded-block bg-surface-1 border border-hairline hover:border-ink-faint transition-all flex flex-col justify-between shadow-sm">
      <div>
        <a href={`/workspace/${p.id}`} className="block">
          <ProjectCover project={p} className="mb-4 group-hover:opacity-95 transition-opacity" />
          <div className="flex items-baseline justify-between pr-16">
            <h2 className="text-lg font-light group-hover:text-ink transition-colors truncate">
              {p.name}
            </h2>
          </div>
          {p.unavailable && <p className="text-xs text-warn mt-2">{t('home.folderUnavailable')}</p>}
        </a>

        {/* Actions Bar (Top Right) */}
        <ProjectActions project={p} onEdit={onEdit} onRemove={onRemove}
          className="absolute top-7 right-7 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity z-10" />
      </div>

      <a href={`/workspace/${p.id}`} className="block">
        <div className="mt-6 pt-3 border-t border-hairline flex items-center justify-between gap-3 text-xs text-ink-faint">
          <span className="min-w-0 truncate">{!p.unavailable && projectCounts(p, t)}</span>
          <span>{p.last_opened_at ? t('home.openedOn', { date: new Date(p.last_opened_at).toLocaleDateString(uiLocale()) }) : ''}</span>
        </div>
      </a>
    </div>
  );
}

function ProjectTile({ project: p, sort, showFolder, onEdit, onRemove }: { project: ProjectSummary; sort: ProjectSort; showFolder: boolean; onEdit: ProjectAction; onRemove: ProjectAction }) {
  const t = useT();
  // The date under each tile is the one the list is sorted by; by name, when it was last opened.
  const date = sort === 'created' ? p.created_at : p.last_opened_at;
  return (
    <li className="group relative min-w-0">
      <a href={`/workspace/${p.id}`} className="block" title={p.absolute_path}>
        <ProjectCover project={p} className="group-hover:border-ink-faint transition-colors" />
        <p className="mt-2 truncate text-sm text-ink">{p.name}</p>
        {/* In the group of lone folders, each tile names its own. */}
        {showFolder && <p className="truncate font-mono text-2xs text-ink-faint">{parentFolder(p.absolute_path).label}</p>}
        {p.unavailable
          ? <p className="text-2xs text-warn">{t('home.folderUnavailable')}</p>
          : <p className="truncate text-2xs text-ink-faint">{projectCounts(p, t)}</p>}
        <p className="text-2xs text-ink-faint">{date ? t(sort === 'created' ? 'home.createdOn' : 'home.openedOn', { date: new Date(date).toLocaleDateString(uiLocale()) }) : ''}</p>
      </a>
      <ProjectActions project={p} onEdit={onEdit} onRemove={onRemove}
        className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity z-10" />
    </li>
  );
}
