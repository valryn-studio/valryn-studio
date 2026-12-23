# Motion graphics

HyperFrames compositions: written by the film agent, rendered by Valryn. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Compositions

- HyperFrames (guide topic `motion`): `@hyperframes/core`, `producer` and `lint` 0.8.134 and `gsap` 3.14.2 are pinned in `package.json`.
- A composition is a folder with `index.html` in `cut/motion/<name>/` or a shot's `motion/<name>/`.
- A reference to a shot's `takes/current` plays its current take at render time, never a motion render (which could be its own); `renderIsStale` compares what a render's sidecar `references` read with what the composition reads now (`stale` in `list_motion` and QA).

## Ops

- Ops: `search_motion_catalog` (offline items matching any query word, most matches first; `job`/`family`/`profile` filters with `facets`), `preview_motion_catalog` (posters as one contact sheet in `.valryn/previews/`; `cells` in grid order, `without_poster`), `add_motion_item` (copies files without overwriting; a new composition gets a host `index.html` at the project's frame size; a block drawn at another size goes in a `block-fit` box, `fittedBlock`, since HyperFrames would crop it; `photo`/`video` fill an item's `valryn.photo_slot`/`video_slot`; an item with its own `index.html` is added only as a new composition), `check_motion` (Valryn's rules and HyperFrames lint), `list_motion` (each composition's catalog items and Valryn fonts, also for the five most recently opened other projects), `delete_motion`, `render_motion` (`overlay`: `cut/overlays/motion-NN.webm`, role `motion`; `take`: a take of the composition's shot) and `snapshot_motion` (frames at given times as a contact sheet; `snapshotTimes` takes a time at the end as the last frame; the draft renders at the fewest frames a second whose frames land on every time, `snapshotFps`, so 0.5 and 2.5 s render 2 a second, and each frame is read by its index; the result's `times_s` are the times shown and `render_fps` the rate).
- Renders and snapshots queue a free `motion_render` job on the `motion` lane.

## Rules

- Rules, rechecked before every render: no `http(s)://` or protocol-relative reference (SVG namespaces aside), no absolute paths, nothing leaving the project; a refused or missing path says where it led.
- `check_motion` drops lint's `invalid_parent_traversal_in_asset_path`, `missing_local_asset` when every path it names is a project file, and `font_family_without_font_face` when every family is in `fonts.json`.

## Rendering

- Rendering: `scripts/motion-render.mjs` renders a scratch copy (project files under `_project/`, the runtime under `_valryn/`) at 24 fps, `strictness: strict`, Node network refused beyond loopback and Chrome given an unreachable proxy, timed out at a minute plus a minute per output second.
- Up to `set_motion_workers` headless Chrome workers (`motion/workers.ts`; default half the logical processors, Settings › Providers › On this computer), at most one per 48 frames, shared by the renders running at once (`withRenderWorkers`: each takes no more than its even share among the motion renders running or queued and no more than the others leave, at least one; the count is fixed when a render starts).
- The sidecar hashes every file read (`settings.hash`); a matching render is reported as existing; `rerender: true` in a second call makes another.

## The runtime

- Runtime (`motion/runtime.ts`), staged at `/_valryn/` for every render, preview and snapshot, all committed and offline:

- | Served | What | Source |
- |---|---|---|
- | `/_valryn/gsap.min.js` and 24 plugin and helper scripts | GSAP 3.14.2, every plugin (SplitText, DrawSVG, MorphSVG, MotionPath...) | the install's `gsap` package |
- | `/_valryn/fonts/` | 20 Fontsource families (18 OFL, 2 Apache) as WOFF2 with licences, plus Valryn Hei, Song, Kai and Fangsong mapped to the system's Chinese fonts by `local()`; `fonts.css`, `fonts.json` | `npm run motion:fonts` |
- | `/_valryn/surface.js` | Valryn's perspective helper (`MOTION_KIT`): `Surface.map` (homography to `matrix3d`, print and screen blends, edge feather), `fromImage` (photo pixels to a cover- or contain-fit frame), `occlude` (a clipped copy of the photo on top) | `motion/valryn/surface.js` |
- | `/_valryn/lib/<name>/` | d3 7.9.0, topojson-client 3.1.0, world-atlas 2.0.2, us-atlas 3.0.1, es-atlas 0.6.0 (`LIBRARIES`) | `npm run motion:libs` |
- | `/_valryn/lib/cdn/<host>/<path>` | the copies catalog items load: three.js (0.147.0, 0.170.0, 0.181.2, 0.184.0 on jsDelivr, r128 on cdnjs) with the add-ons they import, Draco's decoder, lottie-web 5.12.2, clipper-lib, d3-delaunay, Roboto Flex | vendoring (below) |

- A new composition's `index.html` links GSAP and `fonts.css`.
- The guide's plugin, font and library lists are filled from these sources; it offers three.js only as the catalog's 3D items load it (`three@0.184.0` module or `three@0.147.0` script), since only their add-ons are served.

## Catalog

- Catalog: 394 items vendored into `motion/catalog/` by `npm run motion:catalog` only, every one offline.
- Vendoring points GSAP at `/_valryn/gsap.min.js`, drops remote fonts for `fonts.css`, rewrites `LIBRARIES` CDN references to `/_valryn/lib/` (`-- --relink` re-applies them) and localizes the rest (`scripts/motion-localize.ts`, `-- --localize`): scripts and modules from jsDelivr, cdnjs, unpkg or gstatic (through import maps too) go to `motion/lib/cdn/`, other media into the item, and links in comments lose their scheme.
- Valryn's own items live in `motion/valryn/` (listed first; one replaces a vendored item of the same name), among them `photo-move` (an archive photo with a push, pull or pan, a tone, a caption and a fade; `add_motion_item` writes the project's frame size into it).
- `npm run motion:fillers` installs `motion/valryn/fillers/` (24 stills and a silent talking-head clip, sources in `SOURCES.md`) that stand in for missing album art and `__VIDEO_SRC__` videos; `npm run motion:previews` writes each item's `preview.mp4` (320 px, at most 8 s), `poster.jpg` and `strip.jpg`.
- An item is `mountable` when an element in its file carries `data-composition-id`.

## In the editor

- The editor's Motion tab lists mountable items with hover previews, a Browse dialog over the catalog (purpose, feel and kind chips from the search's facets), enum variables as selects, and a still picker for a photo slot.
