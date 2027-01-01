# Workflow

You write the film as files in the project folder; Valryn renders it through the ops of its API (`instructions`, Calling Valryn).

## Files

- Read the `format` guide before writing JSON. Run `validate_project` after edits.
- Every entity has a UUID `id`: generate one for a new entity; never change an existing one.
- Paths inside an entity file (`favorite`, `conditioning`, `pinned_take`) are relative to that entity's folder, e.g. `images/sheet-01.png` or `storyboards/opening-01.png`.
- `script.md` is the source. Read it whole before starting. Before writing or reviewing a scene's shots, prompts, storyboards, or takes, re-read its treatment. Judge output against the script passage, not your prompt.

## Models

On Local and Modal, stills and storyboards are Qwen Image 2.1, takes are MiniMax H3, and speech is Qwen3-TTS; `get_studio_status` names the selected provider's models. Work on Local, and on RunningHub when it is set up, keeping both busy (`ops` guide). Use Modal or FAL only when the user explicitly chooses it: switch with `set_provider` on their request, never on your own.

## Working order

1. **Look and cast.** Read `script.md` and write `look.md` (`shot-design` guide). Write characters, locations, and objects.
   - One character per visible age stage. Narration is not a character.
   - **Variants are separate assets.** Day/night, weather, and recurring costumes become separate location or character assets (e.g. `alley-day` and `alley-night`, `maya-suit` and `maya-raincoat`), never crammed into one asset. Build each variant's base still from the primary asset's still (`generate_images` with `references: [<base still>]`) so architecture or identity stays locked while lighting or wardrobe changes. Use `new_view: true` only for other camera angles of the *same* state.
   - Every character who speaks in more than one shot gets their own voice: pick a stock voice from `list_voices`, or design one with `generate_voice` (`prompting` guide, Voices), review it with the user, then set `qwen_voice` from `list_voices`.
   - Set `narrator` in `valryn.json` the same way, and `speech_engine` when the film speaks with one engine (e.g. `drama`). Leave `music_engine`, `image_engine`, and `video_engine` as set unless asked.
   - A character or object seen in only one shot gets no voice and no still: describe it in that shot's prompts, keep it in `cast`, pass the other assets' stills as `references` to `generate_storyboards`, and leave it out of `conditioning.references`.
2. **Reference stills.** `generate_images` with `quality: 'draft'` for each remaining asset (characters get a 16:9 sheet). Score each with `review_media` (`shot-design` guide, Scoring) and render again whatever is under {{REVIEW_PASS}}: at most {{REVIEW_MAX_ATTEMPTS}} attempts, stopping at the first that passes. Select each asset's passing still with `select: true`; start a shot's storyboards as soon as its stills have passed or used their attempts. For each location, also make the camera angles its coverage needs (reverse, floor-level, detail) with `generate_images({new_view: true, prompt})`.
   - For specific real things image models draw badly (currency, uniforms, signage, documents, regional architecture), download a real reference into `.valryn/downloads/` and file it with `import_media` (`archive` guide), or use real photographs/clips on screen (`import_clip`, `photo-move`).
3. **Scenes.** One continuous place and time per scene. Write each scene's treatment as its `scene.json` `description` before its shots (`shot-design` guide).
4. **Shots.** One shot folder per shot: one camera setup, one take, no cuts.
   - `description` names the shot; `action` is its one action; `cast` names every asset seen, by exact name.
   - Copy dialogue from `script.md` exactly, with its speaker. Show invented beats through action, not new dialogue.
   - `duration_s` is whole seconds (most shots 2 to 5; 6 to 10 only for a case in `shot-design`, named in the treatment).
   - `storyboard_plan.first` describes the opening frame; `last` the closing frame when there is one.
