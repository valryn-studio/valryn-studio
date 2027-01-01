# Editing the cut

The user edits `cut.json` in the Assembly view and you edit the same file through the cut ops. Read `format` for fields and `ops` for op rules; this is the editorial workflow.

## Rules of the cut

- Read first with `get_cut({project})` and pass its `base` with every edit. A 409 means the user edited the cut meanwhile — read again and reapply, never retry blindly.
- Each edit is one op and one `undo` step. Times are film seconds snapped to {{FILM_FPS}} fps. The picture track is magnetic: trims, deletes, and inserts ripple cues, layer clips, and subtitle lines after them.
- Log cut decisions in `notes/`.

## Picture

Use `split`, `trim`, `ripple_delete`, `insert_items`, `move_items`, `update_item`. Cut on action and breath; keep spoken lines whole. Dissolves (`dissolve_s`) mark passing time, not mid-scene joins. Set where an item starts and ends in its take with `trim` only (`update_item` changes sound, dissolve, and title). Use `update_item({speed, freeze_s})` to retime without regenerating (rewrite subtitles afterward; `separate_audio` refuses retimed items).

Under narration, cut to the voice rather than the clock:
- Read `get_beat_sheet({words: true})` and `get_cut`'s `sync.cuts` (`mid_sentence`, `off_beat` over {{BEAT_TOLERANCE_S}} s from a pause).
- To enforce cuts only after punctuation (`.` `,` `;` `:` `?` `!`, dash, ellipsis), set `"cuts_at": "punctuation"` in `valryn.json` (`not_at_punctuation`).
- Move cuts in one batch with `snap_cuts` (typically `offset_s: -0.15` just before a clause; `fit: "speed"` retimes instead of trimming; `ripple: false` leaves other cues in place). If `sync.without_word_times` is non-empty, run `transcribe({media, word_times: true})` first.

## Sound

Every clip is measured (EBU R128) and levelled to its bus ({{BUS_TARGETS}}), and the mix is brought to `set_mix({lufs})` ({{DELIVERY_TARGETS}}) under {{TRUE_PEAK_CEILING_DBTP}} dBTP.

