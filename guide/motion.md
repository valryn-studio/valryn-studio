# Motion graphics

Valryn renders motion graphics with HyperFrames: HTML compositions animated with GSAP, rendered frame by frame in headless Chrome on the user's machine. It is free on every provider. You write the composition as files; Valryn checks it and renders it. Never install or run HyperFrames yourself: the project's guard refuses `hyperframes` and `@hyperframes/` commands, and nothing on this machine needs them.

## When to use one

- Title cards, chapter cards, end cards: a whole shot of type, as the shot's take.
- Lower thirds, name captions, place names, dates, callouts: a transparent overlay on the cut, over the picture.
- Maps, routes, numbers, simple charts, a short explanatory shot.
- A real photograph moved on screen: Valryn's `photo-move` block (`archive` guide).

A motion graphic is not a substitute for a rendered shot of people or places. Keep text short; Chinese and English both render with the system's fonts.

## Where it lives

- `cut/motion/<name>/` for titles and overlays across the film.
- `scenes/<scene>/shots/<shot>/motion/<name>/` for a graphic that is a whole shot.

`<name>` is lowercase letters, digits and dashes. A composition is a folder with `index.html` and, as it needs, `compositions/` and `assets/`. Valryn ignores anything else in the folder.

## Start from the catalog

1. `search_motion_catalog({project, query})` (English words: `title`, `lower third`, `map`, `counter`) lists items with their size, length and variables, those matching the most words first; `matched` says which words each matched. Narrow it with `job` (what the item does for a viewer: `orient`, `reveal`, `emphasize`, `bridge`), `family` or `profile` (its feel: `calm`, `burst`, `holdable`); the result's `facets` lists the values they take among the matches, so a broad search shows what to narrow by.
2. `preview_motion_catalog({project, items})` puts three moments of each of up to 24 items (or its poster) on one contact sheet under `.valryn/previews/`; `cells` names the item in each cell. Look at it and choose by eye, not by name. An item without a poster is listed in `without_poster`.
3. `add_motion_item({project, composition, item, variables?})` copies the item into the composition. A new composition gets an `index.html` at the project's frame size with the block wired in. Into an existing composition it copies the files and returns the snippet to paste; it never overwrites a file.
   A talking-head template (an example with `has_video`) frames footage with captions and graphics: add it to a new composition of its own with `video`, a take or other project video, which its pages show and play in place of their placeholder.
4. Edit the HTML: the text, the colours of `look.md`, the timing. Catalog blocks are drawn at 1920x1080 (Valryn's own, such as `photo-move`, at the project's frame size). When the frame is another size, the new `index.html` wires the block inside a `block-fit` box that scales it whole into the frame and centres it (0.7 in a 768p frame), so positions and sizes in the block stay in its own 1920x1080 pixels. For a 9:16 film that box would shrink the block to a band across the middle: lay the block out for the tall frame, set its root's and the wiring's `data-width`/`data-height` to the frame, and remove the box.

Or write a composition from scratch with the same structure as a catalog example: a `#root` with `data-composition-id`, `data-duration`, `data-width`, `data-height`; a paused GSAP timeline registered in `window.__timelines`. Keep every visible element inside `#root`: the first element in `<body>` is taken as the root (only scripts, styles and a plain `<svg>` of filters may come before it), and `check_motion` names anything in the way (`markup_before_root`).

A camera move (a push-in, a pan, a drift across a photo) is a tween of the camera layer's `x`, `y` and `scale` from a `transformOrigin` set once, before the timeline starts. Tweening `transformOrigin` itself makes the picture jump: the same scale about a new point is a different position. To push toward another point, move `x` and `y` with the scale.

## What Valryn serves

Valryn serves these at `/_valryn/` in every render; a new composition's `index.html` already loads GSAP and the fonts. Write your own graphics with them rather than reusing one catalog item film after film.

