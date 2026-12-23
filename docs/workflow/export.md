# Rendering and export

How a film is rendered, checked and drafted. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Assemble

- `assemble` queues an `assemble` job (`enqueueAssemble`, FFmpeg, no provider) or, for final delivery targets (`1080p`, `1440p`, `2160p`) when clips need upscaling, a `video_upscale` job (`local` lane), and returns `job_id`; the same request while queued or running returns that job.
- `target` sets the export size (`preview` default: 720p in project aspect, plain scaling, never upscales; `1080p`, `1440p`, `2160p`: clips at/above target pass through or scale down, clips below target upscale once and save reusable upscale takes beside their source, never re-upscaling already-upscaled takes or takes with a matching upscale); `video_quality` is generation-only.
- Non-16:9 clips fill the frame by scaling and centre-cropping by default (`fit: "letterbox"` per item via `update_item` for black bars), and all clips normalize to 24 fps `yuv420p` (`fps_conversions` notes any clip converted).
- `output_path` is the export; `result_json` holds `missing_shots`, `cue_issues`, `fps_conversions`, `upscaled_takes`, `reused_upscales`.
- `plan: true` answers at once with the timeline, `export_plan` (per-clip source size, aspect, fps, action, crop/letterbox px, fps conversion, estimated upscale seconds, and `<720p` low-quality warnings), `narration_overlaps` (narration over narration or a shot with dialogue, or within `NARRATION_CLEARANCE_S`), `narration_past_scene` (narration that plays more than a frame past the end of the scene block it starts in; a cue starting in a dissolve belongs to the scene coming in), and the subtitle layer's `line_fits` and `issues`.
- Exports are `exports/<project>[-<scene>]-yyyymmdd-hhmmss.<mp4|zip>` (`nextExportPath`), never overwritten.
- A finished render retires the older ones (`retireExports` in `export-series.ts`, from `processAssembleJob`): of each film the job made (`supersededExports` groups them; other films and a Tracks zip retire nothing), all but the newest `EXPORTS_KEPT` go to the OS Trash with their companions as `delete_export` takes them, except a render a queued or running job's params name and one the Trash refuses (both tried again after the next export of that film); the job's `result_json.retired_exports` lists what went, and a failure there never fails the export.

## The cut's render

- `assemble({cut: true})` renders the cut: picture, then layers, subtitles and the mix.
- A layer clip with no film frame in a stretch (its end a rounding past the cut) is left out of it.
- An export of one file whose subtitles burn burns them in the layer pass, so a film with layer clips is encoded once for both.
- The picture is H.264 from NVIDIA's encoder where this machine has it, else libx264 (`media/encoder.ts`, `ENCODER_ARGS`: NVENC p5, tune hq, constant quality 21, measured to match libx264 preset fast CRF 18 by VMAF).
  - An export runs at most `NVENC_AT_ONCE` (3) NVENC encodes at once, since a GeForce card's sessions are shared machine-wide.
  - An export whose NVENC encode fails is made again with libx264, and the sidecar's `settings.encoder` names the one used.
- A layer clip shows on film frames [`filmFrame(start_s)`, `filmFrame(start_s + play_s)`), its last frame held to its end; the track's overlap check counts the same frames, so clips meeting at a rounded time abut.
- It is refused while cut.json names subtitles that cannot be read.
- In a film with languages, `language` renders one version (the main one by default, the language in the file name) and `versions` every one over a single render of the picture: `separate` a film each, listed in the job's `exports`, each with its own .srt and share copy; `tracks` one MP4 with an AAC and a mov_text stream per language, tagged, the main one first and default, nothing burned in, `<export>.<language>.srt` beside it, and no share copy.
- `zip` is one version.
- `delivery: {preset | target_mb, max_height?}` also writes a two-pass H.264 copy under that size beside the export (`project-fs/fit-size.ts`; presets are `SHARE_PRESETS` in `src/media/share-presets.ts`; `<export>-<preset>.mp4` or `<export>-<target>MB.mp4`, with a sidecar naming its source); the frame comes from the bitrate the size leaves (`SHARE_LADDER`), never larger than the film, and the rate is capped at that frame's `max_kbps`, so a short film is not made needlessly large.
- A film too long for the size is refused by the op before anything is queued; `plan: true` lists every preset's frame and bitrate as `share`.
- `zip: true` (`exportCutStems`) writes `picture.mp4` (no sound), full-length 48 kHz 24-bit WAV stems for take sound (dialogue and effects cues included), narration and music, levelled and ducked but not loudness-normalised, `subtitles.srt`, and a README.

## Scene renders