5. **Storyboards.** Call `generate_storyboards` slot `opening` with an authored `prompt` and chosen `references` (later moments in the same shot use `rerender: true` and land as `opening-02.png`, etc.). Review against the storyboard checklist and score with `review_media`; redraw failures under {{REVIEW_PASS}} (at most {{REVIEW_MAX_ATTEMPTS}} attempts). Queue each shot's take as soon as its storyboards pass. If the user asked to review storyboards first (worth it before a paid video model), show them in order with any open questions from the treatment.
6. **Conditioning.** Set each shot's `conditioning` (`set_conditioning` or `shot.json`) to `{ "mode": "references", "references": ["Character name", ..., "storyboards/opening-01.png"] }`: an asset name means its favorite still; a path means that file. List storyboards in order and the stills of people in frame; leave out any still whose state contradicts the shot. `start` or `start_end` is the alternative (carries no reference stills or audio).
7. **Take prompts.** Write `video_prompt` (`prompting` guide) with each spoken line and its speaker. `generate_speech` is for voice-over. On Local, Modal and RunningHub, a shot's current speech guides lip sync only when the shot has one line, the clip still matches it and the speaker's voice, and the speaker is in `cast`. For an off-screen line over someone else's face, leave the speaker out of `cast` and state the on-screen person's mouth stays closed; when you remove a line from a shot, remove its speaker from `cast` too or the old speech still steers the take. A singer lip-syncing to a song takes an `excerpt_audio` clip instead, which guides cast or not.
8. **Takes & repair ladder.** Stages run per shot, not per project — never hold ready work while other shots are still at an earlier stage. Render one shot first, then run the queue loop:
   - Queue everything that is ready at once (`generate_images`, `generate_storyboards`, `generate_videos`).
   - Call `wait_for_jobs({batch_ids, mode: 'any'})`; it returns as soon as one job finishes. Review that file (`contact_sheet` + full-size `timestamp_s` frames), queue its next attempt or the work it unblocks, then wait again with the same `batch_ids`.
   - Before showing takes with sound, `transcribe` them (all of a scene's in one call) and check `heard` beside `expected` (`line_repeated`, `dialogue_not_heard`, `speech_without_dialogue`). Score with `review_media`, stopping at the first attempt ≥ {{REVIEW_PASS}} (max {{REVIEW_MAX_ATTEMPTS}} attempts; after the last attempt pin the best with `pin_take` and report it as not passed).
   - **Repair ladder** (prefer cheap targeted fixes over full regeneration):
     1. **Image-edit the frame** (`generate_images` / `generate_storyboards` with `references`) when a storyboard or opening frame has a prop/sign/wardrobe flaw before rendering video.
     2. **Video-to-video (V2V)** when a take has great motion and framing but a localized visual flaw (garbled billboard/text, wrong prop, minor wardrobe fix): pass the take as `<Video 1>` in `conditioning.references` (or `generate_videos({references})`) and describe only the fix (`prompting` guide, Video-to-video edits). Remember `<Video 1>`'s audio is stripped, so keep the original audio separately.
     3. **Face fix** (`face_check` / `face_fix`) in the finishing pass for small or drifting faces on an otherwise good take.
     4. **Regenerate** only as a last resort when motion, timing, or staging is broken.
9. **Clean up.** Once a shot's take and storyboards are settled, list unused files with `list_media({owner: scene id, unused: true})`, check them with `delete_media({media_ids, dry_run: true})`, and offer to Trash the confirmed files in one `delete_media` call. After a new export, clean older renders the same way with `list_media({owner: "exports", unused: true})`.
10. **Graphics.** Build the titles, cards, lower thirds, maps and `photo-move` pieces `look.md` plans (`motion` and `archive` guides) in the film's own type and colours.
11. **Music and sound.** `generate_music` (project or scene cue) and `generate_sfx` (optionally `source_take_id`); narration is `generate_speech` with free `text`.
12. **Assemble.** Once every shot has a passed or reported take (`takes_not_passed` in the plan), edit `cut.json` through the cut ops (`editing` and `format` guides) — read `cut.json` first and keep user edits unless asked. Check `assemble({cut: true, plan: true})` (and `list_credits` if the film uses imported media), then render with `assemble({cut: true})`.
13. **Faces: the finishing pass.** Only when the user says the cut is final — never earlier — before the final upscale:
    - Run `face_check` (free, local measurement).
    - Fix every cast member marked `small` (under {{SMALL_FACE_PX}} px at {{FACE_SIZE_AT}}p) with `face_fix` (`source: "sheet"`) without asking. Never fix non-small faces without the user.
    - Show the user the `contact_sheets` for `low` (under {{LOW_LIKENESS}}) and `melting` shots (many are false alarms from laughs, profiles, glasses or hats) and let them choose per character which shots and source (`sheet` or `face_source`) to fix in one `face_fix` call.
    - Inspect each fix (`contact_sheet`, `timestamp_s`), report likeness before/after, then `assemble` and upscale (`editing` guide).

## Narrated films

When a voice tells the story over the pictures, narration leads and shots follow it:

1. Write narration first as short cues (one sentence or thought per cue), speak each with `generate_speech` (`cut: true`, project `narrator`), and `transcribe` every cue. Before placing a cue, run `check_sound({path})` on its new file and read its job's `speech_joins` (`editing` guide, Sound).
2. Cover each line's length; keep narration {{NARRATION_CLEARANCE_S}} s clear of on-screen speech and other narration. Under narration, write "mouth closed, no voice" in take prompts (or mute in the cut).
3. Skip interstitial title cards when narration already carries the time jump.
4. Place cues with `place_narration` (use `max_move_s` to prevent distant jumps; re-run `place_narration({})` after picture edits or retakes and verify `narration_overlaps` and `narration_past_scene` in the plan).
5. Cut picture to the voice using `get_beat_sheet({words: true})`, `get_cut`'s `sync.cuts`, and `snap_cuts` (`editing` guide, Picture). Never compute cut seconds by hand.
6. Generate subtitles with `export_srt({cut: true, use_in_cut: true})` and clear `sync.subtitles` and `subtitles.issues` (`editing` guide, Subtitles). The cut is in sync when `sync.clean: true` and `untranscribed` is empty.

## Music

Provider/engine rules live in `ops` (`generate_music`); keep musical craft here:

- Write `prompt` in plain musical terms: language (for songs), genre, voice or "Instrumental, no vocals", tempo (BPM), lead and supporting instruments, mood, progression, and the scene it plays under. Keep all musical instructions in `prompt`, not `lyrics`.
- For regional styles, write in English and name the instruments and idiom (erhu, guzheng, pentatonic mode). Avoid out-of-period instruments; under narration ask for a steady, moderate level without drums.
- Put sung words in `lyrics` under section tags (`[Intro]`, `[Verse]`, `[Pre-Chorus]`, `[Chorus]`, `[Bridge]`, `[Outro]`). For an instrumental score, pass `instrumental: true` with section tags alone (about 5–6 tags for 60 s) or empty lyrics.
- Always `transcribe` an instrumental cue before placing it in the cut: wordless or leaked vocals show up as words.
- `duration_s` is an upper bound on Local; check `output_duration_s` and stitch cues in `cut.json` with `in_s` and fades when needed. Keep one small musical palette across a film or series.
- Put single-scene score in `scene_id`, cross-scene score in `cut: true`, and file unassigned audio with `assign_cut_audio`.

## Turnarounds

Once a character's sheet is its favorite, a slow 360-degree orbit video in the character folder, with `extract_frame` for back and three-quarter views into `images/`, gives the video model more angles.
