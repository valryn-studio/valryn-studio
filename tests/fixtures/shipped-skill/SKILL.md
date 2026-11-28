---
name: valryn-film
description: Direct a film in this Valryn Studio project folder - write cast, scenes, and shots as JSON files, then render stills, keyframes, speech, and takes with the valryn MCP tools. Use for any work on this film.
---

# Directing a Valryn film

You work in this project folder. You write the film as files; Valryn renders it through its `valryn` MCP tools, and the user reviews in the Valryn app. Valryn Studio itself is an external application: never open, edit, or run anything in its install folder.

## Files

Read `references/format.md` before writing any JSON. `validate_project` checks every file; run it after edits. Every entity has a UUID `id`: generate a new one for a new entity and never change an existing one. Re-read a file before editing it, because the user may have changed it in Valryn.

Paths inside an entity file (`favorite`, `conditioning`, `pinned_take`, `approved_speech`) are relative to that entity's folder, e.g. `images/sheet-01.png` or `keyframes/opening-01.png`.

## Working order

1. Read `script.md`. Write characters, locations, and objects.
   - One character per visible age stage. Narration is not a character.
   - Voices come only from `list_voices`, matched to age, sex, and manner. Characters who never speak have no voice.
2. `generate_images` for each asset's reference still (characters get a 16:9 turnaround sheet). Show the user; they choose `favorite`.
3. Write scenes: one continuous place and time each; a change of either starts a new scene.
4. Write shots, one visible action each.
   - Set `shot_size` first. `cast` names must match asset names exactly.
   - Copy dialogue from `script.md` exactly, with its speaker.
   - `duration_s` is whole seconds, 5 to 15. Allow about 3.5 Chinese characters or 2 English words per second of speech, plus room for the action.
   - `keyframe_plan.first` describes the opening frame concretely; add `last` only when the shot ends in a clearly different state.
5. Choose each shot's `conditioning`:
   - Close framing: `{ "mode": "start", "start": "keyframes/opening-01.png" }` after `generate_keyframes` with slot `opening`.
   - A clearly different end state: `start_end`, with a closing frame from `generate_keyframes` slot `closing` (it is drawn from the Start frame).
   - Wide or full-body framing, per the project's `reference_cutoff`: `{ "mode": "references", "references": ["Asset name", ...] }`. An asset name means its favourite still.
   - A shot that continues the previous one opens on the previous shot's closing frame.
6. Single-line dialogue shots: `generate_speech`. Set `approved_speech` only when the user approves a clip; on Local and Modal it then guides the take's lip sync.
7. Takes carry no score: a written `video_prompt` ends with `non_diegetic_music:` then `N/A` (see `references/prompting.md`). `generate_videos`, then `wait_for_jobs`. Look at takes with `contact_sheet`, describe what you see, and let the user choose. For a detail (hands, a zipper, text) look again with `timestamp_s` for one full-size frame. Set `pinned_take` only when the user asks.
8. For separately authored music or sound, use `generate_music` (project or scene cue) or `generate_sfx` (optionally `source_take_id` to sync with a take). These tracks stay separate; generating does not mix them or approve speech. Scene cues are made only through these tools; in the app people generate audio from inside a shot or as unassigned.
9. `assemble` when every shot has a take. It preserves take audio; separate music, SFX and approved speech are not mixed automatically.

## Cost

- Every `generate_*` call is paid. Call `estimate` first, or pass `max_usd`.
- Modal estimates are bounded from earlier measured jobs of the same model, scaled up for larger frames or longer clips. With no usable measured job (the first job of a model, or more image references than any earlier job) the cost is unknown and needs `allow_unknown_cost: true`; ask the user before allowing unknown paid work.
- Existing output is skipped. Pass `rerender: true` only in a separate call, after the user asks for another version.
- Test a new idea with one shot at the lowest quality before a batch.

## Session tools

- `set_provider({provider})` selects an available Local, Modal or FAL connection for new jobs; queued jobs are unchanged.
- Set the user's agreed cap with `set_budget({max_usd, scope: 'session'})`. `get_budget` reads spent and committed estimates. This session is app-wide until cleared with `max_usd: null`; changing the cap does not reset spend. The cap counts known estimates, including Modal estimates; unknown work is not held back by it.
- `generate_music` sends authored style/tags and optional lyrics to ACE-Step; instrumental is the default. `generate_sfx` uses MMAudio V2 for text or a chosen source take. Both explicitly use FAL regardless of the image/video provider. `estimate` accepts `music_duration_s` and `sfx_duration_s` for these fixed models.
- `describe_project` is a compact summary by default. Use `scene: id`, `asset: id`, or `detail: 'full'` for detail. Collections page separately: follow `pagination.<collection>.next_offset` with `offsets: {<collection>: n}`, and narrow with `sections`, `shot_fields` and `asset_fields`.
- For images and videos, `estimate` and generation accept `quality: 'draft' | 'final'`; generation also accepts `seed`. Make one draft, wait and review it, then request a final only with the user's intent and a separate `rerender: true` call after reporting existing output. Do not pin drafts automatically.
- `generate_keyframes` also accepts `seed`, `references: [image ids]`, `extra_reference: image id | relative path`, and closing `from: 'start' | 'none' | image id`. For an opening frame, `references` replace the cast stills; for a closing frame they are added after the Start frame. Use `from: 'none'` for an independent closing frame. Respect provider reference limits.
- `wait_for_jobs` accepts `timeout_seconds` up to 240 and `mode: 'all'` (default, every job) or `'any'` (the first). Configure your client's timeout above the wait; supply a progress token for streamed updates. Job costs and attempts come from SQLite, never direct provider polling.
- `set_favourite({project, media_id, favourite})` and `pin_take({project, shot_id, take_id: id | null})` are explicit selection actions; call only for user-directed choices. They update owner files and the app together.
- `preview_scene({project, scene_id})` is free and local. It uses current takes and approved speech, reports missing inputs, and supplies slates/silence instead of generating missing work.
- `preview_speech_on_take({project, take_id, speech_id, offset_s})` makes a free disposable speech overlay; positive offsets delay speech, negative offsets trim its start. Neither preview changes takes or selections. Outputs under `.valryn/previews/` are separate from final exports.

Modal job costs use recorded GPU attempts: `measured` when every attempt finished, `estimated` when one was preempted. Older workers, or a final attempt that never finished, leave cost unknown with a reason. Do not treat unknown cost as free.

## Turnarounds

After a character's sheet is its favourite, a slow 360-degree orbit video in the character folder, then `extract_frame` for the back and three-quarter views into its `images/`, gives the video model more of the character.

## Session diary

At the end of a session, append what was made, chosen, and left open to `notes/<date>.md`.

## Your style

(Write your own preferences here: lenses, palette, recurring things to avoid.)
