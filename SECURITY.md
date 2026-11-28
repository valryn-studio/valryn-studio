# Security

## Report a Vulnerability

Please report privately, not in a public issue: open the **Security** tab of this repository and choose **Report a vulnerability**. We reply within a week and say what we will do.

Only the latest release is supported.

## What Valryn Assumes

Valryn is a single-user app for your own computer.
- It binds to `127.0.0.1` and refuses requests from other machines and other origins.
- It has no accounts or logins. Do not expose it to a network, through port forwarding, a tunnel or a reverse proxy.
- Provider keys stay in `data/` on your machine. They are never shown once saved and are redacted from errors.

Anything that breaks one of these assumptions is a vulnerability we want to hear about.

---

## 中文

请勿在公开 Issue 中报告安全问题。打开本仓库的 **Security** 页，选择 **Report a vulnerability** 私下提交，我们会在一周内回复。只支持最新版本。

Valryn 是单人本机应用：只监听 `127.0.0.1`，拒绝其他机器和其他来源的请求，没有账户，请勿暴露到网络。密钥只保存在本机 `data/` 中，保存后不再显示，错误信息中也会隐去。凡是打破这些前提的问题，都请告诉我们。
