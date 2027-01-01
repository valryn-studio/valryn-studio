<div align="center">

# Valryn Studio

**从剧本到成片，由你的编程智能体执导。**

免费开源。用自己的显卡渲染是 $0，用云端每秒约 1¢ 起。

[![最新版本](https://img.shields.io/github/v/release/valryn-studio/valryn-studio?style=flat-square&label=release&color=111111)](https://github.com/valryn-studio/valryn-studio/releases/latest)
[![Discord](https://img.shields.io/badge/Discord-111111?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/nTwQeFQ4kq)
[![YouTube](https://img.shields.io/badge/YouTube-111111?style=flat-square&logo=youtube&logoColor=white)](https://www.youtube.com/@valrynstudio-zh)
[![Apache-2.0](https://img.shields.io/badge/Apache--2.0-111111?style=flat-square)](LICENSE)

[下载](https://github.com/valryn-studio/valryn-studio/releases/latest) · [官网](https://valrynstudio.com/zh/) · [样片](https://valrynstudio.com/zh/demos/) · [使用指南](https://valrynstudio.com/zh/open-source/guide/) · [English](README.md)

<a href="https://valrynstudio.com/zh/features/"><img src="docs/screenshots/launch-zh.webp" alt="发布短片：输入一句话，经过设计、分镜和拍摄，变成一场剑与魔法的对决" width="100%"></a>

<sub>一句话，一部片子。<a href="https://valrynstudio.com/zh/features/"><b>▶ 播放完整短片，有声（1:18）</b></a></sub>

</div>

## 用 Valryn 制作

<a href="https://valrynstudio.com/zh/demos/"><img src="docs/screenshots/films.webp" alt="六部用 Valryn Studio 制作的影片画面：奇幻、动画、腕表广告、动作、纪录片和图书预告" width="100%"></a>

奇幻、动画、广告、动作、纪录片、图书预告。[观看样片 →](https://valrynstudio.com/zh/demos/)

## 制作流程

<table>
<tr>
<td width="62%"><img src="docs/screenshots/cast.webp" alt="两位角色的设定图" width="100%"></td>
<td><h3>设计</h3>角色、场景和道具都有设定图，每个镜头保持一致。</td>
</tr>
<tr>
<td width="62%"><img src="docs/screenshots/storyboards.webp" alt="以画面排列的一场戏，每张卡片一个镜头" width="100%"></td>
<td><h3>分镜</h3>先看到整场戏，再为视频花钱。</td>
</tr>
<tr>
<td width="62%"><img src="docs/screenshots/takes.webp" alt="素材库里的剑斗拍次" width="100%"></td>
<td><h3>拍摄</h3>智能体从忠实度、画面和动作给每条拍次打分，不达标的重拍。</td>
</tr>
</table>

**然后剪辑。** 配音、配乐和音效，调色、镜头质感、动态图形、最多 8 种语言的字幕和 4K 导出，都在一条时间线上完成。

软件里没有语言模型。你自己的智能体（Claude Code、Codex、OpenCode 等）读内置的拍片指南，调用和界面相同的本地 API。你也可以直接用软件界面操作。[全部功能 →](https://valrynstudio.com/zh/open-source/features/)

<img src="docs/screenshots/hero.webp" alt="剪辑界面：时间线上的动画短片，以及拍次、预览和调色" width="100%">

## 快速开始

1. **Windows：** 解压[最新发行版](https://github.com/valryn-studio/valryn-studio/releases/latest)，运行 `start.bat`。**从源码运行**（Node.js 22.19+、FFmpeg）：
   ```
   git clone https://github.com/valryn-studio/valryn-studio.git
   cd valryn-studio
   npm ci
   npm run setup:bundled
   npm run prod
   ```
2. 打开 http://127.0.0.1:3000。
3. 在“设置”里配置渲染平台（Windows 上也可一键安装内置本机 ComfyUI）。
4. 在安装目录之外新建项目文件夹，用编程智能体打开。
5. 把“设置 › 影片助手”里的提示词粘贴给它，告诉它要拍什么。

<details>
<summary><b>你需要什么</b></summary>

| 用途 | 要求 |
|---|---|
| 软件 | Windows 10 或 11；macOS 和 Linux 从源码运行 |
| 云端渲染 | FAL 或 RunningHub 密钥，或 Modal 账号 |
| 本机渲染 | NVIDIA RTX 30 系及以上，12 GB 显存（推荐 16 GB），32 GB 内存，约 40 GB 磁盘空间 |
| 用 Topaz Proteus 放大 | 自备 Topaz Video 软件和许可（也可改用 RTX Video Super Resolution） |
| 导演 | 编程智能体，或直接用软件界面 |

</details>

## 渲染平台

| 平台 | 运行位置 | 约计费用 @ 768p | 图像 | 视频 | 需要 |
|---|---|---|---|---|---|
| 本机 ComfyUI | 你的 NVIDIA 显卡 | **免费** | Qwen Image 2.1 | MiniMax H3 | RTX 30 系及以上，12 GB 显存；[配置要求](docs/LOCAL.md#system-requirements-local-comfyui) |
| [RunningHub](https://www.runninghub.ai) | 托管 ComfyUI | **约 1¢/秒** | Qwen Image 2.1 | MiniMax H3 | API 密钥；仅限图像、视频和配音 |
| [Modal](https://modal.com) | 你自己的云端 GPU | **约 3¢/秒** | Qwen Image 2.1 | MiniMax H3 | Modal 账号（每月 $30 免费额度）；[设置](modal/README.md) |
| [FAL.AI](https://fal.ai) | FAL 云端 | **6–10¢/秒** | GPT Image 2.6、Nano Banana 3 | MiniMax H3、HappyWan、Kling 4.5、Muse Video 2 | API 密钥；无需显卡和下载 |

上手最快的是 FAL：不用显卡，不用下载，只要一个密钥。[价格与速度 →](https://valrynstudio.com/zh/open-source/providers/)

> **模型许可。** Valryn 采用 Apache-2.0，但它调用的模型各有各的许可。MiniMax H3 的许可不适用于美国、欧盟、英国和韩国，模型和生成的内容都受此限制（在 FAL.AI 上标为可商用）。Breeze TTS 2 和 YuE2 仅限非商用，默认音乐模型 ACE Music v1 Flash 有自己的社区许可，Qwen Image 2.1 为研究许可。人脸修整所用的模型也仅限非商用。片子用到的每个模型，都请先读它的许可：[模型许可](docs/LOCAL.md#model-licences)。

## 文档与社区

- **文档：** [使用指南](https://valrynstudio.com/zh/open-source/guide/) · [安装与更新](docs/INSTALL.md) · [本机 ComfyUI 与模型](docs/LOCAL.md) · [自己的工作流](docs/PLUGINS.md) · [Modal](modal/README.md) · [性能测试](docs/BENCHMARK.md) · [拍片指南](guide/) · [API 操作](guide/ops.md) · [模型文件](config/models.json)（仓库内文档为英文）
- **社区：** [Discord](https://discord.gg/nTwQeFQ4kq)（求助、分享工作流） · [YouTube](https://www.youtube.com/@valrynstudio-zh) · [参与贡献](CONTRIBUTING.md)

提交改动前请运行 `npm run verify`，测试不会调用真实平台。

<details>
<summary><b>安全与负责任地使用</b></summary>

仅供本机单人使用。Valryn 只监听 `127.0.0.1`，拒绝非本机和跨源请求，没有账号系统，请不要暴露到网络上。密钥保存在 `data/`，保存后不再显示，并会从错误信息中抹去。见 [SECURITY.md](SECURITY.md)。

- **内容由你负责。** 未经同意，不要生成真人形象，不要克隆无权使用的声音，不要侵权或违法。内置音色由 Qwen3-TTS 合成设计，并非真人录音。
- **费用由你承担。** 估价与实际扣费可能不同，请核对平台账单。
- **不提供担保。** 软件按“现状”提供，请备份 `data/` 和你的项目文件夹；`packs/` 可以重新下载，`bundled/` 随安装提供。
- **与文中公司无关联**，包括 FAL、Modal、RunningHub、MiniMax、阿里巴巴（Qwen）、OpenAI、Anthropic、ComfyUI、HeyGen 等。商标归各自所有者。

</details>

<details>
<summary><b>致谢</b></summary>

感谢以下项目与服务：[ComfyUI](https://github.com/comfyanonymous/ComfyUI)、[MiniMax H3](https://huggingface.co/Comfy-Org)、[ACE Music](https://acemusic.ai)、[YuE2](https://github.com/multimodal-art-projection/YuE)、[Qwen Image 与 Qwen3-TTS](https://huggingface.co/Qwen)、[HunyuanVideo-Foley](https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley)、[ComfyUI-HunyuanVideo-Foley](https://github.com/phazei/ComfyUI-HunyuanVideo-Foley)、[ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS)、[ComfyUI-Breeze-TTS-2](https://github.com/saganaki22/ComfyUI-Breeze-TTS-2)、[Fish Audio Drama 3](https://huggingface.co/fishaudio/drama-3)（Built with Fish Audio）、[ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3)、[ComfyUI-RH-Drama-3](https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3)、BiRefNet、[SeedVR2](https://github.com/ByteDance-Seed/SeedVR)、[whisper.cpp](https://github.com/ggml-org/whisper.cpp)、[Whisper](https://github.com/openai/whisper)、[AuK](https://github.com/Tencent-Hunyuan/AuK)、[DeepFilterNet](https://github.com/Rikorose/DeepFilterNet)、[HyperFrames](https://www.npmjs.com/package/@hyperframes/core)、[FAL.AI](https://fal.ai)、[RunningHub](https://www.runninghub.ai)、[Modal](https://modal.com)。

</details>

## 许可

[Apache License 2.0](LICENSE)。便携版附带的程序各有许可，见 `THIRD_PARTY.txt`。

MiniMax H3 is licensed under the MiniMax H3 Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved. Fish Audio Drama 3: Built with Fish Audio. See [NOTICE](NOTICE).

---

*我们用 AI 拍片，并把自己用的制作软件免费开源。也可以交给我们来拍：[valrynstudio.com/zh/pricing](https://valrynstudio.com/zh/pricing/)。*
