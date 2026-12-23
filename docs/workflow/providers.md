# Providers, models and plugins

Which model renders what, where, and how its weights arrive. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Built-in models

| Process | Local | Modal | RunningHub | FAL.AI |
|---|---|---|---|---|
| Stills | Qwen Image 2.1 (ComfyUI) | same | same | GPT Image 2.6 |
| Video | MiniMax H3 (ComfyUI): text, image, reference; 480p, 768p or 1088p | same | same | MiniMax H3, 480p or 768p |
| Speech | Qwen3-TTS 1.7B (ComfyUI); `engine: "breeze"` Breeze TTS 2; `engine: "drama"` Fish Audio Drama 3 | same | same | Qwen3-TTS 1.7B, no Breeze or Drama 3 |
| Music | ACE Music v1 Flash (ComfyUI); `engine: "yue2"` YuE2 3B | ACE Music v1 Flash; `engine: "yue2"` YuE2 3B with lyrics, its instrumental refused | refused | Lyria 3.5, no engine |
| SFX: text / for a take | Hunyuan Video Foley (ComfyUI) | same | refused | MMAudio V2 / Hunyuan Video Foley |
| Cutout | BiRefNet (ComfyUI) | refused | refused | BiRefNet |
| Clean voice | AuK (own process, or ComfyUI) + DeepFilterNet effects (host) | Local | Local | Local |
| Upscale | Topaz Proteus (host Topaz app) or RTX Video Super Resolution, optionally after Topaz Starlight 2.6 (host) or SeedVR2 7B (Local ComfyUI) detail | Local | Local | Local |
| Transcribe, motion, export | Whisper, HyperFrames, FFmpeg (host) | Local | Local | Local |
| Face check / face fix | InsightFace buffalo_l / inswapper_128 + CodeFormer (host, `scripts/faces.py`); RTX VSR 2x (Local ComfyUI) for a small face | Local | Local | Local |

## Choosing

- A project's default built-in models are in `valryn.json`: `music_engine` (`ace` or `yue2`), `image_engine` (`qwen` or `qwen-turbo`), `video_engine` (`h3` or `h3-turbo`), each the first when omitted; Settings › Project writes them, and choosing the first removes the key.
- A call that sends no `engine` or `turbo` renders the project's; `turbo: false` renders full steps whatever the project says; a workflow plugin ignores the project's Turbo.
- On FAL, which renders neither Turbo build nor ACE or YuE2, a project's choice is refused by name (like `speech_engine`), never dropped.
- The Create bar's model menu starts on the project's models and always sends the one it shows.
- The provider is app-wide and applies to newly queued work.
- Connection tests are free and never start GPUs.
- A `*.modal.run` address is only a Modal connection; Modal credentials go only there.

## Graphs

