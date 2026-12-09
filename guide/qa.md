# QA review

How to review a finished or nearly finished film before the user watches it. A QA reviewer is a separate agent (one that can watch video and hear sound) working read-only; the film agent runs the same checklist on its own work before it says a cut is ready. Everyone uses the same plan, so findings from either map onto the same ops.

## Read-only

A QA reviewer changes nothing:

- Call only ops of kind `read` (`GET /api/ops` lists each op's kind), plus `qa_bundle` and `contact_sheet`, which write only disposable files under `.valryn/`. Never call a `write`, `job` or `paid` op: no edits, renders, transcriptions or spending, however small.
- Never write, move or delete anything in the project folder. Write your report where the user asked (their QA folder, or your answer); never inside the project.
- Open files only by the paths Valryn gives you: project-relative, from the project folder (`absolute_path` in `qa_bundle`'s answer is the bundle's folder). Never guess a path from a folder's name.

## 1. Make the bundle

`qa_bundle({project})` resolves the film for you and writes `.valryn/qa/<time>/` with `manifest.json` (the data) and `index.md` (the same with links). Narrow it with `scene` or `shots`: a narrowed bundle reviews the newest scene render in `exports/scenes/` that holds the whole scope (current ones first; `export.scene_render` gives its scenes and the film stretch it covers), else the newest film. Review a long film a scene at a time this way, and the whole film once at the end. Every time in the bundle is film time, also for a scene render. `export` names another export; `fps_grid` sets grid density. It is free and fast, and safe to call again: make a fresh one for every review. A bundle made from the same export links the earlier one's watch parts and clips rather than encoding them again, and each new bundle removes older ones (all but the newest two and any made in the last hour; `removed_bundles` names them), so finish with a bundle before an hour of newer ones has passed, or make another.

- `export`: the film reviewed. If `export.stale` is true, something in the cut changed after it was made (`newer_than_export` names what for a film; for a scene render, something inside its stretch, `stale_reason`) or its length differs from the cut's: report that first (P0, class Cut: the film agent renders that scene or the film again) and review the rest knowing the export is behind. `flags.no_export` means there is nothing to watch: report it and stop.
- `watch`: the film (the scope's stretch of it) straight through with the finished mix, small enough to open whole: `parts`, each at most `watch_part_s` (default 240 s, about 30 MB at 540 on the shorter side), with `film_start`/`film_end`. Lower `watch_part_s` if your host takes smaller files. The picture is reduced: read text, faces and fine detail from the grids and clips.
- `items`: each picture item in film order: `film_start`/`film_end`, the take it plays (`path`) and the part used (`in_s`, `out_s`, `speed`, `freeze_s`, `dissolve_s`), whether that is the shot's current take (`plays_current_take`; an item swapped onto a take you chose is listed under `flags.not_current_take` until that take is pinned: `pin_take`, or `update_item` with `take` and `pin: true`), `mute`, and `sound` (its measured loudness and the gain applied). `shot` holds what was asked: `action`, `video_prompt`, `dialogue`, `avoid`. `storyboard_paths` are the planned frames and `cast` each character, location and object with its sheet (`favorite_path`).
- Per item: `grid_path` (frames of the take as the cut plays it, each labelled with its film time), `in_frame_path` and `out_frame_path` (full size), and `export_clip_path` (that stretch of the export with the finished mix). The grid shows the take alone: an item under a layer clip also has `layers_over` (the clips) and `export_grid_path`, the same film times from the export, which is what the film shows there. Judge such an item's picture from `export_grid_path` and its clip, not its take grid. `frame_errors` lists a file that gave no frame where the cut asks (also in `flags.frame_errors`): report it with its path, class Cut.
- `picture`: measured on the grid frames, never judged. `dark` lists items whose frames average below `dark_below_luma` (each item's own `picture` gives its `mean_luma` and `min_luma`, 0 black to 1 white); `repeated` lists a file placed at more than one point in the cut; `similar` lists two different files whose middle frames look the same. Look at each: a dark item may be night and a repeat a deliberate callback; a failed take, or the same clip used twice by mistake, is a finding (flags `dark_items`, `repeated_media`, `similar_items`).
- `cues`: music and narration with `play_s` against `available_s`, and `ends`: `own` (the file ran out), `faded` (stopped early with a fade, `stopped_by` says why) or `cut` (stopped early with no fade, `cut_off: true`).
- `sync`: picture against the voice, from the transcripts: `cuts` (picture cuts inside a clause of narration, each with its `fix` for `snap_cuts`), `subtitles` (lines over a cut, on a dangling word, or broken mid-clause), and `untranscribed` (narration whose beats are unknown, so nothing under it was checked). `flags.cuts_off_voice` and `flags.subtitle_sync` list them.
- `voice_overlaps`: stretches where two voices speak at once (narration and dialogue cues, and unmuted takes that speak), each with the two voices; where a file was transcribed only its heard words count. `without_music`: stretches of at least `music_gap_s` (default 5 s) with no music cue; `narration_without_music`: those in which narration plays 10 s or more; `music_reused`: two music cues that play the same stretch of one file. `layers_over_motion`: layer clips over a main-track item that is itself a motion render. `layer_slivers`: where a layer clip stops 1 to 6 film frames short of a picture cut, the next clip on its track or the film's end (`side: "end"`), or starts that late after a cut (`side: "start"`), so the picture under it flashes through (`kind: "gap"`); or runs that far past a cut or starts that early before one, so it lies over the wrong item (`kind: "spill"`). End it on the frame the next picture or clip starts (the `editing` guide, Frames). These are times, not faults: listen or look, and report the ones that are not meant. Each is also in `flags` by its start.
- `layers`, `motion`, `subtitles`, `cut_issues` and `flags` collect the rest: layer clips past the film or longer than their file, compositions changed since their newest render (`stale`) or with problems, and subtitle issues.
- `references`: `script.md`, `look.md` and `notes/`: what the film is judged against.
- `missing_paths` should be empty. If it is not, report it as a Valryn bug; do not guess the paths.

## 2. Watch and listen

1. Read `script.md`, `look.md` and the newest notes.
2. Watch the whole film once with sound, as a viewer would, before looking at anything else: the `watch` parts in order, or the export itself if you can open it. Note what pulls you out of the film, with film times.
3. Then go item by item: play `export_clip_path`, look at `grid_path`, `in_frame_path` and `out_frame_path` beside the item's `storyboard_paths` and its asset sheets, and read its `action`, `video_prompt` and `dialogue`.
4. Listen to every cue in place: narration words against the script, where music starts and ends, what plays under speech.

Levels are measured, not heard. Quote `measured_lufs`, `applied_gain_db`, `short_by_db` and the film's `mix` from the manifest; never estimate a level by ear. You may say a voice sounds buried or harsh: say it is by ear, and give the measured numbers beside it. Times are film times (`m:ss.s`) unless you say otherwise.

## 3. Checklist

Picture, per item:

- Anatomy: hands, fingers, limbs, teeth, eyes; faces that melt or blink wrong.
- Physics: liquids, cloth, hair, objects that pass through each other, float or change size.
- Identity: faces, costumes and objects against their asset sheets; drift within a take and between takes.
- Continuity: a cut joins the item before (positions, eyeline, direction, light, objects); the take checklist in `shot-design` applies.
- Morphs and storyboard edges: a dissolve or zoom the model added at the start or end of a take, a frame that snaps to the storyboard, a second shot inside one take.
- Text and landmarks: on-screen writing that is unreadable, misspelled or invented; a real place or brand shown wrongly.
- The shot does what `action` asks, early enough to read, and nothing in `avoid` appears.
- The item plays the take review chose: `plays_current_take` false is a finding unless the notes say why.

Sound:

- A take's own sound: an unmuted take with speech the shot has no line for, mumbling, score or noise. `take_audio.heard` is what transcribe heard earlier; `null` means it was never transcribed, so listen.
- Narration: every word of the script line, said once, clearly, nothing clipped at the start or end, not over another voice.
- Music: a song or score that ends mid-phrase or is `cut_off`; a fade that lands mid-phrase; vocals in a score under speech; music that does not duck under speech.
- Gaps of silence, clicks or pops at cuts, sound that does not match the picture (a door with no sound, footsteps out of time).

Cards, titles and layers:

- Text overlapping other text or the frame's edge, text cut off, a card that dips to black where it should hold or dissolve.
- `motion` entries with `stale: true` (the film shows an old render) or `problems`.
- `layers` with `past_film_end` or `longer_than_file`.
- `layer_slivers`: frames where the picture under a layer clip flashes through at its end or start, or the clip spills over the next or last item.
- `narration_without_music` (a narrated stretch with no score) and `music_reused` (the same bars twice), unless the script means them.
- Clicks: `check_sound({project})` lists sharp jumps in the export with the cue or item each falls on; listen to each before calling it a fault (a drum or a gunshot can read the same). It also lists unmuted take sound under narration or music, and freezes.
- Subtitles: `subtitles.issues`, and lines that disagree with what is said.
- Sync: every entry in `sync.cuts` (a cut mid-sentence or off the beat: class Cut, fix `snap_cuts` with its `fix`) and `sync.subtitles` (class Cut: `export_srt({cut: true, use_in_cut: true})` after the picture is snapped). A film is ready only with `sync.clean` true and `sync.untranscribed` empty; watch the cuts it names to confirm what the transcript says.

Whole film: pacing against the script, a scene that runs long, the ending landing on picture and sound together.

## 4. Report

One finding per defect, each with:

- ID: the project in capitals and a number, such as `LUMEN-01`.
- Severity: `P0` breaks the film or would embarrass it in front of a client (a wrong or stale export, a broken face, a word missing from narration, a card cut off); `P1` a viewer notices (drift, a morph, a clipped music ending, a level well off its target); `P2` polish.
- Class, which says how it is fixed:
  - `Mix`: a level, mute or fade: `update_item` (an item's `mute`, `gain_db`), `update_cue`, `set_mix`.
  - `Cut`: timing and order: `trim`, `split`, `move_items`, `ripple_delete`, then `assemble`.
  - `Card`: a title or motion graphic: edit its composition, then `render_motion`.
  - `Storyboard`: a storyboard that leads takes wrong: `generate_storyboards`.
  - `Take`: the picture itself: `generate_videos`, or another existing take with `pin_take`.
  - `Asset`: a character, location or object sheet that is wrong or missing: `generate_images`.
  - `Audio`: a voice, line, score or effect that must be made again: `generate_speech`, `generate_music`, `generate_sfx`.
  - `Yours`: a decision only the user can make (story, taste, budget).
- Where: film time, `item_id` or `cue_id`, and the project-relative `path` from the manifest.
- Evidence: what you saw or heard at what time, the frame or clip you looked at, and any measured value quoted from the manifest.
- Fix: the class's op and what to change, in one sentence.

Start the report with the bundle's `bundle_path`, the export's `path` and whether it was stale, then the findings by severity. Say what you could not check.

## The film agent's own review

Before calling a cut ready, the film agent makes a `qa_bundle` and goes through this checklist itself: grids, in and out frames and asset sheets for picture, the manifest's flags, levels and cue endings for sound, and `transcribe` for what is said (it cannot hear). It fixes its own findings, then tells the user a QA review can run.