- GSAP: `<script src="/_valryn/gsap.min.js">`. Its plugins load the same way, then `gsap.registerPlugin(...)`: {{GSAP_PLUGINS}}. SplitText animates letters and words, DrawSVG strokes a line (a route on a map), MotionPath moves along a path, ScrambleText decodes text, CustomEase shapes an ease.
- Fonts: `<link rel="stylesheet" href="/_valryn/fonts/fonts.css" />`, then name the family in CSS. Pick one or two per film, chosen for its period and tone in `look.md`, not a system font:
{{MOTION_FONTS}}
- Libraries and map data, by `<script src>` or `fetch`:
{{MOTION_LIBRARIES}}

- Surface: `<script src="/_valryn/surface.js">` puts flat content onto a surface in a photo, in perspective: text on a sheet of paper, a chart on a monitor, a clip on a phone. Lay the content out flat at its own size, then `Surface.map(el, width, height, quad, {blend, feather})` maps it onto `quad`, the surface's corners [top-left, top-right, bottom-right, bottom-left] in the composition's pixels; `blend: 'print'` multiplies it into the photo (ink on paper), `'screen'` adds it as light (a display), `feather` softens its edges by that many of its own pixels. Measure the corners with `snap_corners` on the photo: first without `quad`, for the photo with a labelled pixel grid to read rough corners off; then with them, for corners fitted to the surface's edges and a preview to check. They come in the photo's pixels: `Surface.fromImage(quad, {width, height} of the photo, {width, height} of the frame, 'cover' or 'contain')` converts them to where the photo is shown. For a screen inside a bezel, draw the rough corners on the body and pass `inset_px`. Whatever stands in front of the surface (a hand, a cup) goes back on top with `Surface.occlude(photoElement, polygon)`. Snapshot and check the corners before rendering.
- three.js for 3D, as the catalog's 3D items load it: `/_valryn/lib/cdn/cdn.jsdelivr.net/npm/three@0.184.0/build/three.module.js` as a module, or `/_valryn/lib/cdn/cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js` as a script. Only the add-ons those items use are served, so start a 3D graphic from one of them (`search_motion_catalog({query: "3d"})`).

  A map of a journey: load d3, topojson-client and an atlas, draw the countries with a projection fitted to the region, then draw the route as a path and stroke it on with DrawSVG. Credit a map from `es-atlas` as its line says.

## The contract Valryn enforces

- No network: no `http://`, `https://` or `//host` reference anywhere in the files, not even in a comment. Load GSAP and fonts from Valryn's `/_valryn/` (below), never a CDN or Google Fonts.
- Files are referenced relative to the file that names them. A composition reads project media where it is, so never copy a take or capture into `assets/`: from a shot's `motion/<name>/index.html`, `../../takes/take-01.mp4` is that take, `../../takes/current` is the shot's current take whichever that is when it renders (from anywhere, a shot's `takes/current`; a card that plays a shot should name it so), and `../../../../../../` is the project root (`../../../../../../unassigned/videos/home.mp4`); from `cut/motion/<name>/index.html` the root is `../../../`. A file in `compositions/` needs one `../` more. Nothing outside the project is read; `check_motion` names where a wrong path leads. `list_motion` marks a render `stale` once its composition reads other files, such as a newer current take: render it again.
- Deterministic and seek-safe: everything happens on the paused timeline. No `setTimeout`, `Date.now()`, `Math.random()` without a seed, or animation that runs on its own clock.
- The length is the root's `data-duration`; the frame rate is the film's, {{FILM_FPS}}.

## Check, look, render

1. `check_motion({project, composition})`: Valryn's rules and HyperFrames' lint, with file and line. Fix every problem.
2. `snapshot_motion({project, composition, times_s: [0.5, 2, 4]})`: a draft render's frames as one contact sheet under `.valryn/previews/`; a time at the end is the last frame. Look at it before rendering.
3. `render_motion({project, composition, target})`:
   - `target: "overlay"`: a transparent WebM in `cut/overlays/`. Lay it on the cut with `add_layer_clip({path, start_s})`; it keeps its transparency.
   - `target: "take"`: for a shot's composition, a take of that shot (model `hyperframes`), current like any newest take.

An unchanged composition at the same settings is reported as existing and not rendered again; call again with `rerender: true` only when the user wants another. Overlays are composited over the picture after any upscale, so text stays sharp.
