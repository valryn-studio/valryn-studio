# The cut

`cut.json`: how it is placed, edited, mixed and finished. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Placement

- `cut.json` (`cutSchema`) is the edit.
- `resolveCut` in `src/server/project-fs/cut.ts` is the one placement the editor, `get_cut`, `assemble({cut: true, plan: true})` and the render share:
  - Picture items in order (the edit list, or every current take in story order with missing shots reported), less `skip_scenes`, at film times after dissolves, lengths probed and cached.
  - `scenes` blocks.
  - cues.
  - layers.
  - subtitles.
  - `issues` for anything that cannot be placed (also in `validate_project`).
- It names every item by `item_id` (its `id`, else `derivedItemId`), carries `fps`, and each item's and cue's `sound`, `lut` and `mix`.

## Edits

- Edits go through `editCut` (`cut-edit.ts`, `cut-picture.ts`; ops in `ops/edit.ts`, `ops/cut.ts`, `ops/subtitles.ts`), one at a time per project (`serially`).
- An edit sent with the `base` from `get_cut` is refused (409, with the current base) when cut.json or an .srt it names changed.
- The first edit needing an edit list writes the default cut out; ids are added on first write.
- Times snap to 24 fps.
- Each write snapshots cut.json and every .srt it names in `.valryn/history/cut/undo/` (last `CUT_HISTORY_LIMIT`); `undo`/`redo` step through; a step to a cut that no longer reads (it plays a deleted take) is refused (409), changing neither the cut nor its history; a new edit clears redo.
- No take, still or audio file changes.

## Picture