- Scene renders (`sceneChunks`, `sceneWindow`, `joinSceneRenders` in `project-fs/cut.ts`; `window` and `scene_parts` in `project-fs/assembly/`): the cut renders in stretches, each scene's run of items (a title or still with the scene before it, or after it at the start), joined to the next where a dissolve, a take playing straight on or a layer clip crosses the cut between them; the plan lists them as `scene_chunks`.
- `assemble({cut: true, scenes})` renders the stretch from the first chunk holding a named scene to the last (`window`): the items are planned on the whole film's frames and only the window's are encoded, the cues, layer clips, subtitle lines and speech spans cut to it and moved to its own 0 (a sound cut at an edge fades over `SCENE_EDGE_FADE_S`, a layer clip cut there loses its fade on that side), into `exports/scenes/<project>-<scene folder>[-to-<scene folder>]-yyyymmdd-hhmmss.mp4` (`nextExportPath` folder `exports/scenes`, scanned with `exports/`) with its own mix and mastering.
- Its sidecar's `scene_render` records its `key` (scene ids joined by +, its film for `retireExports`), scenes, first and last `item_id`, film stretch and two keys (`windowKeys`, on its own clock, so an edit elsewhere leaves them; an item's `id` is left out): `picture_key`, everything its picture and take sound come from (items with frames, files by size and time, grades, layers, burned subtitles, encoder, frame, `SCENE_RENDER_VERSION`), and `whole_key`, that and its mix.
- Its take sound, before the mix, is kept in `data/cache/pieces/` by its picture key (`keepSound`, pruned with the pieces).
- `sceneRenders` places each render in the cut now by its item ids and marks it `current` (whole key matches) and `joinable` (picture key and encoder match, take sound kept).
- `assemble({cut: true})` of one mixed version (no upscale, zip or `versions`) covers the chunks with joinable renders, longest first, renders a scene render of each chunk with none, then joins their pictures by stream copy and their take sounds, and mixes, masters and delivers the film as one (`scene_parts`: no layer pass, the subtitles already burned); renders of mixed encoders render the film whole instead.
- Every picture encode, the subtitle burn of a delivered file included, uses the same codec arguments, so the parts join.
- The job's `result.scene_renders` lists them, `reused` or made, and the made ones retire like any export.
- An upscale, the zip and several versions render whole.

## Edit assembly

