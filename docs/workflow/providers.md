# Providers, models and plugins

Which model renders what, where, and how its weights arrive.

## Built-in models

| Process | Local | Modal | RunningHub | FAL.AI |
|---|---|---|---|---|
| Stills | Qwen Image 2.1 (ComfyUI) | same | same | GPT Image 2.6 |
| Video | MiniMax H3 (ComfyUI): text, image, reference; 480p, 768p or 1088p | same | same | none built in: a workflow plugin, MiniMax H3 (480p, 768p) among them |
| Speech | Qwen3-TTS 1.7B (ComfyUI); `engine: "breeze"` Breeze TTS 2; `engine: "drama"` Fish Audio Drama 3 | same | same | Qwen3-TTS 1.7B, no Breeze or Drama 3 |
| Music | ACE Music v1 Flash (ComfyUI); `engine: "yue2"` YuE2 3B | ACE Music v1 Flash; `engine: "yue2"` YuE2 3B with lyrics, its instrumental refused | refused | Lyria 3.5, no engine |
| SFX: text / for a take | Hunyuan Video Foley (ComfyUI) | same | refused | MMAudio V2 / Hunyuan Video Foley |
| Cutout | BiRefNet (ComfyUI) | refused | refused | BiRefNet |
| Clean voice | AuK (own process, or ComfyUI) + DeepFilterNet effects (host) | Local | Local | Local |
| Upscale | Topaz Proteus (host Topaz app) or RTX Video Super Resolution, optionally after Topaz Starlight 2.6 (host) or SeedVR2 7B (Local ComfyUI) detail | Local | Local | Local |
| Transcribe, motion, export | Whisper, HyperFrames, FFmpeg (host) | Local | Local | Local |
| Face check / face fix | InsightFace buffalo_l / inswapper_128 + CodeFormer (host, `scripts/faces.py`); RTX VSR 2x (Local ComfyUI) for a small face | Local | Local | Local |

## Choosing

- The provider is app-wide and applies to newly queued work; a call may name another. A project's default models are in its `valryn.json` and Settings › Project.
- A choice the provider cannot render is refused by name, the project's own included, never dropped or replaced: FAL has no Turbo, ACE, YuE2, Breeze or Drama 3.
- `turbo: false` renders full steps whatever the project says. A workflow plugin ignores the project's Turbo.
- Connection tests are free and never start a GPU.

## Graphs

- Use ComfyUI's official workflow whenever one exists, altered as little as possible: its model, nodes, sampler and steps. Templates are vendored unmodified in `workflow/`. A deviation stays only with its reason in its builder, and goes when a test no longer supports it.
- Local, Modal and RunningHub run the same graphs. Attention is set by a node in the graph (`comfy/attention.ts`), so the flags ComfyUI started with do not matter.
- Turbo is each template's own Turbo, priced from its own runs. Qwen Image runs at 40 steps, H3 at 20.
- Qwen Image's prompt enhancer is neither run nor installed: no LLM inside Valryn.
- Reference limits: H3 takes 9 images, 3 videos and 3 audio, 12 files in all; Qwen Image 10 images. Frame modes disable multishot.

## FAL.AI

- A video call names a workflow plugin or is refused.
- MiniMax H3 stays there as the `minimax-h3` plugin, for published work; Local, Modal and RunningHub render it for development. Its 2K and 4K are upscales of a 768p render, so they are left out.
- Seedance is not offered: 2.6 and Flash both refused a realistic start frame as possibly showing real people (2026-12-24).
- Unsupported conditioning, or a reference missing at upload, is refused before submission.
- An endpoint that rewrites prompts has that turned off in its plugin. Any expanded prompt FAL returns is kept in the sidecar.

## Modal