- Picture: `split` (refused in a dissolve or on a cut; with `cue_ids`/`clip_ids`, `splitClips` cuts those cues and layer clips instead, the second half playing on from the first's place in its file, fades kept at the outer ends), `trim` (a shot's `in_s`/`out_s`, a still's or title's `duration_s`), `ripple_delete` (items, or a stretch split at both ends; `cue_ids` and `clip_ids` in the same write), `insert_items`, `move_items`, `update_item` (`gain_db`, `mute`, `voice`, `dissolve_s`, title words, `backdrop`, `take` (another take of the item's own shot by `findTake`, or `null` for the current one; the item keeps its fields, a mute moves `muted_on` to the new take, an `out_s` past the new take is refused, and the film after it shifts by the length change, reported in `swapped[].film_after_moved_s`), and a shot's `speed` (`SPEED_RANGE`) and `freeze_s`, which play its `in_s`..`out_s` at that speed, picture by `setpts` and sound by chained `atempo`, then hold its last frame over silence; its length is `(out_s - in_s) / speed + freeze_s`, a split maps film time through the speed and is refused inside the freeze, and `separate_audio` refuses a retimed item; `item_ids` gives several items the same change in one edit, all or none; a mute records the take it was set on as `muted_on`).
- Trims, deletes, inserts and a changed `dissolve_s` move every later cue and layer clip; one inside a deleted stretch moves to its start.
- Subtitle lines follow on their own (Subtitles).
- A trim moves them by as much as the next item moved (the film's length change after the last item).
- The first item has no dissolve; `dissolve_s` 0 or `null` removes one.

## Cues

- Cues: `{kind: music | narration | dialogue | effects, path, start_s, in_s?, duration_s?, gain_db?, fade_in_s?, fade_out_s?, note?, voice?, text?}` (`text` on narration only: the words it plays, which `export_srt({cut: true})` lays over the cue before its speech sidecar's prompt; a split leaves it on the first half), through `add_cue`, `update_cue` (`cues` changes many in one edit and undo step; one refused entry refuses them all), `remove_cue`.
- `place_narration` (`placeNarration`) sets narration starts:
  - Each cue at the first place at or after its shot, item or `from_s` (else where it is) that keeps `NARRATION_CLEARANCE_S` from every spoken shot and other narration, in the order given, or every narration cue again from where it is when none is named.
  - A cue with no room before the film ends, or (with `max_move_s`) one that would move further than that, is reported in `unplaced` and left alone.
  - A cue that moved also names `clear_before_s`, the latest clear start before where it belonged.
- `CUE_RULES` sets each kind's bus and fades (`cueFades`).
- A music cue ends at the next one's start plus its fade-in; nothing plays past the film's end; cues of a kind may overlap.
- `separate_audio({item_ids, stems?})`: each shot item is muted and its take's sound over the same stretch becomes a cue (`dialogue` when its shot has dialogue, else `effects`) with the item's `in_s`, length as `duration_s`, gain and voice.
- With `stems`, its `clean` and `effects` versions become a dialogue and an effects cue, refused naming `enhance_voice` while either is missing.

## Layers

- Layers: two fixed tracks, `LAYER_TRACKS` (`overlay`, then `graphics` on top).
- `add_layer_clip` (a project video or image from `start_s` on `track`, by default `defaultTrack`: motion renders in `cut/overlays/` on graphics, else overlay; a video from `in_s` for `duration_s` or to its end, an image for its `duration_s`), `update_layer_clip` (may change `track`), `remove_layer_clip`; a clip overlapping another on its track is refused (`checkTrackFree`).
- Each clip is fitted in the frame (`fit` contain, the default) or covers it, cropped at its edges (`fit: cover`, `LAYER_FITS`), then scaled, centred at `x`, `y`, faded, translucent by `opacity`, transparency kept (alpha VP9 decoded with libvpx).
- The render cuts each video clip to what plays as lossless FFV1 in its work folder and reads every clip through a `movie=` source in one pass over the joined film, never as an input of its own: FFmpeg 7's input scheduler can stall for good on clip inputs waiting far apart on the film.
- Picture only.

## Languages

- Languages (`set_languages`, `setLanguages`): `language` names the main version, whose subtitles are `subtitles`, and `versions: [{language, subtitles?}]` the others.
- One picture, one set of takes, layers and grade; a cue with `language` plays in that version alone, one without in every version, and take sound in all.
- `resolveCut(root, cut, {language})` resolves one version; edits place against all of them (`all: true`), so a ripple moves every version's cues and .srt, and an undo restores them together.
- `place_narration` keeps a cue clear only of narration heard with it (`heardTogether`).
- A language whose cues or subtitles are in the cut is never dropped (409).

## Scenes and subtitle files

- `skip_scene`, `set_subtitles`, `list_subtitle_files`; `export_srt({cut: true, use_in_cut: true})` records each shot item's take as `subtitles.timed_on`, and `resolveCut` reports an item that now plays another take.

## Speech and picture in step

- Sync (`src/server/project-fs/sync.ts`, `src/server/ops/beats.ts`): `cueBeats` lays each spoken cue of a version on the film (its file's `heardIn` segments by index, stock phrases left out, mapped through `start_s - in_s`, those that play), with `text`, `transcribed` and `word_times`.
- `syncReport` (in `get_cut`, the plan and `qa_bundle`) splits each beat into runs (`runsOf`: at every segment edge, every word gap of `PAUSE_S`, and after every word ending in a mark, heard or in the cue's script: `scriptMarks` lines the heard words up with the cue's `text` (else its speech's prompt, `writtenWords`, never extract_audio's note) and gives a word the mark the script puts after it; with the project's `cuts_at: "punctuation"` (`CUT_BREAKS` in `format.ts`) only after a mark).
  - A picture cut strictly inside a run and more than `ON_BEAT_S` from its nearer edge is flagged: `mid_sentence` when it is also inside a pause-and-mark run, `off_beat` past `BEAT_TOLERANCE_S`, `not_at_punctuation` under `cuts_at: "punctuation"`.
  - `sync.cuts_at` names the rule, with `fix` the `snap_cuts` entry for that edge (its segment and, with word times, word) and `word_times`.
  - A flag on a cue without word times names the `transcribe` call that times it.
- Subtitle lines are flagged `crosses_cut` (over a cut by more than `CUT_CROSS_S` each side), `dangling_word`, and `mid_clause` (no mark at its end, the next line within a second, a run edge within a second of its end but none within `ON_BEAT_S`), with `before` and `after`, up to three words heard each side of that pause.
- `untranscribed` and `without_word_times` name cues it could not check or times only by segment.
- `get_beat_sheet` returns the beats, each item's film span, `cut_s` and the segments over it, and `syncReport`.
- `snap_cuts` resolves each entry to a time on the cue's file (segment or word `start`/`end`) and `snapCuts` (`cut-picture.ts`) applies the batch in one `editCut`: targets are read from the timeline before any change, every targeted cue is held (`shiftAfter`'s `hold`), each item in film order gets `out_s` (`fit: "trim"`, refused past `source_s`), `speed` (`fit: "speed"`, within `SPEED_RANGE`) or a still's `duration_s` so its cut lands on the target plus `offset_s`, and the cues after it move as `trimItem` moves them unless `ripple: false`.

## Levels

- The derived caches in `data/cache/` (`luts/`, `loudness/`, `probes/`, `pieces/`, `project-thumbs/`) are rebuilt on demand; `pieces/` holds each export item's encoded picture and sound, keyed by what made it, so an export after a small change encodes only the items that changed (4 GB cap).
- Each server start prunes entries unused for 30 days, then the least recently used past each folder's cap (`src/server/media/cache-prune.ts`), never one used in the last hour.
- `start.bat` removes build folders nothing uses (`.next-release`).
- `src/server/media/loudness.ts` owns every level.
- Each clip is measured with EBU R128 over the part that plays (`measureLoudness`, cached by file version and range in `data/cache/loudness/`, pruned like the other caches) and gained to its bus target (`BUS_TARGETS_LUFS`) within `LEVEL_MAX_BOOST_DB` (per bus; effects never lifted) and `LEVEL_MAX_CUT_DB`.
- A shot with dialogue is on the dialogue bus, other takes on effects, cues on their kind's bus.
- Silence measures null and is not levelled.
- A clip's `gain_db` and its bus trim (`mix.buses`) apply on top.

## Ducking

- Music ducks under the film's sound, narration and dialogue cues (`DUCK`, `duckFilter`; the guide states `estimatedDuckDb`).
- `get_cut`'s `sound.short_by_db` is what a clip levelling could not lift to its bus target still lacks after its own `gain_db`.
- With music in a levelled film, the mix render also taps the voice (speech cues, and the takes' sound inside `speech_spans`, the shots with dialogue), the music before ducking and after (asplit, so the mix is unchanged); `busLoudness` compares their momentary loudness and writes `loudness.buses` to the export sidecar, moved to the delivered level by the gain mastering gave the mix.
- The mix is brought to `mix.lufs` (`LUFS_RANGE`; `DELIVERY_TARGETS` names profiles, default `social`) by two-pass `loudnorm`, then limited half a dB under `TRUE_PEAK_CEILING_DBTP` at 192 kHz; the export sidecar records measured `loudness`.
- `set_mix` sets target and bus trims.

## Clean voice in the cut

- `voice` on an item or cue: `clean` plays the source's clean version (role `clean`), `effects` its effects version (role `effects`), both with sidecar `parent` the source; setting one that does not exist is refused naming `enhance_voice`, and one deleted later is an issue while the source plays.

## Grade

- `cut.json` `grade` grades the film; an item's `grade` applies on top (`gradeSchema`: a built-in look first (recipes in `src/server/media/looks.ts`, computed per LUT point, blended by `look_strength`), then a project `.cube`, then exposure in stops, temperature and tint in linear light, lift/gamma/gain per channel, highlights and shadows on luma with black and white fixed, contrast about mid grey, saturation about Rec. 709 luma).
- `set_grade` replaces it.
- `match_clips` sets each picture item's own grade (`match: true`, with the take it measured as `matched_on`; `resolveCut` reports an item whose `matched_on` or `muted_on` is no longer its take, a face fix of it or the take it fixed aside, since a face fix keeps its parent's sound) toward its scene's median brightness, contrast, saturation and neutral-pixel cast (`src/server/media/match.ts`, fitted through `gradeColour`), one edit; it skips items graded otherwise, single-clip scenes and clips needing a slider's whole exposure or white-balance range.
- `measure_cut` (read only) measures each picture item's middle frame as shot and through its compiled LUT, with black and white points (`frameLevels`), the shot's storyboard (its `start`, else its first image reference) and `drift`, and lists `jumps` between neighbouring pictures (`jumpScore`, the fit's weights), largest first; a title or unreadable item breaks adjacency.
- `preview_looks` writes one frame through each look to `.valryn/previews/looks-<key>/`.
- Each item's grades compile to one 33-point `.cube` cached by hash in `data/cache/luts/` (none when nothing changes; one unused for `LUT_CACHE_MAX_AGE_MS` is pruned and compiled again when asked for); titles and layers are never graded.
- The render applies it with `lut3d` (tetrahedral) before padding; the player fetches `GET /api/luts/<hash>` into a WebGL2 3D texture.
- A missing look is an issue and the rest applies; `set_grade` refuses it.

## Camera finish

- `cut.json` `camera` (`cameraSchema`: `{preset, strength?}`) is the film's camera finish; an item's `camera` replaces it, and an item's `preset: null` turns it off for that item (`resolveCamera`).
- Titles never get one.
- `set_camera` writes either.
- The finishes and their recipes live in `src/server/media/cameras.ts`: FFmpeg filter chains (grain from a noise canvas, highlights blurred and screened for halation, bloom and flares, a held radial mask for lens falloff, enlarged colour planes for fringing, CAS and unsharp for sharpening, curves for each one's tone), every size scaled by height over `FINISH_HEIGHT` so a 768p preview and a 4K upscale look alike, none moving the frame; strength under 1 lays the finished picture over the plain one.
- A finish is not a LUT: the grade's colour comes first.
- The export draws one pass over the whole picture after the upscale (or the join) and before layers and subtitles (`cameraGraph`: each item's span from its first frame to the next item's, so a change of finish falls where a dissolve starts; neighbouring spans with the same finish drawn as one), so an upscaler never sees grain and text stays clean; the sidecar records `item_cameras` and the `camera` stage.
- A scene render draws its own items' finishes (they are part of its picture key), and a film joined from scene renders keeps theirs.
- The editor's player does not draw it; `preview_cameras` writes one frame, graded as the cut grades it, through each finish to `.valryn/previews/cameras-<key>/`, cropped to its middle at 1:1, and the Inspector shows them as tiles with the chosen one larger.
- A missing finish is an issue and that item gets none; `set_camera` refuses it.

## Editor data

- The project-media route serves a video's filmstrip (`?strip=1`: one 54 px tile per second), a sound's peaks (`?peaks=1`: `PEAKS_PER_SECOND`), a video's poster and a still's WebP preview (`?thumbnail=1`: `STILL_PREVIEW_EDGE`, alpha kept, small stills served as they are), made once by FFmpeg and cached beside thumbnails (`thumbs.ts`).
- Every answer carries an ETag and Last-Modified under `no-cache`, so the browser revalidates (304) instead of downloading again.
- Preview plays the original files in two alternating video elements; no proxies.
