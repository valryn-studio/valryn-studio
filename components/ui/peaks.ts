/*
  Drawings made on the server and kept for the most recent CACHE_SIZE. A failed
  fetch is forgotten, so one still being made is asked for again the next time
  it is drawn.
*/
const CACHE_SIZE = 300;
export function remember<T>(cache: Map<string, Promise<T | null>>, url: string, load: () => Promise<T | null>): Promise<T | null> {
  const known = cache.get(url);
  if (known) {
    cache.delete(url);
    cache.set(url, known);
    return known;
  }
  const made = load();
  cache.set(url, made);
  void made.then((value) => {
    if (value === null && cache.get(url) === made) cache.delete(url);
  });
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return made;
}

/** A sound's measured peaks, `rate` of them a second. */
export interface Peaks {
  rate: number;
  peaks: number[];
}
export const peaksCache = new Map<string, Promise<Peaks | null>>();
export function peaksOf(url: string) {
  return remember(peaksCache, url, () =>
    fetch(url)
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null),
  );
}

/** The whole sound as `count` bars from 0 to 1, its loudest at 1; silence stays flat. */
export function waveBars(peaks: number[], count: number): number[] {
  const loudest = peaks.reduce((max, peak) => Math.max(max, peak), 0);
  return Array.from({ length: count }, (_, index) => {
    const from = Math.floor((index * peaks.length) / count);
    const to = Math.max(from + 1, Math.floor(((index + 1) * peaks.length) / count));
    const peak = peaks.slice(from, to).reduce((max, value) => Math.max(max, value), 0);
    return loudest > 0 ? Math.sqrt(peak / loudest) : 0;
  });
}
