# Local ComfyUI and models

Rendering on your own GPU: what it needs, the ComfyUI it runs on, the model packs, and the optional audio, upscaling and clean-up models.

## System requirements (Local ComfyUI)

FAL, Modal and RunningHub render in the cloud and need none of this. To render locally:

| | Minimum | Recommended |
|---|---|---|
| GPU | NVIDIA RTX 30 series or newer (sm_80+), 12 GB VRAM | 16 GB VRAM or more |
| System RAM | 32 GB | 64 GB |
| NVIDIA driver | 580 or later (CUDA 13) | latest |
| Disk | Room for the required `references` pack (about 40 GB), plus any optional packs (each pack's size is in Settings › Providers › Local) | SSD |

- GTX and RTX 20 series, AMD GPUs and Macs are not supported.
- The NVFP4 text encoder runs natively on RTX 50 series and slower on older cards.
- ComfyUI streams H3 from system RAM on 12–16 GB cards. Qwen Image runs well on 12 GB; H3 video is slow there.

## Local ComfyUI

Run ComfyUI 0.49.0 or later (required for BiRefNet v2 and ACE Music v1 Flash). Comfy-kitchen attention is chosen inside each graph, so no launch flag is needed.

No ComfyUI yet? On Windows with an NVIDIA GPU, Settings › Providers › Local › Bundled ComfyUI installs one for you: ComfyUI 0.50.0's portable build (about 2.0 GB, checked against its pinned sha256) into `packs/comfyui/` in the install folder, with the speech ([ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS), [ComfyUI-Breeze-TTS-2](https://github.com/saganaki22/ComfyUI-Breeze-TTS-2), [ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3)), sound ([ComfyUI-HunyuanVideo-Foley](https://github.com/phazei/ComfyUI-HunyuanVideo-Foley)) and upscaling ([Nvidia_RTX_Nodes_ComfyUI](https://github.com/Comfy-Org/Nvidia_RTX_Nodes_ComfyUI)) custom nodes at pinned commits and their Python packages. It is the `comfyui` package in Settings › Providers › Local, which installing everything leaves out. Start and Stop run it on `127.0.0.1:8188` (its console goes to `data/comfyui.log`); it keeps running when Valryn restarts until you stop it, and Valryn never starts it on its own or stops a ComfyUI it did not start. Use for Local points the Local connection at it and at its `models/` folder, so the weight packages below install straight into it. Any other custom node (AuK, for one) is still installed by hand, as below.

Weights install in packs, listed in [config/models.json](../config/models.json). Only `references` is required: H3 References with its Qwen3-VL text encoder, both VAEs and its Turbo LoRA (about 40 GB), which renders a take with its own sound from characters and locations; each other pack adds a capability. `references`, `images`, `speech` and `ace-music` are marked default, and Install defaults fetches them together. Settings › Providers shows each pack's size and what a connection already has, under Local and Modal. Point Valryn at ComfyUI's `models/` folder and it fetches them, resuming, and verifying each file against its recorded `sha256` (a folder's files against the hashes its pinned revision lists), or install them yourself into the folders the manifest names. On Modal the same table stages packs on the Volume, which Modal bills as CPU time.

| Pack | Unlocks |
|---|---|
| `references` | H3 References (characters and locations in the take), with its own sound and Turbo LoRA. Required. |
| `video` | H3 Frames: video from a prompt alone or from first and last frames. |
| `turbo` | H3 Frames Turbo: 8 steps. Brings `video`. |
| `images` | Qwen Image 2.1: sheets and storyboard frames. Default. |
| `speech` | Voice design and cloning. Needs a custom node. Default. |
| `breeze` | Breeze TTS 2 speech and voice design. Research and non-commercial use only. Needs a custom node. |
| `drama-local` | Fish Audio Drama 3 speech on Local, cloned from any voice, with stage directions (W4A8, about 26 GB). Needs an NVIDIA GPU, 32 GB of RAM and a custom node. Fish Audio Community License. |
| `drama` | The same on Modal (FP8, about 41.5 GB). Not offered on Local. Fish Audio Community License. |
| `ace-music` | Score with ACE Music v1 Flash. Default. |
| `music` | Score with YuE2, sung or instrumental. Non-commercial. |
| `foley` | Soundscape and effects with Hunyuan Video Foley, from the prompt or from a take. Needs a custom node. |
| `editor` | Background removal. The cutout job runs on Local's ComfyUI. |
| `detail` | SeedVR2 7B, the Add detail pass before upscaling. Runs on Local's ComfyUI. |
| `enhance` | Isolate voice (AuK). The clean-voice job runs on Local, as a process of its own. Needs AuK installed in ComfyUI's Python. |

A pack brings what it requires with it, so asking for `turbo` installs `video` too. Generating with a weight the connection is measured not to have (its models folder, else what the running ComfyUI lists under `/models`, including one on another machine, or the Modal Volume) is refused before anything is queued, and the app opens a dialog naming the packages and files; a connection that cannot be measured is left to dispatch, which checks every file against ComfyUI.

## Model licences

Every weight's licence is recorded beside it in [config/models.json](../config/models.json). Where a model is served by FAL or RunningHub, that provider's terms apply too.

| Pack | Model | Licence |
|---|---|---|
| `references`, `video` | MiniMax H3 | MiniMax H3 Community License Agreement |
| `turbo` | MiniMax H3 Frames Turbo LoRA | Apache-2.0 |
| `images` | Qwen Image 2.1 | Qwen Research License |
| `speech` | Qwen3-TTS | Apache-2.0 |
| `breeze` | Breeze TTS 2 | BreezeBlue Research and Non-Commercial License |
| `drama-local`, `drama` | Fish Audio Drama 3 | Fish Audio Community License v1.0 |
| `ace-music` | ACE Music v1 Flash | ACE Music v1 Flash Community License Agreement |
| `music` | YuE2 | CC-BY-NC-4.0 |
| `foley` | Hunyuan Video Foley | Tencent Hunyuan Community License |
| `enhance` | AuK, with its Qwen2.5-Omni-3B encoder | MIT; Qwen Research License |
| `detail` | SeedVR2 | Apache-2.0 |
| `editor` | BiRefNet | MIT |
| Transcripts | Whisper | MIT |
| Voice clean-up | DeepFilterNet 3 | MIT or Apache-2.0 |
| Face finishing | InsightFace buffalo_l and inswapper; CodeFormer | Non-commercial research; S-Lab License 1.0 (non-commercial) |

The MiniMax H3 Community License Agreement excludes the European Union, the United Kingdom, South Korea and the United States: it grants no right to use the model, or what it makes, there. Copies of the agreement and its use restrictions are on [Hugging Face](https://huggingface.co/MiniMaxAI/MiniMax-H3), and the [NOTICE](../NOTICE) file carries its attribution.

## Local audio (optional)

The `speech`, `music` and `foley` packs. A missing weight refuses the audio job before it runs.

- Speech (optional): Breeze TTS 2 through [ComfyUI-Breeze-TTS-2](https://github.com/saganaki22/ComfyUI-Breeze-TTS-2) (saganaki22), with the int8 hybrid build of [drbaph/Breeze-TTS-2-comfyui](https://huggingface.co/drbaph/Breeze-TTS-2-comfyui) in `models/breezetts2/drbaph_Breeze-TTS-2-comfyui/`, and `accelerate` and `soundfile` in ComfyUI's Python. Its weights and output are for research and non-commercial use only.
- Speech (optional): Fish Audio Drama 3 through [ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3) (PedroMarinhoDev; ComfyUI 0.40 or newer, no Python packages of its own), with the W4A8 build from [PedroMarinhoDev/Drama-3-ComfyUI](https://huggingface.co/PedroMarinhoDev/Drama-3-ComfyUI): `drama3_w4a8experts_bf16.safetensors` in `models/diffusion_models/` and `drama3_codec.safetensors` in `models/vae/` (about 26 GB). It clones voices and designs none. It is a 35B mixture-of-experts model: the node keeps the routed experts (17 GiB) in system RAM and streams them to the GPU, so it runs on a 16 GB card with 32 GB of RAM, which it nearly fills while it renders. On an RTX 5080 a 20 to 26 s line takes about a minute, and the first about two more to load the weights, which Valryn releases again when Local has no more work queued. Modal runs Fish Audio's official FP8 checkpoint instead, whole on its GPU, through [ComfyUI-RH-Drama-3](https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3) (RunningHub). The weights are under the Fish Audio Community License: commercial use is free below US$500,000 a year in revenue, hosting it as a speech service needs Fish Audio's licence, and a real person's voice needs their consent.
- Speech: Qwen3-TTS through [ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS) (flybirdxx), installed from ComfyUI-Manager or cloned into `custom_nodes/`, with `qwen-tts` installed `--no-deps`, then `transformers`, `sox`, `onnxruntime`, `librosa`, `soundfile` and `accelerate`. The model folders go in `models/qwen-tts/`: [Qwen3-TTS-12Hz-1.7B-VoiceDesign](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign), [Qwen3-TTS-12Hz-1.7B-Base](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base) and [Qwen3-TTS-Tokenizer-12Hz](https://huggingface.co/Qwen/Qwen3-TTS-Tokenizer-12Hz). Patch its decoder as the bundled install does (the `patches` of its entry in [config/models.json](../config/models.json)), in `qwen_tts/core/tokenizer_12hz/modeling_qwen3_tts_tokenizer_v2.py`, then restart ComfyUI: as shipped, a cloned line clicks where reference and line together pass 24 s, about 24 s minus the reference sample's length into the line.
- Sound (`foley` pack): Hunyuan Video Foley through the [ComfyUI-HunyuanVideo-Foley](https://github.com/phazei/ComfyUI-HunyuanVideo-Foley) custom node (phazei), cloned into `custom_nodes/` or installed from ComfyUI-Manager, with `diffusers` and `timm` installed into ComfyUI's Python with `--no-deps`, then `omegaconf` and `loguru`. Its three weights go in `models/foley/` (about 6.6 GB: the fp8 model, its VAE and Synchformer); on first run the node fetches SigLIP2 and CLAP from Hugging Face. The weights are under the Tencent Hunyuan Community License.
- Music (`ace-music` pack, the default): ACE Music v1 Flash uses ComfyUI's own nodes (included in ComfyUI 0.49.0 and later). Its one checkpoint (6.9 GB, int8) goes in `checkpoints/`. Modal runs it too.
- Music (`music` pack, `engine: "yue2"`): YuE2 uses ComfyUI's own nodes; its one checkpoint goes in `checkpoints/`. Modal runs it too, with lyrics; an instrumental is refused there. Its weights are non-commercial.

The versions are the node's `pip` steps in [config/models.json](../config/models.json), which the bundled ComfyUI runs. Modal runs the same models, nodes and packages. See [modal/README.md](../modal/README.md).

## Editor models (optional)

Background removal uses ComfyUI's own BiRefNet v2 nodes and the `editor` pack (local ComfyUI only): `birefnet_v2_dis5k_bf16.safetensors` (`models/background_removal/`); without it that job is refused. On an RTX 5080 a 3 s 768x1344 clip takes about 22 s.

Upscaling has two engines, and Export picks one for each export (Auto: Proteus when Topaz is ready, else RTX VSR):

- **Topaz Proteus**, through the ffmpeg that ships with the [Topaz Video](https://www.topazlabs.com/topaz-video) app. Install the app, sign in and let it download Proteus. Valryn finds it in `C:\Program Files\Topaz Labs LLC\Topaz Video` (or the folder `VALRYN_TOPAZ` names, with its models in `VALRYN_TOPAZ_MODELS`) and runs it under your own licence: about 50 s to upscale a 5 s 768x1344 take to 2160x3840 on an RTX 5080.
- **NVIDIA RTX Video Super Resolution** in your Local ComfyUI (the [Nvidia_RTX_Nodes_ComfyUI](https://github.com/Comfy-Org/Nvidia_RTX_Nodes_ComfyUI) node, installed with `--extra-index-url https://pypi.nvidia.com`, on an RTX GPU): about as fast, free, more faithful but plainer.

Add detail first runs a detail pass at the take's own size before the upscaler; save it for a final take or cut:
- **Topaz Starlight 2.6** (`detail: "starlight"`), through Topaz Video's bundled `neuroserver` CLI (`slp-26`, sharpness 1, about 24 s of GPU per second of 768p video on an RTX 5080). Needs Topaz Video with Starlight 2.6 (`slp26`) downloaded; runs without Local ComfyUI when paired with Proteus.
- **SeedVR2 7B** (`detail: "seedvr2"` or `true`, [SeedVR2](https://github.com/ByteDance-Seed/SeedVR), Apache-2.0, the `detail` pack in Local ComfyUI).

Settings › Providers shows whether the RTX node and SeedVR2 weights are in Local ComfyUI, and whether Topaz is installed, Proteus and Starlight 2.6 downloaded, and the app open. Test Topaz renders a quarter second through Proteus to check your licence (free, a few seconds of GPU).

## Isolate voice (optional)

Isolate voice (`enhance_voice`) is [AuK](https://github.com/Tencent-Hunyuan/AuK) base, Tencent Hunyuan's speech model, on Local whichever provider is selected, and free; Modal and FAL do not run it. Install it as AuK's ComfyUI guide does, without its PyTorch pins: clone it beside ComfyUI; from the ComfyUI folder run `python_embeded\python.exe -m pip install --no-deps -e ..\AuK` and `python_embeded\python.exe -m pip install x_transformers==2.31.10 qwen-omni-utils==0.0.9 audioread==3.1.0 omegaconf==2.3.1 torchdiffeq==0.2.5`; link `AuK\comfyui\ComfyUI-AuK` into `custom_nodes/` (`mklink /J`); restart ComfyUI. Its weights are the AuK voice enhance package (about 19 GB in `models/auk/`: AuK and its Qwen2.5-Omni-3B encoder). It needs about 9.5 GB of VRAM and takes about 0.7 s of GPU per second of sound on an RTX 5080, after up to 80 s to load. Valryn runs it as a process of its own on the Python beside the connection's models folder (the portable build's `python_embeded`, `.venv` or `venv`; another is named in `VALRYN_AUK_PYTHON`), so it needs only about 6 GB of RAM and frees it as soon as it is done. A ComfyUI on another machine, one whose connection has no models folder set (which needs `AUK_HOME` set to ComfyUI's `models/auk` before ComfyUI starts), or one whose Python is not found runs it through the custom node instead, which needs about 10.5 GB of VRAM and 17 GB of RAM and keeps the models in memory until that ComfyUI restarts.

## Voice clean-up and transcripts (optional)

The effects track beside a clean voice (DeepFilterNet 3) and `transcribe` ([whisper.cpp](https://github.com/ggml-org/whisper.cpp) with Whisper large-v3-turbo) always run on this computer, whichever provider is selected, and are free: the effects track on the CPU, transcripts on an NVIDIA GPU with the CUDA build, else the CPU. Each is a package under Settings › Providers › Local, installed with one click into the install folder and checked against the sha256 pinned in `config/models.json`: DeepFilterNet clean-up fetches the `deep-filter` executable (27 MB) into `bundled/deep-filter/`, and Whisper transcripts fetches `whisper-cli` and its two weights (about 0.6 GB) into `packs/whisper/`, with the CUDA build offered on an NVIDIA machine. `npm run doctor` checks them. Back up `data/` and your project folders; `packs/` can be re-downloaded and `bundled/` comes with the install. A take transcribes in about 15 s on a desktop CPU.