- Do not chase levels with `gain_db` — use it only for artistic intent, or to make up `sound.short_by_db` when a clip hits the {{SPEECH_MAX_BOOST_DB}} dB speech lift ceiling. Silent/non-dialogue takes stay on the effects bus.
- For a noisy line, run `enhance_voice`, `transcribe` the clean file to verify the words survived, then set `voice: "clean"` (`update_item` / `update_cue`). Do not clean everything by default.
- **When a line does not fit, never trim the voice.** Move the next cue, lengthen the picture (`trim`, `freeze_s`), or have the line rewritten and spoken again. Shorten a voice cue only to end it in a pause, for example to use a line's first sentence. A fade does not hide a cut-off word, and `transcribe` can end a word up to half a second early, so judge a trim by the sound, not by word times. `update_cue` and `add_cue` return `warnings` and `get_cut` lists `issues` for a voice cut off: apply the `fix` (`cue_id`, `duration_s`), then make room for it. Where the speaker runs straight on, `fix` may take in more words: listen, or end in an earlier pause.
- **Clicks and pops**: run `check_sound({path})` on every new narration file before placing it, and `check_sound` again on the export (it also checks each voice's own file, where music cannot hide a break). Listen from the highest `stands_out` down: a voice's own pulses mostly read 1 to 3. A speech job's `speech_joins` with `broken: true`, or a position in `repeated_in_files`, is a decoder fault: generate the line again, or keep the reading with `repair_click({source, at_s})`, which writes a repaired copy beside it, then listen and swap the cue to the copy.
- For J/L cuts or split stems, use `separate_audio` (with `stems: true` after `enhance_voice` to separate dialogue and effects) and move/trim the resulting cue.
- Music sits {{MUSIC_UNDER_VOICE_LU}} LU under voice and ducks ~{{DUCK_DB}} dB ({{DUCK_TIMES}}). For narration-heavy films, lower the bed with `set_mix({buses: {music: -6}})` and check `loudness.buses` (`voice_to_music_lu`, `music_in_gaps_lufs`, `duck_db`) on the export.

## Grade & camera finish

Balance and match first, look last, so no cut jumps:

1. Run `measure_cut` and inspect flagged frames (colour casts, exposure jumps, dark night highlights, storyboard drift).
2. Fix uniform model drift once in the film grade (`set_grade` without `item_ids`).
3. Group shots by lighting setup (location + time of day across scenes), pick the cleanest reference shot, and apply small hand grades per group with `set_grade` + `item_ids` (tenths of a stop/unit; `match_clips` works only when a scene is one setup).
4. Re-check `measure_cut`, then apply the film's `look` / `.cube` `lut` from `look.md` gently (`preview_looks`, then `contact_sheet` on a render).
5. Apply a camera finish (`set_camera`) after the grade — one preset for the film (lower `strength` around 0.6 if grain gets busy on flat walls), per-item only for medium shifts (e.g. 16mm flashback). Inspect via `preview_cameras` or an export (the live player does not draw camera finishes).

When a retake becomes current, check `get_cut` for stale matched grades and unreviewed muted takes.

## Subtitles

- `transcribe` dialogue takes and narration first, snap picture cuts to voice, then run `export_srt({cut: true, use_in_cut: true})` (one card per sentence, ≤ {{LATIN_LINE_LETTERS}} Latin letters, never crossing a picture cut or ending on a function word).
- Fix line breaks or timing with `update_subtitle_line`, `split_subtitle`, `merge_subtitles`. Subtitle lines ripple with picture/cue edits automatically (`removed_subtitle_lines` lists deleted lines) — never shift lines by hand after an edit.
- Clear all `subtitles.issues` and `sync.subtitles` (`crosses_cut` over {{SUBTITLE_CROSS_S}} s, `dangling_word`, `mid_clause`) before export.
- Style with `set_subtitles({style})` (burned by default; `soft: true` adds a track). After a retake, `transcribe` it and run `retime_subtitles` (or re-run `export_srt` with `use_in_cut: true` if narration words changed). Keep trimmed/split narration cue text updated via `update_cue({text})`. Always send valid UTF-8.

## More than one language

Use `set_languages` (main language first), then per language generate narration, place it with `place_narration` (`language` on each cue), and run `export_srt({cut: true, use_in_cut: true, language})`. Music and effects without a `language` play in all versions. Mute on-camera dialogue items if replacing them with per-language dialogue cues. Keep burned-in text out of pictures/motion graphics when translating. Export with `assemble({cut: true, versions: 'separate'})` (safest for web uploads) or `'tracks'` (single multi-track MP4).

## Layers, cutouts & motion graphics

- Two tracks sit over the picture: `overlay` (cutouts, PiP, stills) and `graphics` on top (motion graphics, titles, logos), one clip at a time per track (`add_layer_clip`, `update_layer_clip`, `remove_layer_clip`). Transparent WebM/MOV/PNG preserves alpha; use `fit: "cover"` for full-frame aspect mismatches.
- **Frames**: every picture item sits on whole {{FILM_FPS}} fps frames (`start_s` to `start_s + duration_s` from `get_cut`). Align layer clips exactly to those edges; after `snap_cuts`, `trim`, or take swaps, clear any `layer_slivers` (1–6 frame gaps or spills) using each sliver's `fix` in `update_layer_clip`.
- **Cutouts**: `remove_background` → `use_cutout({item_id, backdrop})`.
- **Motion graphics**: see `motion` guide; render overlays with `render_motion({target: "overlay"})` and place with `add_layer_clip`.

## Review and finish

1. **Assembly**: `assemble({cut: true})` renders the whole film, reading unchanged shots from a cache. `transcribe` the export and run `qa_bundle` + `check_sound`; `qa_bundle({scene})` reviews one scene of it.
2. **User notes**: `list_review_notes({open: true})`. Read `follow_ups` too: the last one is what the user still wants. Make every free cut edit in one pass, list any retakes with their estimated cost for one yes, then mark each note `update_review_note({note_id, done: true, reply})` saying what changed, and export once after that. The user checks each fix beside the old film in Review and accepts it or sends it back; `accepted` and `follow_up` are their answer, so never send them unless the user tells you to.
3. **Shot-level vs. final-pass finishing**:
   - Do V2V repairs (`<Video 1>`), `enhance_voice`, `remove_background`, and `set_grade`/`set_camera` as needed while refining the cut.
   - Only once the user says the cut is final: run the face pass (`face_check` → `face_fix`, `workflow` step 13), check the dry-run plan with `assemble({cut: true, plan: true, target: "1080p"})` (review any `<720p` warnings, crop pixels, fps conversions, and upscale estimate), then deliver with `assemble({cut: true, target: "1080p"})` (or `1440p` / `2160p`; timings/engines in `ops`). Clips already at or above target pass through or scale down; clips below target are upscaled once (Proteus when Topaz is installed, else RTX VSR) and saved as reusable upscale takes; already-upscaled takes are never upscaled again.
4. **Hand-off & share copies**: `assemble({cut: true, zip: true})` exports stems for external editors. For upload-capped platforms, use `assemble({cut: true, delivery: {preset}})` ({{SHARE_PRESETS}}) or `delivery: {target_mb}` — check `share` in `assemble({cut: true, plan: true})` first, and upscale beforehand only if the share copy stays at 1080p.
