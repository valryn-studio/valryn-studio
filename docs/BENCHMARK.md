# Benchmarks

Generation time per model and GPU. Every figure is labelled **measured** (a finished job's `exec_ms` in `data/valryn.db` or recorded API task timing), **documented** (stated in [README.md](../README.md) without a job behind it), or **estimated** (synthetic, derived below). Estimates are placeholders: replace a row with measured figures as soon as a real test on that card arrives, and delete the estimate.

`exec_ms` is wall time from dispatch to finish. On Modal and Beam it reflects server execution time (excluding cold boot / container provisioning); on Local it includes model loading when the previous job used another model, which is why the max column runs high.

## Test machines

| Machine | GPU | VRAM | System RAM / CPU | Source |
|---|---|---|---|---|
| Dev workstation | RTX 5080 | 16 GB | 32 GB RAM | Local ComfyUI 0.40.0 (bundled) |
| Modal | RTX PRO 6000 Blackwell Server Edition | 96 GB | Cloud managed | `modal/` app, pinned ComfyUI + custom nodes |
| Beam.Cloud | RTX 5090 | 32 GB | 16 GiB RAM, 1 vCPU (also tried 48 GiB, 2 vCPU) | Ubuntu 24.04, CUDA 13.0.2, PyTorch 2.13.0+cu130, `comfy-kitchen` sm_120 |

No job has run on a 12 GB card yet.

## Measured: RTX 5080, 16 GB (Local)

Seconds, median (min–max), n = finished jobs, 2026-10-02 to 2026-10-25.

### Video: MiniMax H3

Full 20 steps, Valryn's default for H3 (Turbo, on request, renders Frames at 8 steps and References at 4). Clip is the take's length on H3's frame grid.

| Generator | Frame | Clip | n | Median | Range |
|---|---|---|---|---|---|
| References (Ref2VA) | 768x1344 | 3 s | 34 | 166 | 148–304 |
| References | 768x1344 | 4.5 s | 43 | 255 | 233–295 |
| References | 768x1344 | 5 s | 17 | 316 | 296–357 |
| References | 768x1344 | 6.5 s | 4 | 431 | 404–467 |
| References | 1344x768 | 3 s | 12 | 161 | 139–191 |
| References | 1344x768 | 4.5 s | 43 | 262 | 236–750 |
| References | 1344x768 | 5 s | 30 | 313 | 283–366 |
| References | 1344x768 | 6.5 s | 22 | 444 | 395–1008 |
| References | 1344x768 | 8 s | 3 | 536 | 530–580 |
| References | 1344x768 | 11.5 s | 3 | 1038 | 1025–1047 |
| Frames (I2VA) | 768x1344 | 2.5 s | 3 | 112 | 107–132 |
| Frames | 768x1344 | 3 s | 37 | 148 | 143–191 |
| Frames | 768x1344 | 4.5 s | 25 | 234 | 230–297 |
| Frames | 768x1344 | 5 s | 11 | 282 | 272–331 |

Rule of thumb on this card: a 768p take costs about 60 s per second of clip.

> [!NOTE]
> On a 16 GB card, MiniMax H3's 27.6 GB pipeline exceeds physical VRAM. Windows WDDM spills ~12.7 GB into system RAM and streams weights across PCIe every step.

Takes render at H3's 480p, 768p or 1088p. One measured 1088p take on Modal (References, 1920x1088, 6 s, 20 steps) took 13.5 min end to end and cost $0.78, about three times a comparable 768p take ($0.25). Larger delivery is an upscale of the takes you keep with Topaz Proteus (documented: about 50 s for a 5 s 768x1344 take to 2160x3840).

### Stills, audio, editor

| Model | Job | n | Median | Range |
|---|---|---|---|---|
| Qwen Image 2.1 | 1920x1088 | 132 | 31 | 23–58 |
| Qwen Image 2.1 | 1088x1920 | 81 | 40 | 24–85 |
| Qwen Image 2.1 | 2560x1440 | 43 | 55 | 48–65 |
| Qwen3-TTS 1.7B | one dialogue line | 118 | 29 | 5–75 |
| YuE2 3B int8 | 60 s piece | 5 | 24 | 18–27 |
| BiRefNet | 5 s clip matte | 1 | 38 | — |


## Measured: RTX PRO 6000, 96 GB (Modal)

Blackwell Server Edition (96 GB VRAM). Managed execution via `modal/modal_app.py`.

| Model | Job | n | Median | Range | Notes |
|---|---|---|---|---|---|
| H3 References, 20 steps | 1344x768, 3 s | 15 | 86 | 73–139 | Valryn jobs |
| H3 References, 20 steps | 1344x768, 4.5 s | 23 | 151 | 127–233 | |
| H3 References, 20 steps | 1344x768, 5 s | 11 | 160 | 153–192 | |
| H3 References, 20 steps | 1344x768, 6.5 s | 19 | 229 | 205–300 | |
| H3 References, 20 steps | 1344x768, 8 s | 9 | 316 | 283–345 | |
| H3 References, 20 steps | 1344x768, 14.5 s | 2 | 706 | 706–715 | |
| Qwen Image 2.1 | 1088x1920 | 9 | 27 | 25–63 | |

## Modal vs Beam.Cloud: RTX PRO 6000 vs RTX 5090

Measured 2026-10-17 with H3 References and an 8-step Turbo LoRA (Valryn renders 20 steps unless Turbo is asked for); the comparison is between GPUs. Same ComfyUI commit (`de0125d`), `--use-ck-attention`, CUDA 13.0, and the same graph: 768x1344, 124 frames (5 s), three reference images. Three takes back to back in one container; each take has its own prompt suffix and seed so ComfyUI's cache cannot skip the text encoder. Take 1 is cold (container boot, weights read from the volume); takes 2 and 3 are warm. Modal times are `gpu_seconds`; Beam times are the ComfyUI prompt from submit to finish. Cost is cross-checked against the account balances before and after.

| Setup | Cold take | Warm takes | Sampling, warm | ComfyUI boot |
|---|---|---|---|---|
| Modal, RTX PRO 6000 96 GB | 90 s (+18 s boot) | 74, 73 s | — | 18 s |
| Beam, RTX 5090 32 GB, 1 vCPU, 16 GiB | 152 s | 94, 92 s | 7.8 s/step, 65–66 s | 21 s |
| Beam, RTX 5090 32 GB, 2 vCPU, 48 GiB | 198 s | 89, 89 s | 8.1 s/step, 68–69 s | 17 s |

- On a warm container the 5090 is about 25% slower than the PRO 6000.
- Host RAM and vCPU make no difference: ComfyUI stages the 15 GB text encoder and the 20 GB DiT with dynamic VRAM loading and unloads nothing, so 16 GiB and 1 vCPU run as fast as 48 GiB and 2 vCPU.
- The cold take is slow on Beam because the first read of ~39 GB of weights comes from the Beam volume.

### Cost per take

Rates from the published pricing pages, October 2026: Modal RTX PRO 6000 $3.03/h, CPU $0.0473 per core-hour, RAM $0.008 per GiB-hour; Beam RTX 5090 $1.09/h, plus CPU and RAM at roughly $0.19 per vCPU-hour and $0.02 per GiB-hour. Beam bills the function's running time: the two Beam runs (394 s and 359 s) cost $0.45 together, and image builds cost nothing. Modal bills boot, the takes, and the 30 s idle scale-down: the three Modal takes cost $0.23.

| Setup | Rate | Warm take | One cold take | 10 takes back to back |
|---|---|---|---|---|
| Modal, RTX PRO 6000 | ~$3.21/h | ~6.5¢, 74 s | ~12¢ (boot + take + 30 s idle) | ~$0.71, ~14 min |
| Beam, 1 vCPU, 16 GiB | ~$1.60/h | ~4.1¢, 93 s | ~7.7¢ (boot + cold take) | ~$0.45, ~17 min |
| Beam, 2 vCPU, 48 GiB | ~$2.80/h | ~6.9¢, 89 s | — | — |

Right-sized Beam (1 vCPU, 16 GiB) is about 35–40% cheaper per take than Modal and about 25% slower. Giving Beam more CPU or RAM costs more and buys nothing.

## Blackwell `sm_120` kernels

Under CUDA 12.8 and PyTorch 2.11.0, `comfy-kitchen` 0.2.38 has no precompiled `sm_120` kernels and silently falls back to eager PyTorch: H3 Full sampling on the 5090 ran at 21.6 s/step. The CUDA 13.0.2 base image with `torch==2.13.0+cu130` gives native `sm_120` kernels, and sampling runs at 7.8 s/step.


## 12 GB VRAM

What fits is read from the weights each job holds on the GPU (sizes from [config/models.json](../config/models.json)) and from the 16 GB peaks above. ComfyUI loads the text encoder, runs it, and offloads it before the diffusion model loads, so the encoder and the model never need to fit together; what does not fit in VRAM streams from system RAM.

| Model | Weights on the GPU at once | 12 GB | Basis |
|---|---|---|---|
| Qwen Image 2.1 | 7.3 GB model (encoder 9.4 GB, before it) | Fits | Weights under 12 GB |
| Qwen3-TTS 1.7B | ~4.5 GB | Fits | Weights under 12 GB |
| YuE2 3B int8 | 4.0 GB checkpoint | Fits | Weights under 12 GB |
| Hunyuan Video Foley fp8 | ~6.6 GB with VAE and Synchformer | Fits | Weights under 12 GB |
| BiRefNet | 0.4 GB | Fits | Weights under 12 GB |
| H3 Frames and References, 768p | 21 GB model, streamed | Runs, slower | Already streams on 16 GB; less VRAM means more streaming. Not yet run on 12 GB |

Upscaling runs in the Topaz Video app's own ffmpeg; its memory on a 12 GB card is unmeasured.

So **5 of the 6 ComfyUI models fit a 12 GB card outright**, and H3 (both generators) should run at 768p by streaming. Every 12 GB row is unverified until a real test lands.

## Estimated: 12 GB cards (synthetic)

Derived from the RTX 5080 medians above, multiplied by a per-card factor. The factor is the card's rough throughput against an RTX 5080 for compute-bound models; for H3 it adds a streaming penalty, because 4 GB less VRAM moves more of the 21 GB model across PCIe every step. Cards older than the RTX 50 series also run the NVFP4 text encoder without native FP4. Treat each figure as ±50%.

| Factor vs RTX 5080 | RTX 5070 12 GB | RTX 4070 / 4070 Super 12 GB | RTX 3060 12 GB |
|---|---|---|---|
| Compute-bound models | 1.4x | 1.6x | 3x |
| H3 (streamed) | 2x | 2.3x | 4x |

| Job | RTX 5080 (measured) | RTX 5070 12 GB | RTX 4070 12 GB | RTX 3060 12 GB |
|---|---|---|---|---|
| H3 References, 768x1344, 5 s | 316 | ~630 | ~730 | ~1260 |
| H3 Frames, 768x1344, 5 s | 282 | ~560 | ~650 | ~1130 |
| Qwen Image 2.1, 1920x1088 | 31 | ~45 | ~50 | ~95 |
| Qwen3-TTS, one line | 29 | ~40 | ~45 | ~85 |
| YuE2, 60 s piece | 24 | ~35 | ~40 | ~70 |
| BiRefNet, 5 s clip | 38 | ~55 | ~60 | ~115 |

## Adding a real test

Record one row per job, from the finished job (`list_jobs` or `wait_for_jobs`, or the Jobs panel), not a stopwatch:

| Field | Example |
|---|---|
| GPU, VRAM, driver | RTX 4070, 12 GB, 580.x |
| System RAM | 32 GB |
| ComfyUI version and flags | 0.39.1, `--use-ck-attention` |
| Model, generator, steps | H3 References, 20 |
| Frame and clip length | 768x1344, 5 s |
| `exec_ms` | 361000 |
| First job after a model switch? | yes / no |
| Out of memory? | no |

Three or more runs per job give a median. When a card has real rows, replace its estimated column with them and drop its factor.
