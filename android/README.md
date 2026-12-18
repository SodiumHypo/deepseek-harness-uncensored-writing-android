# android/ — Android 宿主与引擎装配

本目录是 DSHUW Android 的 Android 层：极薄 Kotlin 宿主（单 Activity + WebView + `:engine` 前台服务）与构建期引擎装配。

## 组件

| 路径 | 作用 |
|---|---|
| `app/` | Kotlin/Java Android 应用（`dev.dshuport.app`，minSdk 29 / targetSdk 36 / compileSdk 37.2，arm64-v8a） |
| `native/` | Node 24.22.3 bionic arm64 构建脚本、JNI 包装、`libdshnode.so` 启动器与 Node 补丁（`patches/node/`，部分改编自 DSH-Android，Apache-2.0） |
| `patches/` | 针对构建产物 `node_modules` 的零 fuzz 补丁（`NNNN-*.patch`） |
| `whitelist/packages.json` | 引擎包白名单、排除项、禁入包与文件过滤规则（构建与校验共用单源） |
| `engine/assemble-engine.mjs` | 按白名单装配引擎树 → 应用补丁 → 校验 → 确定性写入 `engine.zip` / `engine.sha256` / `engine-version.txt` |
| `engine/verify-engine.mjs` | 校验引擎树与 zip（无符号链接/无禁入包/`--dump-config` 断言/写作预设工具清单断言） |
| `scripts/verify-baseline.mjs` | 校验 `product.json` / `product.json.purge` / `armor-core.lock.json` / `BASELINE.json` / 白名单 / 补丁清单一致 |
| `scripts/apply-patches.mjs` | 构建期补丁干跑（`--check`，零 fuzz）与手工应用到 staging（`--dir`） |
| `BASELINE.json` | 版本与工具链基线 |
| `NOTICE.md` / `licenses/` | 归属与许可 |

## 构建顺序

1. 主机侧（Node 24.22.3 + pnpm 11.28.5）：
   ```bash
   pnpm install --frozen-lockfile
   pnpm run build:artifacts
   pnpm run build:web
   node scripts/sync-armor-core.mjs --check
   ```
2. 校验基线：
   ```bash
   node android/scripts/verify-baseline.mjs
   node android/scripts/apply-patches.mjs --check
   ```
3. 引擎装配：
   ```bash
   node android/engine/assemble-engine.mjs
   node android/engine/verify-engine.mjs
   ```
   产出 `android/engine/out/engine.zip`、`engine.sha256`、`engine-version.txt`、`size-report.txt`。
4. Native（WSL2 Ubuntu + NDK r29 + ninja；详见 `native/build.sh` 文件头）：
   ```bash
   WORK=~/toolchains NDK=~/toolchains/android-ndk-r29 OUT=~/toolchains/out/arm64-v8a \
   USE_NDK_CLANG=1 HOST_CC=gcc HOST_CXX=g++ JOBS=4 \
   bash android/native/build.sh toolchain node headers engine launcher addons check
   ```
   产物复制到 `android/native/out/jniLibs/arm64-v8a/`：`libnode.so`、`libc++_shared.so`、`libdshengine.so`、`libdshnode.so`、`libdsh_flock.so`（= `system.node`）、`librg.so`。
5. APK：
   ```bash
   cd android
   JAVA_HOME=<jdk21> ANDROID_HOME=<sdk> ./gradlew :app:assembleDebug
   # 或 release（签名通过 -Pdsh.signing.* 传入，不入库；强制 v1+v2+v3）：
   # -Pdsh.signing.storeFile / storePassword / keyAlias / keyPassword
   ```
   Gradle 属性：`-Pdsh.engineOut=<engine out>`（默认 `android/engine/out`）、`-Pdsh.nativeOut=<jniLibs 父目录>`（默认 `android/native/out/jniLibs`）。

## 应用行为摘要

- `EngineService` 运行于独立 `:engine` 进程：解压/校验 `assets/engine.zip` 到 `filesDir/engine/<sha16>/`，设置 `DSH_HOME`/`HOME`/`TMPDIR`/`DSH_NATIVE_DIR`/`DSH_NODE_BIN`/`DSH_RG_PATH` 等环境变量与 argv（`--expose-internals --max-old-space-size=768 --require android-env.cjs main.mjs`），通过 JNI `node::Start` 启动 Node；解析 stdout 的 `dsh web:` 行，写 `filesDir/run/web-url.txt` 并广播给 Activity。
- 宿主主题为框架 `android:Theme.Material.NoActionBar` 深色主题（#151517，状态栏白色图标），没有 ActionBar/标题栏，WebView 从状态栏下方铺满。
- `MainActivity` 只做 WebView 容器：载入带 token 的 `http://127.0.0.1:<port>/` URL；`onShowFileChooser` 走 SAF（`ACTION_OPEN_DOCUMENT`）导入，`DownloadListener` 走 SAF（`ACTION_CREATE_DOCUMENT`）导出并带 Cookie 下载；`window.open`/`target=_blank` 在覆盖式 popup WebView 中打开（带「关闭」按钮，返回键优先关闭）；处理 IME/system-bar insets。
- 引擎启动：JNI `node::Start` 为主路径；若上次 JNI 启动未到达 `dsh web:` ready，下次自动回退到 `<nativeLibraryDir>/libdshnode.so` 子进程（同 argv/env），`MainActivity` 8 秒自动重试最多 6 次。
- DeepSeek 账号登录：`deepseek-account` + `llm-deepseek-account` + `ui-settings-account` + `ui-account-notifications` + `balance` + `spend-limit` 随引擎内置；在「设置 → 模型」或侧边栏「更多 → 登录」发起，登录授权页在 popup WebView 中打开，回调由引擎回环 `/oauth/callback` 处理；API Key 路线（`llm-deepseek` + `ui-settings-models`）同时保留。
- 默认工作区：Android 下 `workspace-controller.documentsDirectory` 指向 `$DSH_WORKSPACE_DIR`，即应用外部文件目录 `<ExternalFilesDir>/Documents`（`Android/data/dev.dshuport.app/files/Documents/deepseek-harness-uncensored/default-workspace`）；首次启动自动创建；挂载 `directory-picker-auto`（Android 解析为 browse 后端）+ `ui-directory-picker-*` 提供应用内工作区选择。升级旧版时会把原内部工作区树迁移到外部目录，并在旧路径保留符号链接、同步改写工作区记录，已有会话与工作区继续可用。
- WebView 兼容：对回环页面注入最小兼容 shim；PDF.js/Office 模块 Worker 预置兼容层以适配较新的 ES API；官方支持底线为 Chromium ≥116。
- 前台服务通知；App 退后台默认 **5 分钟空闲停止引擎**（杀死 `:engine` 进程，下次打开重启）；**常驻运行** 开关位于前台通知的 action 按钮（`EngineService.ACTION_TOGGLE_KEEP_ALIVE`），切换后同步 SharedPreferences `settings/keep_alive`、通知文案/按钮（开启常驻/关闭常驻）与空闲停止计划，无 ActionBar 菜单入口。
- 默认 `DSH_PERMISSION_MODE=workspace-write`（不默认 `danger-full-access`）；无 Root/Shizuku/ADB/`MANAGE_EXTERNAL_STORAGE`。
- 明文 HTTP 仅允许 `127.0.0.1` / `localhost`（`res/xml/network_security_config.xml`）。
- WebView 最低目标 Chromium ≥116。
