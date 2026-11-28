# Valryn Studio

**从剧本到成片，交给你的编程智能体。在 ComfyUI 上跑最好的本地模型（$0），或用云端服务商，每秒成本约 1¢ 起。免费开源。**

[![官网](https://img.shields.io/badge/website-valrynstudio.com-111111?style=flat-square)](https://valrynstudio.com/zh/)
[![最新版本](https://img.shields.io/github/v/release/valryn-studio/valryn-studio?style=flat-square&label=release)](https://github.com/valryn-studio/valryn-studio/releases/latest)
[![Discord](https://img.shields.io/badge/Discord-社区-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/nTwQeFQ4kq)
[![YouTube](https://img.shields.io/badge/YouTube-%40valrynstudio--zh-FF0000?style=flat-square&logo=youtube&logoColor=white)](https://www.youtube.com/@valrynstudio-zh)
[![许可: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)

[官网](https://valrynstudio.com/zh/) · [English](README.md) · [15 部样片](https://valrynstudio.com/zh/demos/) · [功能介绍](https://valrynstudio.com/zh/features/) · [使用指南](https://valrynstudio.com/zh/open-source/guide/) · [安装](https://valrynstudio.com/zh/open-source/install/) · [疑难排解](https://valrynstudio.com/zh/open-source/troubleshooting/) · [常见问题](https://valrynstudio.com/zh/open-source/faq/) · [许可](LICENSE)

![在 Valryn Studio 里走一遍：剧本、画布、角色、拍次和剪辑](docs/screenshots/readme-demo.gif)

**`$0` 软件 · `4K` 导出 · `50` 种内置音色 · `8` 种字幕语言 · `394` 个动态图形模板**

Valryn Studio 把剧本变成设定图、分镜、视频镜头、配音、配乐和音效，再剪成一部调好色、混好音、配好字幕的片子。可以用自己的 NVIDIA 显卡渲染，也可以用云端，同一部片子里还能混用。

软件里没有语言模型。导演由你自己的编程智能体担任（Claude Code、Codex、OpenCode 等）：它读内置的拍片指南，调用和界面相同的本地 API。你也可以直接用软件界面操作。

### 观看：今晚交代，明早看片（1:42）

[![在 valrynstudio.com 观看演示短片](docs/screenshots/overnight.jpg)](https://valrynstudio.com/zh/features/)

*在 [valrynstudio.com/zh/features](https://valrynstudio.com/zh/features/) 观看完整演示短片，或在 [valrynstudio.com/zh/demos](https://valrynstudio.com/zh/demos/) 浏览 **15 部完整样片**（动作、奇幻、广告、动画、图书预告、音乐与纪录片，全部由 Valryn Studio 制作）。*

> **模型许可。** Valryn 采用 Apache-2.0，但它调用的模型各有各的许可。MiniMax H3 的许可不适用于美国、欧盟、英国和韩国，模型和生成的内容都受此限制（在 FAL.AI 上标为可商用）。Breeze TTS 2 和 YuE2 仅限非商用，Qwen Image 2.1 为研究许可。片子用到的每个模型，都请先读它的许可：[模型许可](docs/LOCAL.md#model-licences)。

## 制作流程

- **剧本。** 从一段描述开始。智能体先和你商定方案，再写剧本、定风格。支持 16:9 和 9:16。
- **设计。** 角色、场景和道具都有设定图，镜头有带评分的分镜，让角色在整部片子里保持一致。
- **拍摄。** 照着分镜或参考图生成拍次。智能体从忠实度、画面和动作打分，不达标的自动重拍；本机 CPU 上的 Whisper 核对每一句台词。
- **声音。** 50 种内置音色，支持设计或克隆音色、带人声或纯音乐配乐，以及对准画面的音效。
- **剪辑。** 一条时间线完成 J/L 剪辑、色彩匹配、LUT、394 个动态图形模板、去背景、4K 放大、样片批注、分轨、SRT 和最多 8 种语言。
- **内置护栏。** 渲染前先估价、单次上限与项目预算、付费任务不自动重试、项目保存在安装目录之外的普通文件夹、一个 JSON 文件即可接入自己的 ComfyUI/FAL 模型。

完整流程与全部功能：[valrynstudio.com/zh/features](https://valrynstudio.com/zh/features/) · [功能一览](https://valrynstudio.com/zh/open-source/features/)。

## 界面

| 剪辑 | 拍次与评分 | 角色设定图 |
|---|---|---|
| ![剪辑：预览、调色与时间线](docs/screenshots/assembly.jpg) | ![每条拍次都有评分](docs/screenshots/takes.jpg) | ![两张角色多角度设定图](docs/screenshots/characters.jpg) |

## 渲染平台

| 平台 | 运行位置 | 约计费用 @ 768p | 图像 | 视频 | 需要 |
|---|---|---|---|---|---|
| 本机 ComfyUI | 你的 NVIDIA 显卡 | **免费** | Qwen Image 2.1、Krea 2 Turbo | MiniMax H3 | RTX 30 系及以上，12 GB 显存；[配置要求](docs/LOCAL.md#system-requirements-local-comfyui) |
| [RunningHub](https://www.runninghub.ai) | 托管 ComfyUI | **约 1¢/秒** | Qwen Image 2.1、Krea 2 Turbo | MiniMax H3 | API 密钥；仅限图像、视频和配音 |
| [Modal](https://modal.com) | 你自己的云端 GPU | **约 3¢/秒** | Qwen Image 2.1、Krea 2 Turbo | MiniMax H3 | Modal 账号（每月 $30 免费额度）；[设置](modal/README.md) |
| [FAL.AI](https://fal.ai) | FAL 云端 | **6¢/秒** | GPT Image 2.5 | MiniMax H3、Seedance 2.5 | API 密钥；无需显卡和下载 |

上手最快的是 FAL：不用显卡，不用下载，只要一个密钥。完整价格与速度对比：[渲染平台与基准](https://valrynstudio.com/zh/open-source/providers/)。

## 快速开始

1. **Windows：** 解压[最新发行版](https://github.com/valryn-studio/valryn-studio/releases/latest)，运行 `start.bat`。**从源码运行**（Node.js 22+、FFmpeg）：
   ```
   git clone https://github.com/valryn-studio/valryn-studio.git
   cd valryn-studio
   npm ci
   npm run prod
   ```
2. 打开 http://127.0.0.1:3000。
3. 在“设置”里配置渲染平台（Windows 上也可一键安装内置本机 ComfyUI）。
4. 在安装目录之外新建项目文件夹，用编程智能体打开。
5. 把“设置 › 影片助手”里的提示词粘贴给它，告诉它要拍什么。

## 你需要什么

| 用途 | 要求 |
|---|---|
| 软件 | Windows 10 或 11；macOS 和 Linux 从源码运行 |
| 云端渲染 | FAL 或 RunningHub 密钥，或 Modal 账号 |
| 本机渲染 | NVIDIA RTX 30 系及以上，12 GB 显存（推荐 16 GB），32 GB 内存，约 40 GB 磁盘空间 |
| 用 Topaz Proteus 放大 | 自备 Topaz Video 软件和许可（也可改用 RTX Video Super Resolution） |
| 导演 | 编程智能体，或直接用软件界面 |

## 文档与社区

- **文档：** [使用指南](https://valrynstudio.com/zh/open-source/guide/) · [安装与更新](docs/INSTALL.md) · [本机 ComfyUI 与模型](docs/LOCAL.md) · [自己的工作流](docs/PLUGINS.md) · [Modal](modal/README.md) · [性能测试](docs/BENCHMARK.md) · [拍片指南](guide/) · [API 操作](guide/ops.md) · [模型文件](config/models.json)（仓库内文档为英文）
- **社区：** [Discord](https://discord.gg/nTwQeFQ4kq)（求助、分享工作流） · [YouTube](https://www.youtube.com/@valrynstudio-zh) · [参与贡献](CONTRIBUTING.md)

提交改动前请运行 `npm run verify`，测试不会调用真实平台。

## 安全

仅供本机单人使用。Valryn 只监听 `127.0.0.1`，拒绝非本机和跨源请求，没有账号系统，请不要暴露到网络上。密钥保存在 `data/`，保存后不再显示，并会从错误信息中抹去。见 [SECURITY.md](SECURITY.md)。

## 负责任地使用

- **内容由你负责。** 未经同意，不要生成真人形象，不要克隆无权使用的声音，不要侵权或违法。内置音色由 Qwen3-TTS 合成设计，并非真人录音。
- **费用由你承担。** 估价与实际扣费可能不同，请核对平台账单。
- **不提供担保。** 软件按“现状”提供，请做好备份。
- **与文中公司无关联**，包括 FAL、Modal、RunningHub、MiniMax、阿里巴巴（Qwen）、OpenAI、Anthropic、ComfyUI、HeyGen 等。商标归各自所有者。

## 许可

[Apache License 2.0](LICENSE)。便携版附带的程序各有许可，见 `THIRD_PARTY.txt`。

MiniMax H3 is licensed under the MiniMax H3 Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved. Fish Audio Drama 3: Built with Fish Audio. See [NOTICE](NOTICE).

## 致谢

感谢以下项目与服务：[ComfyUI](https://github.com/comfyanonymous/ComfyUI)、[MiniMax H3](https://huggingface.co/Comfy-Org)、[YuE2](https://github.com/multimodal-art-projection/YuE)、[Qwen Image 与 Qwen3-TTS](https://huggingface.co/Qwen)、[HunyuanVideo-Foley](https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley)、[ComfyUI-HunyuanVideo-Foley](https://github.com/phazei/ComfyUI-HunyuanVideo-Foley)、[ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS)、[ComfyUI-Breeze-TTS-2](https://github.com/saganaki22/ComfyUI-Breeze-TTS-2)、[Fish Audio Drama 3](https://huggingface.co/fishaudio/drama-3)（Built with Fish Audio）、[ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3)、[ComfyUI-RH-Drama-3](https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3)、BiRefNet、[SeedVR2](https://github.com/ByteDance-Seed/SeedVR)、[whisper.cpp](https://github.com/ggml-org/whisper.cpp)、[Whisper](https://github.com/openai/whisper)、[AuK](https://github.com/Tencent-Hunyuan/AuK)、[DeepFilterNet](https://github.com/Rikorose/DeepFilterNet)、[HyperFrames](https://www.npmjs.com/package/@hyperframes/core)、[FAL.AI](https://fal.ai)、[RunningHub](https://www.runninghub.ai)、[Modal](https://modal.com)。

---

*我们用 AI 拍片，并把自己用的制作软件免费开源。也可以交给我们来拍：[valrynstudio.com/zh/pricing](https://valrynstudio.com/zh/pricing/)。*
