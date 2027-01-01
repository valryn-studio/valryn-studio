<div align="center">

# Valryn Studio

**Script to final cut, directed by your coding agent.**

Free and open source. Runs on your own GPU for $0, or in the cloud from ~1¢ a second.

[![Latest release](https://img.shields.io/github/v/release/valryn-studio/valryn-studio?style=flat-square&label=release&color=111111)](https://github.com/valryn-studio/valryn-studio/releases/latest)
[![Discord](https://img.shields.io/badge/Discord-111111?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/nTwQeFQ4kq)
[![YouTube](https://img.shields.io/badge/YouTube-111111?style=flat-square&logo=youtube&logoColor=white)](https://www.youtube.com/@valrynstudio)
[![Apache-2.0](https://img.shields.io/badge/Apache--2.0-111111?style=flat-square)](LICENSE)

[Download](https://github.com/valryn-studio/valryn-studio/releases/latest) · [Website](https://valrynstudio.com) · [Demo films](https://valrynstudio.com/demos/) · [User guide](https://valrynstudio.com/open-source/guide/) · [简体中文](README.zh-CN.md)

<a href="https://valrynstudio.com/features/"><img src="docs/screenshots/launch.webp" alt="The launch film: one typed request becomes a sword and magic duel, through design, storyboard and shoot" width="100%"></a>

<sub>One request in, a finished film out. <a href="https://valrynstudio.com/features/"><b>▶ Play the full film with sound (1:18)</b></a></sub>

</div>

## Made in Valryn

<a href="https://valrynstudio.com/demos/"><img src="docs/screenshots/films.webp" alt="Stills from six films made in Valryn Studio: fantasy, anime, a watch ad, action, documentary and a book trailer" width="100%"></a>

Fantasy, anime, ads, action, documentary, book trailers. [Watch the demo films →](https://valrynstudio.com/demos/)

## How It Works

<table>
<tr>
<td width="62%"><img src="docs/screenshots/cast.webp" alt="Character sheets for two cast members" width="100%"></td>
<td><h3>Design</h3>Reference sheets hold every character, place and prop steady from shot to shot.</td>
</tr>
<tr>
<td width="62%"><img src="docs/screenshots/storyboards.webp" alt="A scene laid out as pictures, one card a shot" width="100%"></td>
<td><h3>Storyboard</h3>See the whole scene before you pay for a second of video.</td>
</tr>
<tr>
<td width="62%"><img src="docs/screenshots/takes.webp" alt="Video takes of a sword fight in the Library" width="100%"></td>
<td><h3>Shoot</h3>Your agent scores each take on faithfulness, look and motion, and reshoots the weak ones.</td>
</tr>
</table>

**Then cut.** Voices, music and effects, color, camera finishes, motion graphics, subtitles in up to 8 languages, and 4K export, on one timeline.

There is no language model inside. Your own agent (Claude Code, Codex, OpenCode or another) reads the built-in film guide and works through the same local API as the app. You can also use the app on its own. [All features →](https://valrynstudio.com/open-source/features/)

<img src="docs/screenshots/hero.webp" alt="The Assembly view: a finished anime short on the timeline, with its takes, preview and color looks" width="100%">

## Quick Start

1. **Windows:** unzip the [latest release](https://github.com/valryn-studio/valryn-studio/releases/latest) and run `start.bat`. **From source** (Node.js 22.19+, FFmpeg):
   ```
   git clone https://github.com/valryn-studio/valryn-studio.git
   cd valryn-studio
   npm ci
   npm run setup:bundled
   npm run prod
   ```
2. Open http://127.0.0.1:3000.
3. In Settings, set up a provider (or let Valryn install a bundled Local ComfyUI on Windows).
4. Make a project folder outside the install and open it in your coding agent.
5. Paste the prompt from Settings › Agents, and say what film to make.

<details>
<summary><b>What you need</b></summary>

| For | You need |
|---|---|
| The app | Windows 10 or 11, or macOS or Linux from source |
| Cloud renders | A FAL or RunningHub key, or a Modal account |
| Local renders | NVIDIA RTX 30 series or newer, 12 GB of VRAM (16 GB recommended), 32 GB of RAM, about 40 GB of disk |
| Upscaling with Topaz Proteus | Your own Topaz Video app and license (RTX Video Super Resolution is the other choice) |
| A director | A coding agent, or the app on its own |

</details>

## Render Anywhere

| Provider | Runs on | Approx. @ 768p | Stills | Video | Needs |
|---|---|---|---|---|---|
| Local ComfyUI | Your NVIDIA GPU | **Free** | Qwen Image 2.1 | MiniMax H3 | RTX 30 series+, 12 GB VRAM; [requirements](docs/LOCAL.md#system-requirements-local-comfyui) |
| [RunningHub](https://www.runninghub.ai) | Hosted ComfyUI | **~1¢/s** | Qwen Image 2.1 | MiniMax H3 | An API key; stills, video and speech only |
| [Modal](https://modal.com) | Your serverless GPUs | **~3¢/s** | Qwen Image 2.1 | MiniMax H3 | A Modal account ($30/mo free credit); [setup](modal/README.md) |
| [FAL.AI](https://fal.ai) | FAL's cloud | **6–10¢/s** | GPT Image 2.6, Nano Banana 3 | MiniMax H3, HappyWan, Kling 4.5, Muse Video 2 | An API key; no GPU or downloads |

FAL is the quickest start: no GPU, no downloads, just a key. [Pricing and speed →](https://valrynstudio.com/open-source/providers/)

> **Model licenses.** Valryn is Apache-2.0, but the models it runs have their own licenses. MiniMax H3's license excludes the US, the EU, the UK and South Korea, for the model and for what it makes, when you run it yourself; on FAL.AI it is listed for commercial use. Breeze TTS 2 and YuE2 are non-commercial, ACE Music v1 Flash (the default music) has its own community license, and Qwen Image 2.1 is under a research license. The face finishing models are non-commercial too. Read the license of every model a film uses: [model licenses](docs/LOCAL.md#model-licences).

## Docs & Community

- **Docs:** [User Guide](https://valrynstudio.com/open-source/guide/) · [Install & update](docs/INSTALL.md) · [Local ComfyUI & models](docs/LOCAL.md) · [Your own workflows](docs/PLUGINS.md) · [Modal](modal/README.md) · [Benchmarks](docs/BENCHMARK.md) · [Film guide](guide/) · [Ops](guide/ops.md) · [Model weights](config/models.json)
- **Community:** [Discord](https://discord.gg/nTwQeFQ4kq) (get help, share workflows) · [YouTube](https://www.youtube.com/@valrynstudio) · [Contributing](CONTRIBUTING.md)

Before sending a change, run `npm run verify`; tests mock every provider.

<details>
<summary><b>Security and responsible use</b></summary>

Single user, local only. Valryn binds to `127.0.0.1`, refuses non-loopback and cross-origin requests, and has no accounts: do not expose it to a network. Keys stay in `data/`, are never shown once saved, and are redacted from errors. See [SECURITY.md](SECURITY.md).

- **You are responsible for what you make.** Do not depict a real person without consent, clone a voice you have no right to, infringe rights, or break the law. The built-in voices are synthetic, designed with Qwen3-TTS.
- **Costs are yours.** Estimates can differ from final charges. Check your provider's billing.
- **No warranty.** Provided "as is". Back up `data/` and your project folders; `packs/` can be re-downloaded and `bundled/` comes with the install.
- **No affiliation** with FAL, Modal, RunningHub, MiniMax, Alibaba (Qwen), OpenAI, Anthropic, ComfyUI, HeyGen or any other company named here. Trademarks belong to their owners.

</details>

<details>
<summary><b>Acknowledgements</b></summary>

Valryn builds on [ComfyUI](https://github.com/comfyanonymous/ComfyUI), [MiniMax H3](https://huggingface.co/Comfy-Org), [ACE Music](https://acemusic.ai), [YuE2](https://github.com/multimodal-art-projection/YuE), [Qwen Image and Qwen3-TTS](https://huggingface.co/Qwen), [HunyuanVideo-Foley](https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley) and [ComfyUI-HunyuanVideo-Foley](https://github.com/phazei/ComfyUI-HunyuanVideo-Foley), [ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS), [ComfyUI-Breeze-TTS-2](https://github.com/saganaki22/ComfyUI-Breeze-TTS-2), [Fish Audio Drama 3](https://huggingface.co/fishaudio/drama-3) (Built with Fish Audio), [ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3) and [ComfyUI-RH-Drama-3](https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3), BiRefNet, [SeedVR2](https://github.com/ByteDance-Seed/SeedVR), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and [Whisper](https://github.com/openai/whisper), [AuK](https://github.com/Tencent-Hunyuan/AuK), [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet), [HyperFrames](https://www.npmjs.com/package/@hyperframes/core), [FAL.AI](https://fal.ai), [RunningHub](https://www.runninghub.ai) and [Modal](https://modal.com).

</details>

## License

[Apache License 2.0](LICENSE). The portable release also carries programs under their own licenses, listed in `THIRD_PARTY.txt`.

MiniMax H3 is licensed under the MiniMax H3 Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved. Fish Audio Drama 3: Built with Fish Audio. See [NOTICE](NOTICE).

---

*We make films with AI, and give away the software we use. Rather have our team make one for you? [valrynstudio.com/pricing](https://valrynstudio.com/pricing/).*
