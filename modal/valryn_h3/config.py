"""Shared Modal resource names and pinned model constants for Valryn Studio."""

from __future__ import annotations

import os

# Modal Application & Volume Names
MODAL_APP_NAME = "valryn-studio"
MODAL_VOLUME_NAME = "valryn-studio"

# GPU Scaling
GPU_SCALEDOWN_WINDOW_SECONDS = 30
# GPU containers running at once, one render each. Match Valryn's Modal
# concurrency setting; set VALRYN_MODAL_MAX_CONTAINERS before deploying to change it.
GPU_MAX_CONTAINERS = int(os.environ.get("VALRYN_MODAL_MAX_CONTAINERS", "2"))

# MiniMax H3 Model Repositories and Pinned Revisions
MODEL_REPO = "Comfy-Org/MiniMax-H3"
# The revision that added the int8 convrot video VAE ComfyUI's templates load.
MODEL_REVISION = "e5eb578a89295337b8ff433a035929ce0279e0b6"

# MiniMax H3 pinned model files, the ones the app's graph builders name
REF2VA_DIFFUSION_MODEL = "minimax_h3_ref2va_pruned_int8_convrot.safetensors"
# The PRUNED build, which is the one the app's graph builder names. The
# unpruned 34 GB file was staged here once under a name nothing dispatched, so
# it downloaded 34 GB and left preflight reporting a permanent shortfall.
FL2VA_DIFFUSION_MODEL = "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
TEXT_ENCODER_NVFP4 = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"
VIDEO_VAE = "minimax_h3_video_vae_int8_convrot.safetensors"
AUDIO_VAE = "minimax_h3_audio_vae_fp32.safetensors"

# Qwen Image 2.1 weights for Modal stills.
QWEN_IMAGE_REPO = "Comfy-Org/Qwen-Image-2.1"
QWEN_IMAGE_DIFFUSION_MODEL = "qwen_image_2.1_int8_convrot.safetensors"
QWEN_IMAGE_TEXT_ENCODER = "qwen3vl_8b_int8_convrot.safetensors"
QWEN_IMAGE_VAE = "qwen_image_2.1_vae_bf16.safetensors"

# Hunyuan Video Foley (sound), on phazei/ComfyUI-HunyuanVideo-Foley, with its
# weights in models/foley/ (the `foley` pack). The same commit the bundled
# Local ComfyUI installs (`config/models.json`).
FOLEY_NODE_REPO = "https://github.com/phazei/ComfyUI-HunyuanVideo-Foley"
FOLEY_NODE_COMMIT = "afd2960b8ad9036a9f55a15daf514112ff68e010"
# What the node imports beyond ComfyUI's own packages, at the bundled Local
# install's pins: diffusers and timm without their deps, which ComfyUI already
# has, then omegaconf and loguru.
FOLEY_DIFFUSERS = "diffusers==0.36.0"
FOLEY_TIMM = "timm==1.0.30"
FOLEY_PACKAGES = "omegaconf==2.3.1 loguru==0.7.3"
# The Hugging Face cache of the GPU containers, on the Volume: Foley's node
# fetches its SigLIP2 and CLAP encoders there on first use, and a container's
# own disk is gone when it scales down.
HF_CACHE_ROOT = "/models/.valryn/hf"

# Qwen3-TTS (speech), on flybirdxx/ComfyUI-Qwen-TTS with the official qwen-tts
# package. Each model is a whole folder under the node's models/qwen-tts/.
QWEN_TTS_NODE_REPO = "https://github.com/flybirdxx/ComfyUI-Qwen-TTS"
QWEN_TTS_NODE_COMMIT = "a1328c8a731eff82cf4c205b31bdfb7f29d817f4"
# The manifest entry whose `patches` the image applies to the node, as the
# bundled Local install does: its decoder clicks at chunk seams as shipped.
QWEN_TTS_NODE_ENTRY = "comfyui-node-qwen-tts-win32-x64"
QWEN_TTS_PACKAGE = "qwen-tts==0.1.1"
# qwen-tts is written for this transformers; ComfyUI's floor is 4.50.3.
QWEN_TTS_TRANSFORMERS = "transformers==4.57.3"
QWEN_TTS_DESIGN_REPO = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
QWEN_TTS_DESIGN_REVISION = "5ecdb67327fd"
QWEN_TTS_DESIGN_DIR = "qwen-tts/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
QWEN_TTS_CLONE_REPO = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
QWEN_TTS_CLONE_REVISION = "fd4b25438912"
QWEN_TTS_CLONE_DIR = "qwen-tts/Qwen3-TTS-12Hz-1.7B-Base"
# The node fetches the speech tokenizer on first use, inside a paid GPU call.
QWEN_TTS_TOKENIZER_REPO = "Qwen/Qwen3-TTS-Tokenizer-12Hz"
QWEN_TTS_TOKENIZER_REVISION = "7dd38ad4e9ba"
QWEN_TTS_TOKENIZER_DIR = "qwen-tts/Qwen3-TTS-Tokenizer-12Hz"

