export type ProjectGroup<P> = { parent: string; label: string; projects: P[] };

/** A folder path's parent and that parent's own name, on either platform's separators. */
export function parentFolder(absolutePath: string | undefined): { parent: string; label: string } {
  const folder = (absolutePath ?? "").replace(/[\\/]+$/, "");
  const parent = folder.slice(0, Math.max(0, folder.search(/[\\/][^\\/]*$/))) || folder;
  return { parent, label: parent.slice(parent.search(/[^\\/]*$/)) || parent };
}

/**
 * Projects under their parent folders (productions, showcase…), so a folder
 * path is read once per group rather than on every project. A group comes
 * where its first project falls in the sorted list; by name, the groups are
 * in name order too. Folders holding one project each are gathered last into
 * one group with an empty parent, whose tiles name their own folder, so a
 * lone project does not take a row of its own.
 */
export function projectGroups<P extends { absolute_path?: string }>(projects: P[], byName: boolean): ProjectGroup<P>[] {
  const groups = new Map<string, ProjectGroup<P>>();
  for (const project of projects) {
    const { parent, label } = parentFolder(project.absolute_path);
    const group = groups.get(parent) ?? { parent, label, projects: [] };
    group.projects.push(project);
    groups.set(parent, group);
  }
  const ordered = [...groups.values()];
  if (byName) ordered.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true }));
  const lone = ordered.filter((group) => group.projects.length === 1);
  if (lone.length < 2) return ordered;
  return [...ordered.filter((group) => group.projects.length > 1), { parent: "", label: "", projects: lone.flatMap((group) => group.projects) }];
}
