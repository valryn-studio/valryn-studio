import { watch, type FSWatcher } from "node:fs";

export interface ProjectChange {
  type: "project-changed";
  project_id: string;
  paths: string[];
  time: number;
}

interface WatchRecord {
  root: string;
  watcher: FSWatcher;
  listeners: Set<(event: ProjectChange) => void>;
  pending: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  /** Raised on every raw change, before the debounce: a cached folder model older than this is stale. */
  version: number;
  /** Listeners registered once per watcher by name, so a restarted watcher gets them again. */
  named: Set<string>;
}

declare global {
  // eslint-disable-next-line no-var
  var __valrynProjectWatchers: Map<string, WatchRecord> | undefined;
}

/** Valryn's own working folder in a project; nothing in it is project content. */
const WORK_DIR = ".valryn";

function records(): Map<string, WatchRecord> {
  return (globalThis.__valrynProjectWatchers ??= new Map());
}

/** One native recursive watcher per open project, retained across Turbopack reloads. */
export function watchProject(projectId: string, root: string): void {
  const active = records().get(projectId);
  if (active?.root === root) return;
  if (active) closeProjectWatcher(projectId);
  const record: WatchRecord = {
    root,
    watcher: null as unknown as FSWatcher,
    listeners: new Set(),
    pending: new Set(),
    timer: null,
    version: 0,
    named: new Set(),
  };
  record.watcher = watch(root, { recursive: true }, (_kind, filename) => {
    const changed = filename?.toString().replaceAll("\\", "/") ?? "";
    /*
      Valryn's own working files (.valryn/: upscale segments, QA bundles,
      previews, undo history) are no part of what a scan reads. Counting them
      made every open workspace read the whole project again, several times a
      second, while an upscale or a QA bundle wrote them.
    */
    if (changed === WORK_DIR || changed.startsWith(`${WORK_DIR}/`)) return;
    record.version++;
    if (changed) record.pending.add(changed);
    if (record.timer) clearTimeout(record.timer);
    // A burst of changes is announced once; readers rebuild from the folder.
    record.timer = setTimeout(() => {
      record.timer = null;
      const paths = [...record.pending];
      record.pending.clear();
      const event: ProjectChange = { type: "project-changed", project_id: projectId, paths, time: Date.now() };
      for (const listener of record.listeners) listener(event);
    }, 200);
  });
  // A watcher that fails can no longer vouch for a cached model.
  record.watcher.on("error", () => {
    if (records().get(projectId) === record) closeProjectWatcher(projectId);
  });
  records().set(projectId, record);
}

/**
 * How many changes the watcher has seen in this folder, or null when nothing
 * watches it (then nothing read from it may be cached).
 */
export function projectChangeVersion(projectId: string, root: string): number | null {
  const record = records().get(projectId);
  return record && record.root === root ? record.version : null;
}

/** Count a change Valryn made itself, so it never waits on the watcher to be seen. */
export function noteProjectChange(projectId: string): void {
  const record = records().get(projectId);
  if (record) record.version++;
}

export function subscribeProjectChanges(projectId: string, listener: (event: ProjectChange) => void): () => void {
  const record = records().get(projectId);
  if (!record) throw new Error("Project watcher is not open.");
  record.listeners.add(listener);
  return () => record.listeners.delete(listener);
}

/** `subscribeProjectChanges`, once per watcher for this name. */
export function subscribeProjectChangesOnce(projectId: string, name: string, listener: (event: ProjectChange) => void): void {
  const record = records().get(projectId);
  if (!record || record.named.has(name)) return;
  record.named.add(name);
  record.listeners.add(listener);
}

export function closeProjectWatcher(projectId: string): void {
  const record = records().get(projectId);
  if (!record) return;
  if (record.timer) clearTimeout(record.timer);
  record.watcher.close();
  record.listeners.clear();
  records().delete(projectId);
}