# Breeze TTS 2 (speech), on saganaki22/ComfyUI-Breeze-TTS-2, with its weights
# in models/breezetts2/ (the `breeze` pack). The same commit the bundled Local
# ComfyUI installs (`config/models.json`). The node is written for
# transformers 5 and falls back on 4.x, as Local runs it beside Qwen3-TTS's
# QWEN_TTS_TRANSFORMERS; its other packages are ComfyUI's own or pinned here at
# the versions Local runs.
BREEZE_TTS_NODE_REPO = "https://github.com/saganaki22/ComfyUI-Breeze-TTS-2"
BREEZE_TTS_NODE_COMMIT = "53d899bfaa1ea37badc58f901900c068a9755116"
BREEZE_TTS_PACKAGES = "accelerate==1.15.0 soundfile==0.14.0"

# Fish Audio Drama 3 (speech), on RunningHub's ComfyUI-RH-Drama-3, with Fish
# Audio's official FP8 checkpoint in models/TTS/drama-3/ (the `drama` pack).
# Local runs the W4A8 build through another node (`drama-local`).
# Its other imports (numpy, scipy, einops, safetensors, tokenizers, tqdm) are
# ComfyUI's own. On this GPU the whole model stays in VRAM and its experts run
# on the node's Triton FP8 kernels (sm_89 and newer).
DRAMA3_TTS_NODE_REPO = "https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3"
DRAMA3_TTS_NODE_COMMIT = "608208ee414952207057edd25032d9e52f28b550"
DRAMA3_TTS_PACKAGES = "loguru==0.7.3"

# AuK voice enhance, Tencent Hunyuan's official ComfyUI-AuK nodes, which live
# in the AuK repository's comfyui/ComfyUI-AuK folder and import the `auk`
# package itself. Its weights are models/auk/ (the `enhance` pack). The commit
# the Local ComfyUI runs; installed as AuK's ComfyUI guide does, without its
# PyTorch pins (--no-deps), with the packages it needs at Local's versions.
AUK_NODE_REPO = "https://github.com/Tencent-Hunyuan/AuK"
AUK_NODE_COMMIT = "370b4d922157289d33ca19dbd566c741e67146c0"
AUK_PACKAGES = "x_transformers==2.31.10 qwen-omni-utils==0.0.9 audioread==3.1.0 omegaconf==2.3.1 torchdiffeq==0.2.5"

# Pinned ComfyUI commit
# ComfyUI 0.50.0, the release the bundled Local pins (config/models.json) and the
# one ACE and YuE2 were tested on with Local: ACE Music v1 Flash's core nodes
# (AceMusicFlashGenerateABC, TextEncodeAceMusicFlash,
# EmptyAceMusicFlashLatentAudio), Qwen Image 2.1, the int8 convrot H3 VAE, and
# comfy-kitchen attention (ModelAttentionBackend), which its requirements.txt
# installs (comfy-kitchen 0.2.45, comfy-aimdo 0.6.2), on the PyTorch pinned in
# runtime.py, as Local runs it.
#
# It keeps `transformers>=4.50.3` with no ceiling, so the
# QWEN_TTS_TRANSFORMERS pin above still satisfies it and Qwen3-TTS still shares
# the environment. That ceiling is the thing to re-check on the next bump: the
# node breaks on transformers 5.
COMFY_COMMIT = "908b255d84823bcd8449ce149bdd1ef3706a6490"
