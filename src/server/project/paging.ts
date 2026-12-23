/** Where a media row sorts in a library: favorites first, then newest, then by id. */
export interface FavoriteMediaKey {
  favorite: 0 | 1;
  createdAt: string;
  id: string;
}

/** Favorites first, then newest, then id descending. */
export function compareFavoriteMedia(a: FavoriteMediaKey, b: FavoriteMediaKey): number {
  return (
    b.favorite - a.favorite ||
    (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0) ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/** Where a numbered page starts: a whole number of items from the top, never negative. */
export function boundedOffset(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

export function boundedPageSize(value: unknown, fallback = 60): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(100, Math.floor(parsed)));
}
