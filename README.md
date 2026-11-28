# Valryn Studio

**Script to final cut, with your coding agent. Run the best local models on ComfyUI for $0, or cloud providers from ~1¢/second. Free and open source.**

[![Website](https://img.shields.io/badge/website-valrynstudio.com-111111?style=flat-square)](https://valrynstudio.com)
[![Latest Release](https://img.shields.io/github/v/release/valryn-studio/valryn-studio?style=flat-square&label=release)](https://github.com/valryn-studio/valryn-studio/releases/latest)
[![Discord](https://img.shields.io/badge/Discord-community-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/nTwQeFQ4kq)
[![YouTube](https://img.shields.io/badge/YouTube-%40valrynstudio-FF0000?style=flat-square&logo=youtube&logoColor=white)](https://www.youtube.com/@valrynstudio)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)

[Website](https://valrynstudio.com) · [简体中文](README.zh-CN.md) · [15 Demo Films](https://valrynstudio.com/demos/) · [Features](https://valrynstudio.com/features/) · [User Guide](https://valrynstudio.com/open-source/guide/) · [Install](https://valrynstudio.com/open-source/install/) · [Troubleshooting](https://valrynstudio.com/open-source/troubleshooting/) · [FAQ](https://valrynstudio.com/open-source/faq/) · [License](LICENSE)

![A walk through one film in Valryn Studio: Script, Canvas, Cast, Takes and Assembly](docs/screenshots/readme-demo.gif)

**`$0` Software · `4K` Export · `50` Built-in Voices · `8` Subtitle Languages · `394` Motion Graphics Pieces**

Valryn Studio turns a script into reference sheets, storyboards, video takes, speech, music and sound effects, then cuts them into a graded, mixed, subtitled film. Render on your own NVIDIA card, in the cloud, or mix both in one film.

There is no language model inside. Bring your own coding agent (Claude Code, Codex, OpenCode or another) as the director: it reads the built-in film guide and calls the same local API as the app. You can also use the app on its own.

### Watch: Ask Tonight. Watch by Morning. (1:42)

[![Watch the overnight film on valrynstudio.com](docs/screenshots/overnight.jpg)](https://valrynstudio.com/features/)

*Watch the overnight workflow film on [valrynstudio.com/features](https://valrynstudio.com/features/), or browse **15 finished demo films** (action, fantasy, ads, anime, book trailers, music videos and documentary — all rendered in Valryn Studio) at [valrynstudio.com/demos](https://valrynstudio.com/demos/).*

> **Model licenses.** Valryn is Apache-2.0, but the models it runs have their own licenses. MiniMax H3's license excludes the US, the EU, the UK and South Korea, for the model and for what it makes, when you run it yourself; on FAL.AI it is listed for commercial use. Breeze TTS 2 and YuE2 are non-commercial, and Qwen Image 2.1 is under a research license. Read the license of every model a film uses: [model licenses](docs/LOCAL.md#model-licences).

## How It Works

- **Write.** Start with one prompt. Your agent plans the film with you before spending a cent, writes the script and sets the look. 16:9 or 9:16.
- **Design.** Reference sheets keep cast, sets and props consistent across every shot, with scored storyboards.
- **Shoot.** Takes render from frames or references. Your agent scores faithfulness, look and motion and reshoots weak takes automatically; Whisper on your CPU checks every spoken line.
- **Sound.** 50 built-in voices, voice design and cloning, music with or without vocals, and sound effects timed to a take.
- **Cut.** One timeline with J/L cuts, color match, LUTs, 394 motion graphics pieces, background removal, 4K upscaling, pinned draft notes, stems, SRT and up to 8 languages over one picture.
- **Built-in guardrails.** Estimates before every render, per-call caps and project budgets, never retries paid work, plain folders outside the install, and custom ComfyUI/FAL models as one JSON file.

Full walkthrough and feature breakdown: [valrynstudio.com/features](https://valrynstudio.com/features/) · [All Features](https://valrynstudio.com/open-source/features/).

## Screenshots

| Assembly | Takes, scored | Character sheets |
|---|---|---|
| ![Assembly: preview, looks and a timeline with picture, sound and music](docs/screenshots/assembly.jpg) | ![Takes, each with its review score](docs/screenshots/takes.jpg) | ![Two character turnaround sheets](docs/screenshots/characters.jpg) |

## Providers

| Provider | Runs on | Approx. @ 768p | Stills | Video | Needs |
|---|---|---|---|---|---|
| Local ComfyUI | Your NVIDIA GPU | **Free** | Qwen Image 2.1, Krea 2 Turbo | MiniMax H3 | RTX 30 series+, 12 GB VRAM; [requirements](docs/LOCAL.md#system-requirements-local-comfyui) |
| [RunningHub](https://www.runninghub.ai) | Hosted ComfyUI | **~1¢/s** | Qwen Image 2.1, Krea 2 Turbo | MiniMax H3 | An API key; stills, video and speech only |
| [Modal](https://modal.com) | Your serverless GPUs | **~3¢/s** | Qwen Image 2.1, Krea 2 Turbo | MiniMax H3 | A Modal account ($30/mo free credit); [setup](modal/README.md) |
| [FAL.AI](https://fal.ai) | FAL's cloud | **6¢/s** | GPT Image 2.5 | MiniMax H3, Seedance 2.5 | An API key; no GPU or downloads |

FAL is the quickest start: no GPU, no downloads, just a key. Full pricing and speed comparisons: [Providers & Benchmarks](https://valrynstudio.com/open-source/providers/).

## Quick Start

1. **Windows:** unzip the [latest release](https://github.com/valryn-studio/valryn-studio/releases/latest) and run `start.bat`. **From source** (Node.js 22+, FFmpeg):
   ```
   git clone https://github.com/valryn-studio/valryn-studio.git
   cd valryn-studio
   npm ci
   npm run prod
   ```
2. Open http://127.0.0.1:3000.
3. In Settings, set up a provider (or let Valryn install a bundled Local ComfyUI on Windows).
4. Make a project folder outside the install and open it in your coding agent.
5. Paste the prompt from Settings › Agents, and say what film to make.

## What You Need

| For | You need |
|---|---|
| The app | Windows 10 or 11, or macOS or Linux from source |
| Cloud renders | A FAL or RunningHub key, or a Modal account |
| Local renders | NVIDIA RTX 30 series or newer, 12 GB of VRAM (16 GB recommended), 32 GB of RAM, about 40 GB of disk |
| Upscaling with Topaz Proteus | Your own Topaz Video app and license (RTX Video Super Resolution is the other choice) |
| A director | A coding agent, or the app on its own |

## Documentation & Community

- **Docs:** [User Guide](https://valrynstudio.com/open-source/guide/) · [Install & update](docs/INSTALL.md) · [Local ComfyUI & models](docs/LOCAL.md) · [Your own workflows](docs/PLUGINS.md) · [Modal](modal/README.md) · [Benchmarks](docs/BENCHMARK.md) · [Film guide](guide/) · [Ops](guide/ops.md) · [Model weights](config/models.json)
- **Community:** [Discord](https://discord.gg/nTwQeFQ4kq) (get help, share workflows) · [YouTube](https://www.youtube.com/@valrynstudio) · [Contributing](CONTRIBUTING.md)

Before sending a change, run `npm run verify`; tests mock every provider.

## Security

Single user, local only. Valryn binds to `127.0.0.1`, refuses non-loopback and cross-origin requests, and has no accounts: do not expose it to a network. Keys stay in `data/`, are never shown once saved, and are redacted from errors. See [SECURITY.md](SECURITY.md).

## Responsible Use

- **You are responsible for what you make.** Do not depict a real person without consent, clone a voice you have no right to, infringe rights, or break the law. The built-in voices are synthetic, designed with Qwen3-TTS.
- **Costs are yours.** Estimates can differ from final charges. Check your provider's billing.
- **No warranty.** Provided "as is". Keep backups.
- **No affiliation** with FAL, Modal, RunningHub, MiniMax, Alibaba (Qwen), OpenAI, Anthropic, ComfyUI, HeyGen or any other company named here. Trademarks belong to their owners.

## License

[Apache License 2.0](LICENSE). The portable release also carries programs under their own licenses, listed in `THIRD_PARTY.txt`.

MiniMax H3 is licensed under the MiniMax H3 Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved. Fish Audio Drama 3: Built with Fish Audio. See [NOTICE](NOTICE).

## Acknowledgements

Valryn builds on [ComfyUI](https://github.com/comfyanonymous/ComfyUI), [MiniMax H3](https://huggingface.co/Comfy-Org), [YuE2](https://github.com/multimodal-art-projection/YuE), [Qwen Image and Qwen3-TTS](https://huggingface.co/Qwen), [HunyuanVideo-Foley](https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley) and [ComfyUI-HunyuanVideo-Foley](https://github.com/phazei/ComfyUI-HunyuanVideo-Foley), [ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS), [ComfyUI-Breeze-TTS-2](https://github.com/saganaki22/ComfyUI-Breeze-TTS-2), [Fish Audio Drama 3](https://huggingface.co/fishaudio/drama-3) (Built with Fish Audio), [ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3) and [ComfyUI-RH-Drama-3](https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3), BiRefNet, [SeedVR2](https://github.com/ByteDance-Seed/SeedVR), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and [Whisper](https://github.com/openai/whisper), [AuK](https://github.com/Tencent-Hunyuan/AuK), [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet), [HyperFrames](https://www.npmjs.com/package/@hyperframes/core), [FAL.AI](https://fal.ai), [RunningHub](https://www.runninghub.ai) and [Modal](https://modal.com).

---

*We make films with AI, and give away the software we use. Rather have our team make one for you? [valrynstudio.com/pricing](https://valrynstudio.com/pricing/).*
