/*
  A take or still and the versions made from it (face fix, upscale, edit, V2V)
  are one stack: the libraries show it as one card, so pages and counts are of
  stacks too. The grouping is `orderTakeChains`' own: a file belongs with its
  source when that source is in the same list.
*/

/** The rows of a list by stack, each stack where its first row stands and its rows in list order. */
export function groupStacks<T extends { id: string }>(rows: T[], parentOf: (row: T) => string | null | undefined): T[][] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const rootOf = (row: T): string => {
    const seen = new Set<string>([row.id]);
    let current = row;
    for (;;) {
      const parent = byId.get(parentOf(current) ?? "");
      if (!parent) return current.id;
      // A loop of sources has no root: every row in it is known by its smallest id.
      if (seen.has(parent.id)) {
        const loop = [parent.id];
        for (let step = byId.get(parentOf(parent)!)!; step.id !== parent.id; step = byId.get(parentOf(step)!)!) loop.push(step.id);
        return loop.sort()[0];
      }
      seen.add(parent.id);
      current = parent;
    }
  };
  const stacks = new Map<string, T[]>();
  for (const row of rows) {
    const root = rootOf(row);
    const stack = stacks.get(root);
    if (stack) stack.push(row);
    else stacks.set(root, [row]);
  }
  return [...stacks.values()];
}

/** One numbered page of stacks, whole: a search that finds one version brings the others with it. */
export function stackPage<T extends { id: string }>(
  rows: T[],
  parentOf: (row: T) => string | null | undefined,
  matches: (row: T) => boolean,
  limit: number,
  offset: number,
): { items: T[]; total: number } {
  const stacks = groupStacks(rows, parentOf).filter((stack) => stack.some(matches));
  return { items: stacks.slice(offset, offset + limit).flat(), total: stacks.length };
}
