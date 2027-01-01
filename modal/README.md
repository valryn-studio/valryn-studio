# Valryn Studio — Modal container

Headless ComfyUI on a single **NVIDIA RTX PRO 6000 Blackwell (sm_120)**. Durable
Modal method calls own each generation from submission through output persistence;
ComfyUI is an internal localhost executor for that path.

```
services.run_job  Durable one-input-per-generation GPU method
job-control       CPU API: submit, status, cancel, output, release, Volume inventory
download-models   stage weights into the Volume (every pack; see below for one)
```

**The container builds no graphs.** Graph builders are TypeScript and there is
exactly one set of them, in `src/server/comfy/graphs/`. The durable method accepts
only the authenticated app's bounded graph envelope and validates every loader
against media staged in that same request.

Job IDs are canonical UUIDs and submissions are idempotent: repeating `POST
/jobs` returns the recorded Function call instead of purchasing duplicate work.
The CPU service reconciles its progress record with Modal's Function call state.
Infrastructure resumes increment a visible attempt counter. Uploads through the
JSON staging boundary are limited to 256 MiB total; larger media must use a
future direct-to-Volume staging path rather than expanding in API memory.

## Setup

```
install.bat            # environment
download-models.bat    # stage every pack Modal runs into the Volume
deploy.bat             # deploy to your own Modal workspace
```

### Staging one pack instead of all of them

Weights are grouped into capability packs in `config/models.json`, which is the
one record both installers read — this container reads that same file, added to
the staging image by `modal_app.py`. Only `references` is required (H3 References with the text encoder and both
VAEs; Frames is `video`, and its `turbo` brings it), and it is all a first
video needs:

```
modal run modal_app.py::download_models                      # every pack Modal runs
modal run modal_app.py::download_models --packs references   # the required pack
modal run modal_app.py::download_models --packs references,speech # and speech
```

A pack brings what it requires with it and `references` is always included, so
`--packs speech` stages `references` too rather than leaving a checkpoint on the
Volume that nothing can run. Staging is idempotent: a weight already there and
valid is skipped, so adding a pack later stages only what it adds. In the app,
`install_model_packs` starts this detached and `list_model_packs` reads back
what has landed; sizes come from `config/models.json`. Every pack stages:
a pack lists the custom nodes its graphs load (`nodes`), and `modal_packs`
leaves out, or refuses by name, only one whose nodes this image does not pin
(`*_NODE_REPO` in `valryn_h3/config.py`). Staging is Modal CPU time, billed by Modal.

ACE Music Flash (the default music) and YuE2 are ComfyUI's own nodes; the image's pinned `COMFY_COMMIT` has ACE's. The image also carries phazei's ComfyUI-HunyuanVideo-Foley, flybirdxx's ComfyUI-Qwen-TTS, saganaki22's ComfyUI-Breeze-TTS-2, RunningHub's ComfyUI-RH-Drama-3 and Tencent Hunyuan's ComfyUI-AuK (all pinned in `valryn_h3/config.py`, at the commits Local runs, but Drama 3's: Local runs its W4A8 build through another node), with Qwen-TTS's decoder patched as `config/models.json` says, with Foley's `diffusers`, `timm`, `omegaconf` and `loguru`, the official `qwen-tts` package, `transformers==4.57.3` (Breeze falls back on it, as on Local), and AuK's packages installed without its PyTorch pins. BiRefNet and SeedVR2 are ComfyUI's own nodes too. A YuE2 instrumental is refused on Modal: it is two prompts in one job, and a Modal job is one durable call. Weights sit in the folders their nodes read on the Volume (Foley's in `foley/`); beside the single files, `download-models` stages whole folders the nodes load: the two Qwen3-TTS models and the speech tokenizer under `qwen-tts/`, and Fish Audio's Drama 3 checkpoint (about 41.5 GB) under `TTS/drama-3/`, which the whole GPU holds, its experts on the node's Triton FP8 kernels. Staging downloads a folder to the container's disk before moving it onto the Volume, so Drama 3 needs that much free disk there. Foley's node fetches its SigLIP2 and CLAP encoders from Hugging Face on first use; the GPU containers keep the Hugging Face cache on the Volume (`.valryn/hf/`), so only the first Foley job pays GPU time to fetch them. Everything Valryn keeps on Modal is on that one Volume: the weights, and under `.valryn/` the boot record, that cache and each render's outputs (`jobs/`), which stay only until the app has its own copy.

Batch files are **pure ASCII**: `cmd.exe` reads them by byte offset, and `tests/prod_launch.test.ts` checks it.

### GPU

`VALRYN_MODAL_MAX_CONTAINERS` sets how many GPU containers run at once, one
render each (default 2). Keep it equal to Valryn's Modal concurrency in
Settings; deploy again after changing it.

`VALRYN_GPU` picks the GPU at deploy time: `RTX-PRO-6000` (default, sm_120) or
`B200` (sm_100). The image bakes the choice in, so the container refuses any
other GPU. ComfyUI runs with `--highvram`, so models stay on the card instead
of being kept in billed system RAM; comfy-kitchen attention (prebuilt by
ComfyUI's own requirements) is chosen by a node in every graph. It runs ComfyUI
0.50.0 (`COMFY_COMMIT` in `valryn_h3/config.py`), which need not match the bundled
Local install pinned in `config/models.json`. Each GPU attempt reports its
device name, and the app prices it at that GPU's Modal rate (`MODAL_GPU_RATES`
in `src/server/cost.ts`). Hopper is not offered: the NVFP4 text encoder needs
Blackwell FP4.

Keep the default. On the same benchmark suite (2026-09-29) the B200 was slower
than the RTX PRO 6000 at 2.06x the price: a 6.6 s 768p Ref2VA take took 266 vs
206 GPU seconds, $0.076 vs $0.031 per second of video, and a 2K storyboard
68 vs 54 seconds.

Other cost levers measured on the RTX PRO 6000 the same day, none adopted:
sampling is ~90% of a take (20 steps at ~10 s for 6.6 s at 768p); the
`fp8_scaled` Ref2VA checkpoint cost 7% more than `int8_convrot` (224 vs 210
GPU seconds); `TorchCompileModel` fails at sampling (`'torch.Stream' object
has no attribute 'cuda_stream'`) on ComfyUI 0.37 and 0.38; and ComfyUI 0.38.0
was no faster (218 s). These predate comfy-kitchen attention and the int8 video
VAE; re-measure before comparing.

```
set VALRYN_GPU=B200
deploy.bat
```

## Credentials

Two different Modal pairs, not interchangeable:

| Pair | Used for | Source |
|---|---|---|
| `ak-` / `as-` | `modal deploy`, the CLI and SDK | `~/.modal.toml` |
| `wk-` / `ws-` | HTTP requests to the control plane | `modal workspace proxy-tokens create` |
