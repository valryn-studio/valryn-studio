# Generation

What each generation op makes, from which inputs, and where it lands. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Calls

- A shot is named by its id or its folder (`findScannedShot` in `scan.ts`: `scenes/<scene>/shots/<shot>`, `<scene>/<shot>`, or the shot folder alone when unique) everywhere an op takes one: the generate calls, `shot_id` in `pin_take`, `set_conditioning`, `delete_shot` and `place_narration`, and a take item's `shot` in `insert_items` (`cutItemInputSchema`); cut.json keeps the id.
- Paid ops: `generate_images`, `generate_storyboards`, `generate_speech`, `generate_voice`, `generate_videos`, `generate_music`, `generate_sfx`.
- Each plans every item as queued, skipped, waiting or failed, prices the queued ones, and enqueues through `intake.ts`.
- Before anything is inserted, `src/server/models/required.ts` checks the weights each built job's graph names (a Qwen3-TTS node stands for its folder, and the folders loaded beside it come too) against its connection: a local models folder, else what the running ComfyUI's `/models/<folder>` lists (which also reaches a ComfyUI on another machine and its `extra_model_paths.yaml`), else the Modal Volume's CPU probe.
- A measured absence refuses the whole call with 409 and `data.missing_models`; an unmeasured connection is left to dispatch preflight.
- `remove_background` checks its BiRefNet file the same way; upscaling needs no weights.
- FAL work needs no weights.
- - Existing output and queued work are skipped; `rerender: true` renders again beside output and `queue_behind: true` queues behind work still queued (the agent only as a separate call; the app with each click), so a retried call never pays twice.
- One generation call runs per project at a time, so the same call sent twice at once plans the second after the first has queued and skips its work.
- `max_usd` refuses the whole call over its estimate.
- - A given prompt is sent byte-for-byte; without one Valryn drafts it (reference sheet, storyboard plan, shot composer) and returns it.
- - `seed`; `quality: draft | final` renders at that preset (`src/media/dims.ts`) without changing project defaults; drafts carry `settings.render_preset: 'draft'` and never pin.

## Video quality

- - Video tiers (`VIDEO_QUALITIES`: 480p, 768p, 1088p, 1080p) are the project's and sent as `video_quality` on every provider.
- MiniMax H3 renders `H3_VIDEO_QUALITIES`: 480p, 768p and, on our own ComfyUI (Local, Modal, RunningHub), 1088p (1920×1088, about 2 MP).
- FAL's H3 renders only `FAL_H3_VIDEO_QUALITIES` (`480P`/`768P`; its 2K and 4K are upscales and not offered).
- A tier H3 does not render on the provider is refused in the plan and at intake, never rendered at another size; larger H3 delivery is an upscale.
- A FAL plugin maps each tier to what it sends (Seedance 2.5: 480p, 720p, 1080p).
- A workflow endpoint that takes no seed records none.

## Stills

- Stills go to the asset's `images/`.
- Characters get a 16:9 sheet (a front head close-up across the left half, full-body front and back in the right half); objects a single view on a plain backdrop; locations keep their environment.
- `reference_prompt` replaces the drafted prompt.
- `generate_images` `references` sends project images in order.
- A whole-asset reference sends the favorite still, else the newest.

## Storyboards

- Storyboards go to `storyboards/` at `STORYBOARD_IMAGE_QUALITY` (or `resolution`).
- An opening frame uses the cast's favorite stills (refused without one) or `references`; a closing frame is drawn from `conditioning.start` (or `from`), with `references` added after it; `extra_reference` is appended last.
- Over-limit references are refused, never trimmed.

## Takes

- Takes go to `takes/`, rendered with the shot's conditioning through `enqueueShotVideo`.
- Without conditioning, from the cast's favorite stills (or the prompt alone with `generator: frames`); a missing file reports the shot as waiting.
- `references` mixes asset names, an asset's still by path, and other files; assets named are cast; frames are written only for Frames shots, and a frame given to a References shot is sent first as a reference.
- Labels: asset stills as `<Subject N>`/`<Picture N>`, then files, in listed order.
- A take is its shot's whole seconds: H3 renders on its 17k+5 grid and the worker cuts the MP4 back (near-lossless) before landing.
- Takes are 2–15 s; FAL H3 starts at 5 s and refuses shorter.
- Drafted H3 prompts include `non_diegetic_music` (English, `N/A` unless authored) and `overall_soundscape`.
- Music is generated separately.

## Speech-guided takes

- On Local, Modal and RunningHub the shot's current speech guides the take (same shot, matching line and voice, measured, one take; an excerpt, `prompt_mode: excerpt`, needs no match) and lengthens it to the speech plus `GUIDE_SPEECH_ROOM_S`, never shortening; FAL renders without it, with a note.

## What a job records

- Jobs store prompt, conditioning, settings, routing and reference fingerprints; a missing, changed or unreadable reference fails the job; each file is hashed once per dispatch, streamed.
- Graphs are built and validated before enqueue.
- Image variants reseed; video variants reseed noise only.
- Reference labels and slots are deterministic.