- A CPU service submits, reports, cancels, returns output and lists the Volume; renders are durable GPU calls. `*.modal.run` addresses are only ever Modal connections.
- A submit whose answer is lost is looked up by job id and adopted. Only a job Modal never recorded fails.
- Output that cannot be fetched keeps the job running and is fetched again; it is released only once the file and sidecar exist here.
- Everything is on the one `valryn-studio` Volume: weights, and under `.valryn/` the boot record, the Hugging Face cache and unreleased outputs.

## RunningHub

- Jobs run on its 24 GB tier. RunningHub hosts the weights, so they are not checked here, and a missing one fails the task unbilled.
- A task cannot be looked up by our id. So the job is marked running just before its submit, and a submit whose answer is lost fails with a note to check runninghub.ai, never sent twice.
- A submit refused because the plan's slots are busy waits and tries again. An accepted task is recovered after a restart, and a file that cannot be fetched is fetched again.
- Music, sound effects and cutouts are refused there.

## Speech

- A voice is stock (`config/voices.json`) or a project voice: a sample and its transcript. A character speaks in its own voice and is refused without one; a line with no character uses the project's narrator.
- `voice_id` is a hash of the sample and transcript, so the same voice speaks through any engine. A changed sample refuses dispatch.
- Breeze TTS 2 is licensed for research and non-commercial use only. Drama 3 is under the Fish Audio Community License.
- Drama 3 designs no voice: design one with Qwen3-TTS or Breeze and Drama 3 speaks it. Its directions (`[sighs]`, `<whisper>…</whisper>`) are part of the line and sent as written. It samples at Fish Audio's own defaults.
- FAL does not price cloning, so a voice's first line there has an unknown cost.

## Music and sound effects

- Generated sound is MP3 at 320k, so audio-capable language models can listen to it as it is. Clean voices, excerpts and stems are 48 kHz WAV.
- Words with `instrumental` are refused. FAL takes no separate lyrics: Lyria reads them from the prompt.
- A YuE2 instrumental is two prompts in one job (the planner, then the music from its score with the vocal notes moved to instruments). Modal runs one durable call per job, so it is refused there; ACE's instrumental is one prompt and runs anywhere ACE does.
- A track lands in its shot or scene, in `cut/audio/` with `cut: true`, else in `unassigned/audio/`. Nothing is mixed until it is laid on the cut.

## Weights

- `config/models.json` lists the weights in packs, installed outside the render queue (`ops/models.ts`).
- Local: one file at a time, resuming part files, each verified by hash. A stalled transfer fails and keeps its part. One server per data folder drains installs, on a lease like the queue's.
- Modal: staging runs on Modal's CPU for an unknown cost, so it needs `allow_unknown_cost`.
- A pack lists the custom nodes its graphs need. A cloud ComfyUI is offered a pack only when its image pins all of them, so a new cloud provider answers from its own pins and no pack names a provider.

## Host packs

- Host packs are what Valryn runs itself on this computer whatever the provider: Whisper, DeepFilterNet, Face finishing and the bundled ComfyUI. No connection is measured against them, and Modal never stages them.
- Work that needs a missing one is refused before queueing. A GPU speed-up build is offered only on a machine with that GPU and is never required.
- Archives and executables are pinned by sha256 and discarded when it differs. Python packages go into the pack's own folder, never into the Python that runs them.

## The bundled ComfyUI

- For a machine without its own: ComfyUI's portable build and pinned custom nodes, in `packs/comfyui/`. A folder Valryn did not put there is the user's and is never overwritten.
- It starts only when asked. Stop ends only the process Valryn started, checked by its pid and by its program, since Windows reuses pids.

## Workflow plugins

- A plugin is one JSON file that renders takes or stills with another model: in `config/workflows/`, shipped with the install, or `data/workflows/`, personal and ignored by git. How to write one: [PLUGINS.md](../PLUGINS.md).
- An invalid or duplicate file is listed with its reason and never used.
- What a plugin cannot take is refused: one that does not send `reference_videos` refuses video references, and one that does not send `reference_audio` refuses audio references and guide speech. A FAL plugin names the most references it takes.
- A job keeps its own copy of the body or graph it was queued with.
