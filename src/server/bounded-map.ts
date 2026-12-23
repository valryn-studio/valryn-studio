/**
 * Keep an in-memory cache from growing for as long as the app runs: set the
 * entry, then drop the oldest ones past `max`. A dropped entry is only read or
 * computed again.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}
