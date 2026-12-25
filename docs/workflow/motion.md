# Motion graphics

HyperFrames compositions, written by the film agent and rendered by Valryn. The guide topic `motion` tells the agent how.

- A composition is a folder with an `index.html`, in `cut/motion/<name>/` or a shot's `motion/<name>/`. It renders to an overlay clip or a take of its shot.
- Everything is offline. A render refuses `http(s)` references, absolute paths and anything leaving the project; Chrome gets an unreachable proxy, and Node reaches loopback only.
- GSAP, fonts and libraries are committed and served at `/_valryn/` (`motion/runtime.ts`). three.js is offered only as the catalog's 3D items load it, because only their add-ons are served.
- A render records a hash of every file it read. A matching one is reused, and one whose files changed is stale.
- The lint runs in its own process, capped in memory and time, so a composition it cannot digest never takes the server down.
- Renders running at once share one budget of Chrome workers, set in Settings.

## Catalog

- `motion/catalog/` is vendored and never edited by hand: `npm run motion:catalog` replaces it. Valryn's own items, and its copies of vendored ones, live in `motion/valryn/` and win over the same name.
- `npm run motion:fonts`, `motion:libs`, `motion:fillers` and `motion:previews` rebuild the rest.
