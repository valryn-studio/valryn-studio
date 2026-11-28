/**
 * Toggles or sets an item in the selection map.
 * In multi-select mode, items are toggled. In single-select mode, clicking an
 * already-selected item deselects it; clicking another item replaces the selection.
 */
export function togglePickerSelection<T extends { id: string }>(
  item: T,
  prevMap: Map<string, T>,
  multiSelect: boolean
): Map<string, T> {
  if (multiSelect) {
    const next = new Map(prevMap);
    if (next.has(item.id)) {
      next.delete(item.id);
    } else {
      next.set(item.id, item);
    }
    return next;
  } else {
    const next = new Map<string, T>();
    if (!prevMap.has(item.id)) {
      next.set(item.id, item);
    }
    return next;
  }
}

/**
 * Selects a newly uploaded item.
 * In single-select mode, replaces the previous selection with the uploaded item.
 * In multi-select mode, adds the uploaded item to existing selections.
 */
export function selectUploadedItem<T extends { id: string }>(
  uploadedItem: T,
  prevMap: Map<string, T>,
  multiSelect: boolean
): Map<string, T> {
  const next = multiSelect ? new Map(prevMap) : new Map<string, T>();
  next.set(uploadedItem.id, uploadedItem);
  return next;
}

export interface ReconcilePickerResult<T> {
  nextMap: Map<string, T>;
  remainingInitialIds: Set<string>;
}

/**
 * Reconciles incoming search/category results against persistent selections.
 * Retains all previously selected item records even if they do not appear in
 * the newly loaded page, while hydrating any unresolved initial selections.
 * Never restores an item that was deselected by the user.
 */
export function reconcilePickerItems<T extends { id: string }>(
  newItems: T[],
  pendingInitialIds: Set<string>,
  prevMap: Map<string, T>
): ReconcilePickerResult<T> {
  const nextMap = new Map(prevMap);
  const remainingInitialIds = new Set(pendingInitialIds);

  for (const item of newItems) {
    if (remainingInitialIds.has(item.id)) {
      // Hydrate previously unresolved initial selection
      nextMap.set(item.id, item);
      remainingInitialIds.delete(item.id);
    } else if (nextMap.has(item.id)) {
      // Refresh metadata for an already-selected item if it appears in new results
      nextMap.set(item.id, { ...nextMap.get(item.id)!, ...item });
    }
  }

  return { nextMap, remainingInitialIds };
}

/**
 * Resolves the items to submit on confirmation.
 * Returns only explicitly selected items; never substitutes an unselected preview.
 */
export function resolveConfirmedSelections<T>(
  selectedItemsMap: Map<string, T>
): T[] {
  return Array.from(selectedItemsMap.values());
}
