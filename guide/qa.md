# QA review

How to review a finished or nearly finished film before the user watches it. A QA reviewer works read-only; the film agent runs the same checklist on its own work before calling a cut ready.

## Read-only

A QA reviewer changes nothing:
- Call only `read` ops (`GET /api/ops`), plus `qa_bundle` and `contact_sheet` (disposable files under `.valryn/`). Never call `write`, `job`, or `paid` ops.
- Never write, move, or delete files in the project folder. Write your report where the user asked, never inside the project.
- Open files only by paths Valryn returns (`absolute_path` in `qa_bundle` is the bundle folder). Never guess paths.

## 1. Make the bundle

`qa_bundle({project})` writes `.valryn/qa/<time>/` with `manifest.json` and `index.md`. Narrow with `scene` or `shots` to review part of the film. Every time is film time. Bundles are free, fast, link unchanged watch parts, and auto-prune older bundles (keeping the newest two and any from the last hour).

Key manifest fields:
- `export`: if `export.stale` is true (`newer_than_export`), report it first (P0, class Cut) and note the export is behind. `flags.no_export` means stop and report.
- `watch`: reduced-size `parts` (default 240 s) to watch straight through with mixed sound; judge text, faces, and fine detail from grids and clips.
- `items`: film order with `film_start`/`film_end`, `path`, trims, `plays_current_take` (`flags.not_current_take`), `mute`, `sound` levels, `shot` prompt/dialogue/avoid, `storyboard_paths`, `cast`, `grid_path`, `in_frame_path`, `out_frame_path`, `export_clip_path`. For items under a layer clip, judge picture from `export_grid_path` and `export_clip_path`. Report any `frame_errors` (class Cut).
- `picture`: measured flags (`dark_items`, `repeated_media`, `similar_items`) — inspect before calling a fault.
- `cues`: `play_s` vs `available_s` and `ends` (`own`, `faded`, `pause`, `unknown`, or `cut` with `cut_off: true`). A voice is judged by its sound, so a fade does not clear it; `flags.cut_off_cues` lists each with the `duration_s` that ends it in a pause (null where none is known). Listen to a voice that ends `unknown`: neither its level nor its word times could tell.
- `sync`: `cuts` (mid-clause cuts with `fix` for `snap_cuts`), `subtitles` (`crosses_cut`, `dangling_word`, `mid_clause`), `untranscribed`.
- `voice_overlaps`, `without_music`, `narration_without_music`, `music_reused`, `layers_over_motion`, `layer_slivers` (1–6 frame gaps or spills at layer edges; see `editing` guide, Frames), `layers`, `motion` (`stale`/`problems`), `subtitles`, `cut_issues`, `flags`, `references` (`script.md`, `look.md`, `notes/`). `missing_paths` should be empty (otherwise report as a Valryn bug).

## 2. Watch and listen

1. Read `script.md`, `look.md`, and newest `notes/`.
2. Watch the whole film once with sound (`watch` parts in order) and note anything distracting with film times.
3. Go item by item: play `export_clip_path`, compare `grid_path`, `in_frame_path`, and `out_frame_path` against `storyboard_paths` and asset sheets, and read `action`, `video_prompt`, and `dialogue`.
4. Listen to every cue in place: narration against script, music entries/exits, ducking under speech.

Quote measured levels (`measured_lufs`, `applied_gain_db`, `short_by_db`, `mix`) from the manifest — never estimate dB by ear. Report times as film times (`m:ss.s`).

## 3. Checklist

**Picture (per item):**
- Anatomy (hands, fingers, teeth, eyes, melting faces) and physics (clipping, floating, scale shifts).
- Identity against asset sheets and continuity across cuts (positions, eyeline, direction, light, props; see `shot-design` take checklist).
- Morphs, unwanted start/end zooms or cuts, frame snaps, unintended second shot inside a take.
- On-screen text, billboards, and landmarks (unreadable, misspelled, wrong brand/place).
- Shot performs `action` early enough, obeys `avoid`, and `plays_current_take` is true unless notes say otherwise.

**Sound:**
- Unmuted take sound with stray speech, mumbling, score, or noise (`take_audio.heard`; listen if `null`).
- Narration: every script word, said once, unclipped (`cut_off_cues` empty), never overlapping another voice.
- Music: no mid-phrase cutoffs (`cut_off`), no vocals under speech, ducks cleanly.
- Silence gaps, clicks/pops (`check_sound`: listen to the highest `stands_out` first; any `repeated_in_files` is a fault in how those files were made), out-of-sync foley.

**Cards, layers, sync & whole film:**
- Clipped/overlapping text, `motion` `stale`/`problems`, `layers` overruns, `layer_slivers`, `narration_without_music`, `music_reused`.
- `subtitles.issues`, `sync.cuts`, `sync.subtitles` (`sync.clean` must be true, `untranscribed` empty).
- Overall pacing against script, overlong scenes, ending landing on picture and sound together.

## 4. Report

Start with `bundle_path`, `export.path`, whether it was stale, and anything you could not check. Then list one finding per defect, ordered by severity:

- **ID**: project caps + number (`LUMEN-01`).
- **Severity**: `P0` breaks the film or embarrasses in front of a client; `P1` viewer notices; `P2` polish.
- **Class**:
  - `Mix`: `update_item` (`mute`, `gain_db`), `update_cue`, `set_mix`.
  - `Cut`: `trim`, `split`, `move_items`, `ripple_delete`, `snap_cuts`, `assemble`.
  - `Card`: edit motion composition, `render_motion`.
  - `Storyboard`: `generate_storyboards` (or image-edit the frame).
  - `Take`: V2V repair (`<Video 1>` via `set_conditioning` / `generate_videos({references})`) for localized visual fixes (billboards, text, props, wardrobe), `face_fix` for faces, `pin_take` for another existing take, or `generate_videos` regeneration as a last resort.
  - `Asset`: `generate_images`.
  - `Audio`: `generate_speech`, `generate_music`, `generate_sfx`.
  - `Yours`: user decision (story, taste, budget).
- **Where**: film time, `item_id`/`cue_id`, and project-relative `path`.
- **Evidence**: what you saw/heard, frame/clip checked, and quoted manifest numbers.
- **Fix**: the op and change in one sentence.

## The film agent's own review

Before calling a cut ready, run `qa_bundle` and this checklist yourself (grids, in/out frames, sheets, flags, levels, cue endings, and `transcribe`), fix your findings, then offer a QA review.
