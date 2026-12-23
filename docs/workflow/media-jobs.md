# Media jobs

Work on media a project already has. Index: [WORKFLOW.md](../../WORKFLOW.md).

## How they run

- Utility jobs run in `src/server/queue/media-jobs.ts`:
  - Cancellation aborts child processes and FAL waits.
  - FAL request ids are recorded before completion.
  - A wait or download that drops after FAL accepted the request keeps the job running, and recovery collects it (also after a restart) rather than paying again.
- Local ComfyUI jobs go through the worker's `comfy` hook (upload, preflight, record prompt id, copy outputs before landing); one interrupted by a restart fails and is queued again by hand.
- Utility weights are the `editor`, `detail` and `enhance` packs in `config/models.json`; they stage on Modal like any pack, but the utility jobs run their graphs on Local's ComfyUI only, since this runner has no durable Modal path yet.
- A missing weight refuses at preflight.

## Transcripts

- `transcribe` (free, `audio_transcribe`): what is said in takes, audio files or exports (`findHeardMedia`: the finished mix too; an export's sidecar gets role `export` and no `check`), one job per file, queued by `enqueueTranscribe`; a finished take with sound or speech clip is queued the same way as it lands (`queue/auto-transcribe.ts`, from `finishJob`; skipped without Whisper; speech in its `language_code` as Whisper's code, a take detected), so the agent's later call finds it `exists` or joins it (`already_queued`).
- A forced `language` is answered only by a transcript heard in it (`heardInLanguage`): an open job joins only a request for the same language or none, and a transcript heard in another is recognized again.
- ComfyUI has no speech-to-text node, so it runs whisper.cpp's `whisper-cli` on this machine whatever provider is selected (`media/whisper.ts`: the CUDA build when it is installed and `VALRYN_WHISPER` names no program, `whisperGpuBinary`, and the CPU build when it fails, for the rest of the process; Whisper large-v3-turbo with Silero voice-activity detection, 16 kHz mono from FFmpeg; whisper.cpp transcribes the stretches of voice joined and maps only its segment bounds back, coarsely, so `vadClock` reads the stretches whisper-cli logs (`vad_segment_info`, printed without `-np`) and maps every token onto the file's clock, and a segment is bounded by its mapped words; `transcribe` lane, $0 measured).
- The executable resolves like FFmpeg: `VALRYN_WHISPER` as given, `<installRoot>/packs/whisper/`, then `PATH`; the weights are read from `packs/whisper/models/` or `VALRYN_WHISPER_MODELS`.
- A call that would queue is refused first when any of it is missing (`assertHostPackInstalled`, 409 with `missing_models` naming the Whisper transcripts pack).
- The job makes no media: the transcript (`transcriptSchema` in `format.ts`: text, language, has_speech, timed segments, non_speech_notes, provider, model) is written into the source's own sidecar, one being written for an imported file, and the job's `output_path` is the source.
- A file with a transcript is not transcribed again, by the op (`exists`) or by a job that finds one when it starts.
- `list_media` shows `transcript`; the job's `result.transcript` and the op add `check` for a shot's take or speech (`shotLineCheck` in `project-fs/transcripts.ts`, `checkLine` in `media/transcript.ts`): the shot's dialogue against the heard text as units (words; Chinese and Japanese characters) after NFKC, lower case and punctuation removal, by exact occurrence count and longest common subsequence, and for Chinese `matches_by_sound` on toneless pinyin (`pinyin-pro`, read per run of characters).
- Segments holding one of Whisper's stock phrases over silence (`STOCK_PHRASES`) are listed as `stock_phrases` and left out of the comparison and of `speech_without_dialogue`.
- `line_end_s` is the end of the first heard segment by which every written unit has been heard in order (`null` until then), and `speech_after_line` says a segment starts after it. whisper.cpp writes its full JSON (`-ojf`, which turns token timestamps on), and each segment keeps `confidence`, the mean probability of its word tokens (control tokens left out), and `words` (`tokenWords`: a word from a token starting with a space, or a Chinese or Japanese token, to the next; marks and broken UTF-8 pieces held with the word before; times kept inside the mapped segment; notes such as `[Music]` dropped by `buildTranscript`).
- A transcript so mapped carries `words_on_file_clock`; older ones ran early (up to seconds after a cut-out pause), so `heardSegments` drops their words and they are timed by segment.
- `transcribe({word_times: true})` queues a file whose transcript lacks mapped words again (`hasWordTimes`; the job's `word_times` param makes it recognize again instead of reading the sidecar) and returns each segment's `words`; without it op and job results report `word_times` and leave the words in the sidecar.
- It reports and never gates, scores or edits anything.

## Voice clean-up

- `enhance_voice` (free) queues an `audio_enhance` job on Local's connection, whatever provider is selected; Modal and FAL do not run it ($0 measured).
- The clean voice is AuK base, Tencent Hunyuan's speech model, at the settings of the AuK repository's ComfyUI template `comfyui/workflows/auk.json` (`graphs/auk.ts`: 32 steps, CFG 2, seed 42, Prompt Enhancer off, the cookbook's "enhance speech" instruction, `cpu_offload` on so it fits a 16 GB card).
- On this computer it runs as one process per job (`media/auk.ts`, `scripts/auk-enhance.py`: AuK's own models and sampling, fed as its node feeds them and giving the same sound, turned down as a whole when it peaks above -0.5 dBFS).
- The Qwen encoder, then the DiT and VAE, load straight to the GPU one after the other rather than both into RAM, so it needs about 9.5 GB of VRAM and 6 GB of RAM, most of that the encoder's files as they are read, and all of it goes when it exits; ComfyUI is first asked to free its memory.
- It runs on `VALRYN_AUK_PYTHON`, else the Python beside the connection's models folder (the portable build's `python_embeded`, `.venv` or `venv`), when the connection's address is this computer and that Python has AuK installed.
- Otherwise the job sends `buildAukEnhanceGraph` to the connection's ComfyUI through the official ComfyUI-AuK nodes, which keep the model until ComfyUI restarts; weights are named by absolute path under the connection's models folder `auk/`, else relative to `AUK_HOME`.
- AuK holds source and output in one 30 s sequence, so the job (`queue/media/voice.ts`) decodes the source to 48 kHz mono in `.valryn/enhance/<job>/`, cuts it into pieces of at most `AUK_PIECE_MAX_S` (14 s) in the middle of its pauses (`planPieces`, FFmpeg `silencedetect` at -35 dB for 0.2 s; a stretch that long with no pause is cut at the limit), enhances each (AuK answers at 24 kHz), brings each back to its exact length at 48 kHz and joins them, so the clean voice is as long as its source, sample for sample; the pieces are removed when the job ends.
- AuK regenerates the voice rather than filtering it, so it does not line up with its source; the effects are the source less DeepFilterNet 3's voice, which does (`writeEffectsLocally`, `media/deep-filter.ts`: the `deep-filter` executable on this machine's CPU; `VALRYN_DEEP_FILTER` as given, `<installRoot>/bundled/deep-filter/`, then PATH).
- A call that would queue is refused first when the DeepFilterNet clean-up pack is missing (`assertHostPackInstalled`) or Local is measured to lack the AuK voice enhance pack's weights (`assertWeightsPresent`), each 409 with `missing_models`.
- It lands as `clean-NN.wav` (`prompt_mode: enhance_voice`, settings `engine: auk`, the instruction, `pieces`) plus `effects-NN.wav` (`separate_effects`) in the owner folder's `audio/` (`cut/audio/`, else `unassigned/audio/`).
- A source with a clean version is not made again; one missing its effects gets them synchronously from DeepFilterNet.

## Excerpts

- `excerpt_audio` (free) cuts a stretch of a project audio file or take into a shot's `audio/` in the call itself (`project-fs/excerpt.ts`; FFmpeg, never queued): `speech-NN.wav`, 48 kHz PCM, role `speech`, `prompt_mode: excerpt`, `parent` the source, `settings` `in_s`/`out_s` on the source's clock snapped to `FILM_FPS` and the measured `duration_s`.
- `cue` (+ `item`, default the shot's item) takes the cue's file (its `voice` version) under the item's film stretch, refused when the item runs outside the cue.
- It becomes current speech by being newest; a favorite still wins, and the result says so.
- `speechMatchesShot` accepts an excerpt as it is.

## Background removal

- `remove_background` (paid, `video_matte`): BiRefNet to a transparent VP9 WebM in the source shot's `takes/` (else `unassigned/videos/`) with `prompt_mode: remove_bg`.
- Local: `buildBiRefNetMatteGraph` (`graphs/birefnet.ts`) saves the matte as PNG frames and FFmpeg `alphamerge`s it with the source, sound as Opus.
- FAL: `fal-ai/birefnet/v2/video`, billed per compute second, so unknown cost.
- Not on Modal yet: the utility runner has no durable Modal path.
- A source with a cutout is not cut again.
- `use_cutout`: for an item, the cutout goes on the overlay track over its stretch (refused where overlay is taken) and the item shows `backdrop` (`{color}`, default black, or `{image}`) in place of its picture; for a layer clip, its path becomes the cutout.
- `update_item({backdrop: null})` restores the take.

## Upscaling

- `upscale` (job, `video_upscale`, `local` lane, free): an upscaled copy of a take or video beside it (`prompt_mode: upscale`, used only once pinned), its sound copied back.
- `upscale_film` upscales each take of the cut that is smaller than the target, before its grade, keeps it beside its source as a reusable upscale take, then renders the cut from those at the target (titles scaled with lanczos; sidecar `stages` and `upscale`).
  - `zip: true` writes the Export zip with that picture.
  - `plan: true` returns each target's frame.
- Targets are `UPSCALE_TARGETS` in the project's aspect.
- The upscaler (`UPSCALERS`, `src/providers/fixtures.ts`) is Topaz Proteus (`media/topaz.ts`: `tvai_up` `prob-4` with the Topaz app's own settings, through the installed app's ffmpeg and the user's licence) or RTX Video Super Resolution (`comfy/graphs/rtx_vsr.ts`, from the node's official example, ULTRA, to `rtxVsrSize`, on the Local connection).
- `detail` is `starlight` (Topaz Starlight, `STARLIGHT_MODEL`, through the app's neuroserver) or `seedvr2`, and runs first, at the source's size; SeedVR2 7B runs at the segment's own size (`comfy/graphs/seedvr2.ts`, the official SeedVR2 template flattened with the 7B int8 weights of the `detail` pack, padded by `detailPadding` with mirrored frames, chunked in 21-frame latents), then the upscaler.
- Each upscale chooses its own `upscaler` and `detail` (Export asks for both); omitted, they are `auto` and no detail (`chooseUpscale`, `ops/media.ts`); there is no studio default.
- `auto` resolves once, at enqueue, to Proteus when Topaz's ffmpeg and Proteus are present, else RTX VSR.
- The op refuses a missing Topaz, RTX node (`ComfyClient.hasNode`) or SeedVR2 weights; a queued job runs only the upscaler it names and never falls back.
- Each segment is upscaled to cover the frame and fitted to it; a source already covering it is only scaled (`needsUpscale`); nothing else is laid on the picture.
- Request, routing `model_id` (the upscaler, or `seedvr2-7b-int8` with detail) and sidecar record `upscaler` and `detail`; an existing upscale counts only when its sidecar has the same upscaler and detail.
- Segments (`planSegments`) cover every frame once, end on cuts within reach, are at most `segmentMaxFrames` (96, fewer when output frame and lead-in would pass `SEGMENT_MAX_BYTES`), and carry up to `LEAD_IN_FRAMES` (12) frames of the segment before when they meet mid-shot (`leadInFrames`), trimmed after, so no seam shows.
- They run one at a time and are kept in `.valryn/upscale/<key>-<segment limit>/` (a cut's key is its rendered picture's content and settings), so a re-queued upscale, or the film and zip of one cut, continues; a video's folder goes once its upscale lands, a cut's once a later cut's upscale lands.

## Topaz

- Topaz has no server, so no connection: `get_topaz_status` (`topazStatus`) reads whether its ffmpeg is installed, Proteus (`prob-4.json`) is in its models folder, the app is open (Windows task list; the app need not be open, and holds GPU memory while it is) and the last test.
- `test_topaz` (`testTopaz`) upscales a quarter second of `testsrc2` (768x432 to 1536x864) with the upscale's Proteus filter into a temporary file it removes and records `passed`/`failed`, the time and Topaz's error (licence lines dropped) in the `topaz_test` setting; refused (409) while a `local`-lane job runs.
- `get_upscaler_status` (`upscalerStatus`) adds what `auto` picks now, the RTX node on the Local connection (`null` when ComfyUI is not set up or not answering) and the SeedVR2 weights missing from its models folder.
- Settings › Providers shows the RTX node and SeedVR2 weights under ComfyUI options, and Topaz with what `auto` picks now and a Test button under On this computer.

## Face check and face fix

- Faces, the finishing pass (`face_check`, `face_fix`; guide `workflow` step 13): measurement and pixels in `scripts/faces.py`, decisions in `media/faces.ts` (its canonical thresholds fill the guide).
- Both run on this computer whatever provider is selected, $0 measured, through `enqueueFaceCheck`/`enqueueFaceFix` (`queue/media/faces.ts`).
- The script runs as its own process (`media/face-tools.ts`) on `VALRYN_FACES_PYTHON`, else the Python beside Local's models folder (`python_embeded`, `.venv`, `venv`) when it has numpy, OpenCV and onnxruntime; nothing is installed into it.
- Its models are the Face finishing host pack (`faces`: InsightFace buffalo_l's RetinaFace, ArcFace and 106-point landmarks, inswapper_128 and CodeFormer as ONNX in `packs/faces/models/`; non-commercial licences).
- They run on the GPU when the pack's GPU runtime is installed: `runFaceTool` names its folder in `VALRYN_FACES_GPU_LIB` and the script puts it first on its path, so the Python's own onnxruntime is shadowed, not replaced; otherwise on the CPU, with the same results.
- It is not a ComfyUI graph: no official template does this.
- `face_check` (`faces` lane) measures each take of the cut (or the named shots' takes) every `stride` frames: every face's box, detector score, yaw and ArcFace likeness to each cast member's sheet face (their favorite still, `sheetFace`) and `face_source` image; measurements are kept in `.valryn/faces/measure/` by take, references and stride.
- `analyzeTake` links faces into tracks by overlap and gives each track to the likeliest cast member by mean likeness to the sheet face (`IDENTIFY_MIN`, one track per member at a time; never position or size), with a shot's candidates limited to its `cast.characters` when that lists any and `characters` was not named, then reports face size and `small` (`SMALL_FACE_PX` at `FACE_SIZE_AT`), likeness mean and worst over frames not skipped (`PROFILE_YAW`, `COVERED_SCORE`), melting (`MELT_DROP` under the median of 3 neighbours each side) and `low` (`LOW_LIKENESS`).
- The report and one contact sheet per flagged character are written to `.valryn/faces/check-<job>/`.
- `face_fix` (`local` lane, routed to Local's connection) fixes one cast member in a shot's current take:
  - The take measured every frame as `face_check` measures it (its kept measurement reused) finds them and their size.
  - A small face's take is first upscaled 2x by `buildRtxVsrGraph` on Local ComfyUI.
  - The script finds the target in each original frame by likeness to its references (or, where too small to read, by staying on its track), smooths its five points and box over each stretch it is seen, held within `max_drift` pixels of the detected ones (`STEADY.points`), and swaps the face at those points in the work frame (inswapper_128 with the source image's ArcFace embedding through the model's embedding map, `CODEFORMER_MIX` of CodeFormer, or the call's `codeformer_mix`, at `CODEFORMER_WEIGHT` mixed over it), brings it back to the take's size and pastes only the face's area onto the original frame, so every other face is the original's.
  - It then moves the face's colour toward the original's (both averaged over time) and blends its detail with its neighbours' warped by optical flow (`STEADY`), and measures original against that result (likeness to the source, the face found, mouth landmarks, yaw, every bystander's likeness to themselves).
- `compositePlan` applies the never-worse gate (`GATE`: per frame, interpolated, eroded, kept stretches under `min_run` dropped, and smoothed) and the paste-back ellipse (`PASTE`, around the fixed face, held when it is missed); the script takes only that ellipse, weighted, from the swapped frames and every other pixel from the original, and copies the original's sound.
- The fix lands in the shot's `takes/` (`prompt_mode: face_fix`, `parent` the original, settings with likeness before and after, the mix used, the gate's `kept_pct` and its `toggles`) and is pinned when `pin` (the default), unless the call's `min_kept_pct` is above the gate's kept share or its `max_toggles` is below the gate's switches, when it lands unpinned with `unpinned_reason`; `currentTake` never picks a face fix by being newest.
- A take already fixed for that character (down its chain of fixes, or an unpinned fix of it beside it) answers `exists`; `rerender` fixes again from the take before that fix, only when it is current.

## Continuing a shot

- `continue_shot`: a new shot after the take's shot in its scene, description marked continued, same duration and cast; the take's last frame lands in its `storyboards/` as `opening-NN.png` (`parent` the take) and becomes conditioning `start`.
- Nothing renders.
