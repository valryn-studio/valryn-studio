/*
  A long cut asks for hundreds of drawings at once, and a browser gives one
  site six connections: they load a few at a time, so what the user opens next
  does not wait behind them. `holdDrawings` keeps the rest waiting while they
  are out of sight, and `dropDrawings` forgets them when their view is left.
*/
const DRAWINGS_AT_ONCE = 2;
let loading = 0;
let held = false;
let waiting: Array<{ start: () => void; drop: () => void }> = [];
function startNext() {
  while (!held && loading < DRAWINGS_AT_ONCE && waiting.length) waiting.shift()!.start();
}
function inTurn<T>(load: () => Promise<T | null>): Promise<T | null> {
  return new Promise((resolve) => {
    waiting.push({
      start: () => {
        loading++;
        void load()
          .catch(() => null)
          .then((value) => {
            loading--;
            resolve(value);
            startNext();
          });
      },
      drop: () => resolve(null),
    });
    startNext();
  });
}
export function holdDrawings(hold: boolean) {
  held = hold;
  startNext();
}
export function dropDrawings() {
  const dropped = waiting;
  waiting = [];
  held = false;
  for (const drawing of dropped) drawing.drop();
}

/*
  Drawings made on the server and kept for the most recent CACHE_SIZE, more
  than a 17-minute cut's sounds. A failed
  fetch is forgotten, so one still being made is asked for again the next time
  it is drawn.
*/
const CACHE_SIZE = 600;
export function remember<T>(cache: Map<string, Promise<T | null>>, url: string, load: () => Promise<T | null>): Promise<T | null> {
  const known = cache.get(url);
  if (known) {
    cache.delete(url);
    cache.set(url, known);
    return known;
  }
  const made = inTurn(load);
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