- Use ComfyUI's official workflow whenever one exists, altered as little as possible.
- Each built-in graph is built from its official template (`comfyui_workflow_templates`, vendored unmodified in `workflow/` and refreshed when ComfyUI updates them); a deviation stays only with its reason written in its builder and is dropped when a test no longer supports it.
- Prefer the official template's model, nodes, sampler and steps over a custom choice.
- Local, Modal and RunningHub render H3 as ComfyUI's official templates (`workflow/`): int8 convrot VAE, 20 steps (Qwen Image at 40).
- Every ComfyUI graph carries comfy-kitchen attention as a core `ModelAttentionBackend` node after each model loader (`src/server/comfy/attention.ts`), so the three run one graph whatever flags their ComfyUI started with.
- Turbo (`turbo` on the generate and estimate ops, the Turbo entries in the Create bar's model menu; refused on FAL and with a plugin) is each template's own Turbo: H3 Frames loads lightx2v's fl2v LoRA at 8 steps, References Comfy-Org's ref2v LoRA at 4, and Qwen Image swaps in the Turbo int8 checkpoint on its fixed 8-step schedule.
- Turbo jobs route as `MiniMax-H3-Turbo` and `qwen-image-2.1-turbo`, priced from their own runs, and the sidecar records `turbo`.
- The Qwen Image templates' Qwen 3.5 prompt enhancer is neither run nor installed (no LLM inside Valryn).
- Qwen Image prompts name references `<imageN>`.
- Reference limits: H3 Ref2VA 9 images, 3 videos, 3 audio, 12 files; Qwen Image 10 images.
- Frame modes disable multishot.

## FAL.AI

- FAL refuses unsupported conditioning before submission and a reference missing at upload.
- Zero-reference stills use text-to-image, referenced stills edit.
- Text-to-video disables prompt expansion; for the others FAL's expanded prompt is kept in the sidecar.

## Modal

- Modal: the CPU `job-control` service submits, reports status, cancels, returns output, releases, and lists the Volume, spawning durable `services.run_job` GPU calls.
- Staged input is capped at 256 MiB and streamed from disk as base64.
- A submit whose answer is lost is looked up by job id: a recorded call is adopted and collected, and only a job Modal never recorded (404) fails.
- Output is released only after the local file and sidecar exist; output that cannot be fetched keeps the job running and is fetched again on the next tick.
- A graph ComfyUI refuses fails the job with ComfyUI's own reason, per node.
- Everything Valryn keeps on Modal is on the one `valryn-studio` Volume: weights, and under `.valryn/` the boot record, the Hugging Face cache (`hf/`) and job outputs until released (`jobs/`).

## RunningHub

- RunningHub (`src/server/runninghub/`): the same TypeScript graphs as Local and Modal, run on RunningHub's 24 GB tier (`RUNNINGHUB_INSTANCE`).
- Settings hold `runninghub_api_key` (secret), and optionally `runninghub_workflow_id` (the workflow every task names; the graph sent replaces it; default `RUNNINGHUB_CARRIER_WORKFLOW_ID`) and `runninghub_credit_usd` (default `RUNNINGHUB_CREDIT_USD`, the Basic plan's price).
- Before a task, `prepareRunningHubGraph` places comfy-kitchen attention as Local and Modal do, and renames each loader's file to the name its upload returned (an upload is reused for an hour).
- The job is marked running just before its submit, its task id recorded once accepted, so a restart mid-submit fails it rather than sending it twice.
- A submit refused because every slot of the plan is busy waits `RUNNINGHUB_FULL_WAIT_MS` and tries again; a submit whose answer is lost fails the job with a note to check runninghub.ai, never sent twice, since a task cannot be looked up by our id.
- An accepted task's id is the job's `remote_id`; its status is read every `RUNNINGHUB_POLL_MS` and recovered after a restart; a cancel is sent to it.
- A finished task's files are fetched from RunningHub's CDN (public links, no credentials); a file that cannot be fetched keeps the job running and is fetched again.
- Weights are not checked: RunningHub hosts them, and a missing one fails the task unbilled.
- Speech runs there on flybirdxx's Qwen3-TTS nodes, or saganaki22's Breeze TTS 2 nodes, both of which RunningHub hosts; music, sound and cutouts are refused (`RUNNINGHUB_REFUSAL`).
- The connection test reads the account's credits, which runs nothing.

## Speech

- Speech is Qwen3-TTS everywhere:
  - flybirdxx's ComfyUI-Qwen-TTS on Local, Modal and RunningHub.
  - `qwen-3-tts` on FAL, cloning into a speaker embedding cached in `data/cache/voice-embeddings/` by sample fingerprint and transcript.
  - FAL does not price the clone, so a line in a voice not yet cloned there costs an unknown amount (null, needing `allow_unknown_cost`).
- A voice is stock (`{stock: id}`, the install's `voices/`, from `config/voices.json` via `npm run design:voices`) or a project voice (`{reference_audio, reference_text}`).
- A character speaks in its `qwen_voice` (refused without one); a line with no character in `valryn.json` `narrator`.
- `generate_voice` reads its language's fixed passage, or optional `text`, into `voices/`; `count` up to 4 seeds; the description is a note, never sent when cloning.
- `voice_id` is `stock:<id>` or `qwen:` plus a hash of sample and transcript.
- A changed sample refuses dispatch.
- `engine: "breeze"` on `generate_speech` or `generate_voice` speaks or designs with Breeze TTS 2 (saganaki22's ComfyUI-Breeze-TTS-2, `src/server/comfy/graphs/breeze_tts.ts`, the int8 hybrid build in `models/breezetts2/`, the Breeze TTS 2 pack) on the selected provider, any ComfyUI one (Local, Modal, RunningHub); FAL refuses it.
- It clones from the same sample and transcript, so `voice_id` does not change; the job's `model_id` is `breeze-tts-2`.
- Its weights are for research and non-commercial use only.
- `engine: "drama"` on `generate_speech` speaks with Fish Audio Drama 3 on any ComfyUI provider; FAL refuses it.
- Local runs the W4A8 build (PedroMarinhoDev's ComfyUI-Drama3, `src/server/comfy/graphs/drama3_w4a8_tts.ts`, the `drama-local` pack); Modal and RunningHub run Fish Audio's official FP8 checkpoint (RunningHub's ComfyUI-RH-Drama-3, `src/server/comfy/graphs/drama3_tts.ts`, `models/TTS/drama-3/`, the `drama` pack on Modal).
- It clones from the same sample and transcript, so `voice_id` does not change; the job's `model_id` is `fish-drama-3`.
- It designs no voice, so `generate_voice` refuses it: a voice is designed with Qwen3-TTS or Breeze TTS 2 and Drama 3 then speaks its lines.
- The line is sent as written, Drama 3's directions and cues (`[sighs]`, `<whisper>...</whisper>`) included; the nodes speak untagged text as speaker 0, the one reference.
- Sampling is Fish Audio's Space default everywhere: temperature 1.0, top_p 0.9 and no top_k cap (0 on Local; 4096 on Modal and RunningHub, whose node refuses 0), at most 1024 frames per chunk on Modal and RunningHub.
- On Modal's 96 GB GPU the whole model stays in VRAM and its experts run on the node's Triton FP8 kernels; on Local the node keeps the experts (17 GiB) in system RAM, not pinned.
- Its weights are under the Fish Audio Community License.

## Music and sound effects

- Every built-in ComfyUI audio graph (speech, music, sound effects) saves MP3 through `graphs/save-audio.ts` (core SaveAudioAdvanced at 320k), so audio-capable language models can listen to it as it is; ComfyUI's core savers offer no WAV.
- FAL music and sound effects are encoded to MP3 at the same bitrate (`run-fal.ts`).
- Clean voices, excerpts and stems stay 48 kHz WAV.
- Files made before this stay as they were.
- Music and SFX follow the provider (table).
- FAL: Foley's audio is trimmed to `duration_s`; Lyria gets the prompt alone, one price a piece.
- Local renders ACE Music v1 Flash by default on ComfyUI's own nodes (ComfyUI after 0.48.0; `graphs/ace_music_flash.ts`, its official template unchanged but for the MP3 saver: a planned YAML plan and ABC score feed the music, one seed throughout, 15 ab3 steps; an instrumental is the same one prompt with empty lyrics, which ACE reads as `[Instrumental]`).
- Modal renders it the same way, from the same graph (its `COMFY_COMMIT` is a ComfyUI with ACE's nodes), an instrumental included, since it is one prompt.
- A call's `engine` (`ace`, `yue2`), else the project's `music_engine` in `valryn.json`, else `ace`, fixes the model; FAL refuses a named engine, the project's included, rather than render Lyria in its place.
- Local and Modal run YuE2 on ComfyUI's own nodes (`graphs/yue2.ts`, ABC planning as its official template; an instrumental runs the planner alone, then the music from that score with its Vocal notes moved to Ins, `comfy/yue2-score.ts`, as YuE2's instrumental workflow does, and a restart between the two queues it again), and Local and Modal render sound effects with Hunyuan Video Foley, from a take or from the prompt alone, through phazei's ComfyUI-HunyuanVideo-Foley nodes (`graphs/hunyuan_foley.ts`, from the pack's example workflow: the fp8 model, 50 steps, CFG 4.5, euler, the take's own frame rate through `GetVideoComponents`, 1 to 60 s).
- A call is refused while the selected connection is measured to lack the Foley pack (`assertWeightsPresent`), and a job queued for MMAudio before Foley replaced it is refused at dispatch, never rendered with another model; its sound and Foley's for the same take are different work.
- On Modal a job is one durable call, so an instrumental, which is two prompts in one job, is refused there (`MODAL_INSTRUMENTAL_REFUSAL`).
- Music takes a style and lyrics, or section-tag-only lyrics, or none (FAL refuses lyrics: Lyria reads them from the prompt); words with `instrumental` are refused.
- A track lands in the shot it came from, else `unassigned/audio/`; `scene_id` files a scene cue, `cut: true` (music, free-text speech) files into `cut/audio/`, and `generate_sfx` takes `shot_id` and a source take.
- Generated sound is never mixed until laid on the cut.

## Weights

- `config/models.json` lists the weights in packs; `list_model_packs`, `install_model_packs`, `cancel_model_install` and `set_models_folder` (`ops/models.ts`) install them, outside the render queue.
- Local: Valryn fetches into the connection's `models_dir`, one weight at a time, resuming part files, verifying a file against its `sha256` and a folder's files against the hashes its pinned revision lists; a transfer that sends nothing for `DOWNLOAD_STALL_MS` fails and keeps its part file, and a cancel stops a transfer even when it reports no progress.
- One server drains installs per data folder (`models/installer.ts`, a lease like the queue's); only the holder requeues rows left running, as it takes the lease.
- Modal: `modal run --detach` stages on Modal.
- A pack lists the custom nodes its graphs load (`nodes`, GitHub `owner/name`), and a cloud ComfyUI runs it when its image pins every one (`connectionRunsPack` in `comfy/runtime.ts`; Modal's `*_NODE_REPO` in `modal/valryn_h3/config.py`, read by `modal_packs` too); a pack it lacks a node for is not offered and is refused when named.
- No pack names a provider, and only the host packs need this computer's CPU, so every GPU pack runs on Modal and a new cloud provider answers from its own pins.
  - Its CPU time is unknown before it runs, so the op needs `allow_unknown_cost` (the app sends it with the click) and records a cost event of unknown amount.
  - Rows close as the Volume reports each weight, and fail after `REMOTE_STAGING_TIMEOUT_S`.

## Host packs

- Host packs (`host_packs` and `host_models` in `config/models.json`: Whisper transcripts, DeepFilterNet clean-up, Face finishing and ComfyUI) are what Valryn runs itself on this computer whatever the provider: `audio_transcribe` is always routed here (`resolveOperationRouting`), and DeepFilterNet clean-up makes the effects track inside an `audio_enhance` job; neither has a FAL or Modal route, and a job of either type still in a database with FAL routing is failed with a message to queue it again, never sent (`refusedOnFal`, `queue/media-jobs.ts`).
- They are kept apart from `packs` and `models`, so no connection is measured against them and Modal never stages them.
- A host entry is a Hugging Face `file`.
  - A `binary`, one executable that is itself a GitHub release asset, pinned per `platform` with its sha256 and saved under `filename` (DeepFilterNet: Windows x64 and macOS arm64).
  - Or an `archive`: a GitHub release asset (`repo`, tag as `revision`, asset as `repo_path`) for one `platform`, fetched by `downloadArchiveEntry`, refused and discarded unless its sha256 is the pinned one, then unpacked (`models/unzip.ts`) to only the `files` it names, by base name, the executable last.
  - Or `pip`: pinned packages (`packages`, each `name==version`) that the Python a tool runs on (`python`: `faces`) installs with `pip install --no-deps --only-binary=:all: --target` into the entry's folder alone, never into that Python's own packages (`installPipEntry`, a marker naming the pins written last).
- An entry with `gpu` (`nvidia`, `hostGpu()` in `comfy/manifest.ts`: NVIDIA's driver library on the disk, or `VALRYN_HOST_GPU`) is a speed-up offered only on a machine with that GPU: `list_model_packs` shows it missing until installed, and `assertHostPackInstalled` never refuses for it (`isSpeedUp`).
- Whisper transcripts has whisper.cpp's CUDA build (`whisper-cli-cuda`, the same release's archive, into `packs/whisper/cuda/`); Face finishing has onnxruntime's CUDA build with NVIDIA's libraries (`face-gpu-runtime`, into `packs/faces/gpu/`).
- All install under the install folder (`hostRoot()` via `media/install-paths.ts`; `bundled/` and `packs/` are gitignored) through the same `model_downloads` queue and installer as a connection's weights, on a row whose `backend_id` is NULL.
- `list_model_packs` lists them after the connection's packs with `host: true` and reports `host_downloads`; `install_model_packs` queues a named host pack alone (no required pack comes with it, and a call naming only host packs needs no connection); `cancel_model_install({pack})` stops one.
- A pack with `on_request` (`comfyui`) is left out of `all: true`.
- Work that needs a host pack refuses before queueing through `assertHostPackInstalled` (`models/host.ts`), with `missing_models` as for a connection's weights and `backend_name` `This computer`.

## The bundled ComfyUI

- The bundled ComfyUI is the `comfyui` host pack, for a machine without a ComfyUI of its own: a `portable` entry (ComfyUI's portable 7z release asset, sha256-pinned, unpacked whole by Windows' bsdtar (`models/unpack.ts`) into a staging folder and moved into `packs/comfyui/` only once its key file, the embedded Python, is there; a folder already in the way is refused) and `node` entries (a custom node's GitHub zip at a pinned commit, `--strip-components 1` into the bundled `custom_nodes/<name>`, then each `pip` argument list run with the bundled Python from the node's folder, then a `.valryn-installed` marker naming the commit; a folder without the marker is the user's and is refused).
- `comfy/bundled.ts` runs it:
  - `start_comfyui` spawns the embedded Python detached on `127.0.0.1:8188` with `--windows-standalone-build --disable-auto-launch`, logging to `data/comfyui.log` and recording its pid in `data/comfyui.json`.
  - `get_comfyui_status` reads `not_installed`, `stopped`, `starting` (our process, not answering `/system_stats` yet), `running`, or `other` (something else answers on the port), plus the pack's install progress.
  - `stop_comfyui` ends only the recorded process tree (`taskkill /T /F`) and refuses `other`, and a recorded pid counts as ours only while that process runs the bundled Python, so one Windows gave to another program is never stopped.
  - `use_bundled_comfyui` sets the Local connection's URL and models folder to it.
- Nothing starts it automatically.
- Settings › Providers › Local › Bundled ComfyUI drives the four ops.

## Workflow plugins

- A plugin renders takes with a model other than H3 (`kind: video`), or stills with one other than the built-in ones (`kind: image`, ComfyUI only, `prompt`, `seed`, `width`, `height`, references; `generate_images` and `generate_storyboards` take `workflow`, and the Create bar's stills model menu, shown when a plugin exists, sends it; `GET /api/workflows?kind=image` lists them): one JSON file in `config/workflows/`, committed with the install, or in `data/workflows/`, this installation's personal plugins, which git ignores; both are validated by `src/server/workflows/plugins.ts` and an id may appear once across them.
- `config/workflows/` holds Seedance 2.5 (`fal`).
- Invalid or duplicate files are listed with their reason (`get_studio_status`) and never used.
- `fal` plugins give an endpoint and body per conditioning (`text`, `frames`, `references`), a quality-to-resolution map and a per-second price or `null`.
- A body value exactly `{{name}}` is filled (`prompt`, `seed`, `duration_s`, `resolution`, `aspect_ratio`, `start_frame`, `end_frame`, `reference_images`, `reference_audio`; `{{name|string}}` as text); unfilled values are omitted.
- `reference_audio` carries the shot's audio references and its guide speech; a plugin that does not send it refuses both, and video references are refused by every plugin.
- `comfyui` plugins are an unmodified API export plus the `[node, input]` each value fills (`prompt`, `seed`, optional `width`, `height`, `frames`, `fps`, `start_frame`, `end_frame` into LoadImage) and, optionally, `references` `{node, input_prefix, first_index, max}`: one LoadImage per image reference wired to `<input_prefix><first_index + n>`, which makes the plugin reference-only.
- They run on Local, or Modal or RunningHub when their image has the nodes.
- The routing snapshot records `workflow_id`; the job keeps its own copy of the body or graph.
- Anything the plugin cannot render is refused, never sent to the built-in model.
- Guide speech drives H3 only.
