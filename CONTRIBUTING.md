# Contributing

Thanks for helping. Bug reports, fixes, new workflows and translations are all welcome.

## Report a Bug

Open an [issue](https://github.com/valryn-studio/valryn-studio/issues) with:
- what you did, what you expected, and what happened instead
- your provider (Local, FAL.AI, Modal or RunningHub) and your GPU, if it is a render problem
- the error from the app or from **Activity**. Keys are redacted from errors, but check before you paste.

Security problems go to [SECURITY.md](SECURITY.md), not to an issue.

## Run It From Source

You need Node.js 22.19 or newer and FFmpeg.

```
npm ci
npm run dev
```

Open http://127.0.0.1:3000. More in [docs/INSTALL.md](docs/INSTALL.md).

## Send a Change

1. Keep it to one fix or one feature.
2. Run `npm run verify` (typecheck, tests, build). Tests mock every provider, so they need no keys or GPU, and they cost nothing.
3. Open a pull request saying what changed and why.

**How a pull request lands.** Valryn is built in a working repository and released here, one commit per version. We apply your patch there, and it ships in the next release with your name in the release notes. Then we close the pull request with a link to that release. Closed means merged.

## Add Your Own Model

A ComfyUI workflow or a FAL endpoint is one JSON file: [docs/PLUGINS.md](docs/PLUGINS.md). Name the model's licence in your pull request.

## Licence

By sending a contribution you agree it is licensed under the [Apache License 2.0](LICENSE), like the rest of Valryn.

---

## 中文

欢迎报告问题、修复错误、添加工作流或改进翻译。

- **报告问题：** 开一个 [Issue](https://github.com/valryn-studio/valryn-studio/issues)，写明操作步骤、预期结果和实际结果，以及使用的渲染方式（本地、FAL.AI、Modal 或 RunningHub）和显卡。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。
- **从源码运行：** 需要 Node.js 22.19 以上和 FFmpeg。运行 `npm ci` 和 `npm run dev`，然后打开 http://127.0.0.1:3000。
- **提交修改：** 每个 Pull Request 只做一件事，提交前运行 `npm run verify`。测试会模拟所有渲染服务，不需要密钥或显卡。
- **合并方式：** Valryn 在工作仓库中开发，每个版本在这里发布一次。你的补丁会随下一个版本发布，发布说明会写上你的名字。之后我们会关闭这个 Pull Request 并附上版本链接。关闭即表示已合并。
- **许可：** 你提交的内容按 [Apache License 2.0](LICENSE) 授权。
