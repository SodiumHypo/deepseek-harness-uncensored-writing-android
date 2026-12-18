# DSHUW Android

**DeepSeek Harness Uncensored · 写作专版 Android 移植**

DSHUW Android 是基于 [DeepSeek Harness Uncensored](https://github.com/Water-Run/deepseek-harness-uncensored)（DSHU `v2026.12.16.2`）与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`0.3.0-rc.2`）的 Android 写作向移植版：使用官方 Web 界面与极薄的 Kotlin WebView 宿主，在设备本地运行内嵌 Node 引擎，只保留写作 preset 与配套能力。

## 功能

- **写作模式**：写作 preset、`story/` 文风卡与设定集、写作资料注入、提示词组装、专注写作会话、写作记忆与输入预测。
- **侧边栏文档预览**：Markdown、纯文本、代码/JSON、HTML、图片、PDF、CSV/TSV；Office 只读预览支持 `doc`/`docx`/`xls`/`xlsx`/`ppt`/`pptx`（LibreOffice WASM 转为 PDF 预览，不提供 Office 编辑工具）。
- **DeepSeek 账号**：支持账号登录（OAuth）与 API Key，包含余额、消费限额与模型选择。
- **文件交换**：通过系统 SAF 导入/导出文件；面向前端的工作区文件浏览器；默认工作区位于应用外部文件目录 `Android/data/dev.dshuport.app/files/Documents/deepseek-harness-uncensored/default-workspace`。
- **精简宿主**：单 Activity + WebView + 独立 `:engine` 前台服务；支持后台空闲停止与可选常驻运行；不依赖 Root、Shizuku、ADB 或 `MANAGE_EXTERNAL_STORAGE`。

## 运行要求

- Android 10 及以上（API 29+），`arm64-v8a`
- 系统 WebView 基于 Chromium 116 或更高版本
- 首次启动需要一定存储空间用于解压内置引擎与 WASM 文档引擎

## 下载

从 [Releases](https://github.com/SodiumHypo/deepseek-harness-uncensored-writing-android/releases) 下载最新 APK 并安装。

## 源码与构建

本仓库包含完整对应源码：

- [android/README.md](android/README.md)：Android 宿主、引擎装配、白名单与原生构建说明
- [android/NOTICE.md](android/NOTICE.md)：第三方组件与许可归属
- [packages/mobile/bundle-mobile/](packages/mobile/bundle-mobile/)：`mobile` profile bundle

## 许可证

本项目基于 DSHU 与 DeepSeek Harness，按 **GPL-3.0-or-later** 发布；详见根目录 `LICENSE`、`LICENSES/`、`THIRD_PARTY_NOTICES.md` 以及 `android/NOTICE.md`、`android/licenses/`。对外分发 APK 时请同时提供对应源码与许可文本。