- `project-fs/edit-assembly.ts` runs the render stages, each a file in `project-fs/assembly/`: items, joining, layers, mix, delivery, stems. It cuts any edit: `{shot}`, `{take}` or `{shot, take}` (`findTake`) with `in_s`/`out_s`, `gain_db`, `mute`; `{image, duration_s}`; `{title, subtitle?, duration_s}` (white on black).
- `dissolve_s` joins an item to the one before (shorter than both; an item longer than its two dissolves).
- Item edges are rounded from film time; each item renders exactly its frames and 2000 audio samples a frame at 48 kHz; dissolves render separately; pieces join without re-encoding.
- An item encoded the same way before (same arguments, input file versions and staged title text or LUT) is read from `data/cache/pieces/` (`cachedPiece`, `project-fs/piece-cache.ts`).
- Sound never starts or stops mid-waveform: a take's sound (and speech trimmed with it) rises and falls over `EDGE_FADE_S` at each cut and before a freeze, except where the next item plays on from the same sample of the same take, and every cue's fades are at least that long.
- Cues are mixed at 48 kHz, each starting on a whole millisecond, on as few full-length lanes as they fit (`laneSounds`: cues of one kind and ducking that do not overlap share one, each padded only to where the next starts).
- A picture off by more than a frame and a half fails.
- Without `cut`, `assemble` takes `edit`, `speech` (current speech from each shot's first frame), `music` (`{path, gain_db?, start_s?, duck?}`), `subtitles` (burned shot dialogue), `scene_id`, `allow_partial` (else missing shots fail the default film).

## Looking and listening

- Free helpers: `export_srt`, `extract_frame`, `extract_audio`, `probe_media`, `contact_sheet` (2–8 frames as the nearest-square grid at `CONTACT_SHEET_EDGE`, max `CONTACT_SHEET_MAX_EDGE`; `timestamp_s` one native frame; `scene` + `kind` lays out a scene's storyboards or `SCENE_SHEET_TAKE_POINTS` of each take; `videos` lays out those points of each listed video (`generateVideosSheet`); `images` lays out listed stills one cell each (`generateImagesSheet`); `save: true` keeps a JPEG in `.valryn/previews/`).
- Frame times use the video stream's length.
- `preview_scene` (current takes and speech, slates and silence for gaps) and `preview_speech_on_take` write disposable low-resolution files to `.valryn/previews/`.
- `snap_corners` (`media/surface.ts`, writes only a disposable preview): a photo's labelled pixel grid, or rough corners fitted to edges.
- Each side samples `SAMPLES` points between its rough corners (its ends left out), takes the nearest brightness step across it within `reach_px` that has at least `NEAR_SHARE` of the strongest one's contrast, keeps the samples whose step turns the way most do, fits a line through them (total least squares, outliers dropped), and is `fitted` when `MIN_INLIERS` of its samples sit within `INLIER_PX` at `MIN_CONTRAST`; otherwise it keeps its rough line.
- Corners are where adjacent sides meet, so a rounded or covered corner is still found; `inset_px` moves each side inward first.
- `check_sound` (`project-fs/sound-check.ts`, `media/clicks.ts`, read-only) scans an export's sound track for clicks (a second difference that stands out from 1 to 12 ms on both sides, per channel, streamed) and names the items and cues there, `edge` within 60 ms of one's start, end or freeze; it also lists unmuted effects sound under narration or music, freezes, and the timeline facts of `project-fs/sound-timeline.ts`: `voice_overlaps` (narration and dialogue cues and unmuted takes that are heard to speak, or untranscribed on the dialogue bus, each narrowed to its heard segments through `in_s`, `speed` and `freeze_s`; pairs sharing at least `VOICE_OVERLAP_MIN_S`, merged within 0.3 s) `without_music` (gaps between music cues of at least `music_gap_s`, default `MUSIC_GAP_DEFAULT_S`), `narration_without_music` (a music gap in which narration plays from its first cue to its last for at least `NARRATION_WITHOUT_MUSIC_S`) and `music_reused` (two music cues of one file sharing at least `MUSIC_REUSE_MIN_S` of it).

## Drafts and notes

- Drafts (`project-fs/drafts.ts`, `ops/drafts.ts`): a cut's render records where it placed each item (`settings.placed` in the export's sidecar, beside `edit`), so `export_moment` gives the item and the second of its file behind any second of the film; a film without it is read on the cut as it is now (`approximate`).
- A share copy uses the film it was made from.
- `review-notes.json` (`reviewNotesSchema`) holds the notes, each with that item, so `list_review_notes` finds it in the cut now by item id, else by the same second of the same file.
- Changes go one at a time per project; a file that cannot be read is refused, never overwritten.

## QA bundles

- QA (`src/server/project-fs/qa.ts`, guide topic `qa`):
  - `qa_bundle` writes a fresh `.valryn/qa/<time>/` (`manifest.json`, `index.md`, `items/`, `watch/`) and nothing else, hard-linking each watch part and item clip an earlier bundle made from the same export (path, size and modification time) covers (`earlierEncodes`), then removes the bundles it supersedes: all but the newest `QA_KEEP_BUNDLES` and those modified in the last `QA_KEEP_RECENT_MS` (`pruneBundles`, listed in `removed_bundles`; a folder that cannot be removed is left for the next bundle).
  - The export (`export`; for a `scene` or `shots` scope the newest scene render holding every scoped item, current ones first; else the newest `.mp4` in `exports/`; `exportBesideCut`, which `check_sound` shares; a scene render is read from its film start, `offset_s`, stale when its whole key no longer matches, and `export.scene_render` names its scenes and stretch), and unless `watch: false` its stretch from the scope's first item to its last re-encoded small (`watch/part-NN.mp4`: H.264 at most 540 on the shorter side at about 900 kbps, AAC 96 kbps) in equal parts of at most `watch_part_s` (`watchSpans`, default `QA_DEFAULT_WATCH_PART_S`), stale when `cut.json`, a picture item's file, a cue, a layer clip or the subtitles is newer or its length differs from the cut by over 0.1 s.
  - Per picture item in scope (`scene` or `shots`), the `resolveCut` item with its edit, measured sound, current take, shot intent, storyboards and cast favorites, a grid of up to `QA_GRID_MAX_FRAMES` frames `QA_GRID_COLUMNS` across at `fps_grid` (`gridOffsets`, mapped into the take by `sourceTime` through `in_s`, `speed` and `freeze_s`; a title or still is gridded from the export), labelled with film time, in and out frames, and the export stretch re-encoded as a clip (`clips`).
  - Each take's and cue's sidecar transcript as heard (never transcribed here).
  - Cue endings (`cueEnding`: `own`, `faded` or `cut`, and `stopped_by`).
  - Layer clips past the film or longer than their file.
  - `layers_over_motion`, layer clips over a main-track item that is a composition render.
  - `layer_slivers` (`layerSlivers`), a layer clip ending 1 to `QA_SLIVER_FRAMES` film frames short of a picture cut, the next clip on its track or the film's end, or starting that late after a cut (`kind: "gap"`), or running that far past a picture cut (`pictureCuts`) or starting that early before one (`kind: "spill"`), also in `get_cut`.
  - Per item under a layer clip, `layers_over` and `export_grid_path` (the grid from the export).
  - `voice_overlaps`, `without_music`, `narration_without_music` and `music_reused` as `check_sound` gives them.
  - Compositions whose files changed since their newest render (`compositionRenders`; by the hashes the render recorded, `renderIsStale`, and by save time only for a render that recorded none), with `scanComposition` problems.
  - `picture`, measured on the grid frames (`pictureOf`): items whose mean luma is under `QA_DARK_LUMA` (`dark`), a file placed more than once (`repeated`), and two different files whose middle frames' 256-bit difference hashes differ in at most `QA_SIMILAR_BITS` (`similar`; flat and dark frames have no fingerprint), listed and never judged (`flags.dark_items`, `repeated_media`, `similar_items`).
- `sync` is the cut's `syncReport` (`flags.cuts_off_voice`, `flags.subtitle_sync`).
- Every `*_path`/`*_paths` value is checked and any missing listed in `missing_paths`.
- A frame, grid or clip FFmpeg cannot make is recorded on its item as `frame_errors` (path, message) and in `flags.frame_errors`, and the bundle is still written.
