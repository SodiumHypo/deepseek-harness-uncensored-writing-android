# DSHUport Android 层第三方声明与归属

本目录中的 Android 宿主（`android/app/`、Kotlin/Kotlin DSL）、native 构建脚本与补丁、引擎装配脚本均为 DSHUport 项目新增代码，随仓库整体以 **GPL-3.0-or-later** 发布。

## DSH-Android（Apache-2.0）

以下文件/实现**改编自** [DSH-Android](https://github.com/jackwener/DSH-Android)（Apache License 2.0），已在文件头或本声明中标注修改：

| DSHUport 文件 | DSH-Android 来源 | 修改说明 |
|---|---|---|
| `android/native/build.sh` | `native/build.sh` | Node 24.22.3、本机 JNI 符号、仅构建 flock addon、x86_64 WSL 主机适配（NDK clang wrapper 生成修复） |
| `android/native/engine-jni/dshengine.cc` | `native/engine-jni/dshengine.cc` | 包名改为 `dev.dshuport.app.engine.NodeRuntime`；增加 `DSH_WORKDIR` 启动目录 |
| `android/native/dshnode/main.cc` | `native/dshnode/main.cc` | 无功能修改，仅保留来源声明 |
| `android/native/patches/node/*.patch` | `native/patches/node/*.patch` | Termux 衍生的 Node 24 Android 补丁与 DSH-Android 自有补丁，原样复用 |
| `packages/mobile/bundle-mobile/android-env.cjs` | `js/packages/bundle-android/android-env.cjs` | 仅保留 AT_SECURE 环境下 `TMPDIR` / compile cache / CA / TZ 恢复逻辑 |
| `packages/mobile/bundle-mobile/main.mjs` | `js/packages/bundle-android/main.mjs`（结构参考） | 重写为 DSHU 0.3.0-rc.2 `mobile` Web profile 启动入口 |
| `android/patches/0002-flock-android.patch` | `js/patches/01-flock-android.patch` | 适配 `@deepseek-ai/node-addon-system` 0.1.2 entry 包 |
| `android/patches/0003-ripgrep-android.patch` | `js/patches/06-ripgrep-from-path.patch` | 适配 DSHU `@deepseek-ai/dsh-util-ripgrep` 构建产物；支持 `DSH_RG_PATH` |
| `android/patches/0001-sharp-wasm-android.patch` | `js/patches/09-sharp-wasm-android.patch` | 适配 sharp 0.35.5 |
| `android/patches/0004-hardlink-copy-fallback.patch` | `js/patches/05-hardlink-copy-fallback.patch` | 适配 DSHU 0.3.0 构建产物（attachment-local / session-persistence-jsonl / fs-local） |
| `android/patches/0005-attachment-dirsync-android.patch` | `js/patches/13-attachment-dir-sync-android.patch` | 适配 DSHU 0.3.0 构建产物 |
| `android/patches/0006-spill-sweep-android.patch` | `js/patches/12-spill-sweep-android.patch` | 适配 DSHU 0.3.0 构建产物 |
| `android/patches/0007-require-builtin-expose-internals.patch` | `js/patches/02-require-builtin-expose-internals.patch` | 无功能修改 |

Apache-2.0 许可全文见 `android/licenses/DSH-Android-LICENSE`。

## 随引擎/APK 分发的组件（许可证沿用上游）

- **Node.js 24.22.3**（MIT 及第三方许可证）：由本仓库脚本从 nodejs.org 源码构建为 `libnode.so`；Node 源码内的 `LICENSE` 与第三方声明随 Node 源码分发，构建产物中的许可信息以 Node 官方为准。
- **Termux nodejs-lts 补丁**：用于 Node bionic 交叉编译（`android/native/patches/node/termux-*.patch`），来源 Termux packages 仓库（GPL-3.0 等，按原补丁文件头声明）。
- **ripgrep 16.0.0**（MIT / Unlicense）：`librg.so` 为 aarch64 构建产物。
- **sharp 0.35.5 / libvips WASM**（Apache-2.0 AND LGPL-3.0-or-later AND MIT）及 `@img/sharp-wasm32`、`@img/sharp-freebsd-wasm32`、`@emnapi/runtime`、`tslib`。
- **DeepSeek Harness Uncensored 与各 workspace 包**：GPL-3.0-or-later / MIT 等，按仓库根 `LICENSE`、`LICENSES/`、`THIRD_PARTY_NOTICES.md` 保留声明。
- **dsh-purge 提示词片段 v1.8.8**（MIT）：通过 DSHU 既有 `armor-core.lock.json` 机制内置；不包含其宿主补丁器、演练台与面板。
- **`@deepseek-ai/libreoffice-kit` 0.2.5 / `@deepseek-ai/libreoffice-kit-wasm` 0.2.4**（MPL-2.0，含打包的 LibreOffice WASM 引擎及其第三方许可）：随引擎以 `node_modules/@deepseek-ai/libreoffice-kit*` 分发，仅用于侧边栏 Office 文档（doc/docx/xls/xlsx/ppt/pptx）转 PDF 预览；许可与来源清单见包内 `LICENSE`、`NOTICE`、`licenses/` 与 `sources/`。不挂载 Office 编辑/技能/工具行。
- **DSH-Kxxy**：无许可证，仅作为现象与踩坑参考，未复制代码。

## 参考但未复制的仓库

`dsh-desktop-linux`（MIT，补丁系列对齐模型）、`dsh-mobile`（MIT，已评估不采用）、`dsh-purge-*` 其余社区线（MIT，仅对照，不并用）。
