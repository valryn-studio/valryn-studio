import type { SidecarFile } from "./format";

/**
 * Direct parent paths recorded in a media file's sidecar: its explicit `parent`,
 * every `references[].path`, and a `face_fix` take's `settings.source_image`.
 * Self-references are excluded.
 */
export function sidecarParentPaths(mediaPath: string, sidecar: SidecarFile | null | undefined): string[] {
  if (!sidecar) return [];
  const parents = new Set<string>();
  if (typeof sidecar.parent === "string" && sidecar.parent) parents.add(sidecar.parent);
  for (const ref of sidecar.references ?? []) {
    if (ref.path) parents.add(ref.path);
  }
  if (sidecar.prompt_mode === "face_fix" && typeof sidecar.settings?.source_image === "string" && sidecar.settings.source_image) {
    parents.add(sidecar.settings.source_image);
  }
  parents.delete(mediaPath);
  return [...parents];
}

/**
 * The sidecar fields that name another project file, put through `move` (a
 * path's new place, or the path itself): the ones `sidecarParentPaths` reads,
 * and a derived file's `settings.source`. Null when none of them moved.
 */
export function movedLineage(
  sidecar: SidecarFile | null | undefined,
  move: (relative: string) => string,
): Pick<SidecarFile, "parent" | "references" | "settings"> | null {
  if (!sidecar) return null;
  const fields: Pick<SidecarFile, "parent" | "references" | "settings"> = {};
  if (typeof sidecar.parent === "string" && move(sidecar.parent) !== sidecar.parent) fields.parent = move(sidecar.parent);
  if (sidecar.references?.some((ref) => move(ref.path) !== ref.path)) {
    fields.references = sidecar.references.map((ref) => ({ ...ref, path: move(ref.path) }));
  }
  const settings = sidecar.settings;
  for (const key of ["source", "source_image"]) {
    const value = settings?.[key];
    if (typeof value === "string" && move(value) !== value) fields.settings = { ...(fields.settings ?? settings), [key]: move(value) };
  }
  return Object.keys(fields).length ? fields : null;
}

/** Build a parent -> direct children adjacency map from project media entries. */
export function buildChildrenMap(entries: Iterable<{ path: string; sidecar: SidecarFile | null | undefined }>): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const entry of entries) {
    for (const parent of sidecarParentPaths(entry.path, entry.sidecar)) {
      let list = children.get(parent);
      if (!list) children.set(parent, (list = []));
      if (!list.includes(entry.path)) list.push(entry.path);
    }
  }
  return children;
}

/**
 * Every transitive downstream child of `targetPaths` (excluding `targetPaths`
 * themselves and anything in `excluded`), ordered leaf-first (5 -> 4 -> 3 -> 2)
 * so deleting in that order clears the chain without leaving orphans.
 */
export function downstreamFromChildren(
  children: Map<string, string[]>,
  targetPaths: Iterable<string>,
  excluded: Set<string> = new Set(),
): string[] {
  const targets = new Set(targetPaths);
  const visited = new Set<string>();
  const post: string[] = [];
  const visit = (node: string) => {
    for (const child of children.get(node) ?? []) {
      if (visited.has(child) || targets.has(child) || excluded.has(child)) continue;
      visited.add(child);
      visit(child);
      post.push(child);
    }
  };
  for (const target of targets) visit(target);
  return post;
}
