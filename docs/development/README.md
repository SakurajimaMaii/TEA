# TEA 开发文档

> 本目录只收录**已确认的开发内容**，且以**代码实际行为**为准。建议、讨论过程、未定事项不写进来；
> 待定项集中在 `decisions.md` 末尾。讨论过程稿在 `docs/temp/`，已由根目录 `.gitignore` 排除。

## 项目一句话

TEA（Test Engineer Anything）：面向 App 的自动化测试与操作框架，v0.1.2 对外开放 Android 与 iOS 模拟器（iOS 真机保留为内部 WIP）。
给 Agent 用的设备驱动层 —— 观察、动手、再看、留证据，而不是给人写的脚本框架。

## 组成部分

| 部分 | 位置 | 职责 |
|---|---|---|
| TEA MCP | `mcp_server/` | 对 Agent 暴露 **5 个顶层工具**（`preflight`、`landing`、`tea_get_api_reference`、`tea_run_code`、`tea_reset`），统一纯 `content[]` 返回协议（无 `outputSchema` / `structuredContent`），内置隔离持久 TS/JS 代码运行器与 `TeaKernel` 内核（会话、观察、动作、应用生命周期、视觉定位与本地 App Map 查询） |
| 测试 APK | `apps/android-helper/` | 无头纯原生设备侧执行层（无 Activity/AndroidX/Compose/前台通知；19 条 HTTP 路由含 `POST /action_boundary`，宿主机经 `adb forward tcp:0 tcp:18888` 动态分配端口，无 Token 时 `setServiceInfo(eventTypes = 0)` 零 Binder 唤醒，正常 `/landing` 立刻 `disableSelf()` 停机，异常断连 30 分钟零轮询被动空闲自动停机）：无障碍能力、手势、`BAD_REQUEST` → HTTP 400、`GET /ping` 附带实时显示尺寸/旋转、纯已聚焦 `POST /text`（`service.findFocus(FOCUS_INPUT)` 跨多窗口精准查焦点 + `ACTION_SET_TEXT`）、`click(selector)` 默认 `0ms`（上限 `500ms`）且强制 `visibleOnly`、`/find_elements` 支持 `visible_only` 与 `X-Tea-Width`/`X-Tea-Height` 响应头、IME Z 层级遮挡修正、同边界幽灵节点去重与多匹配默认 `index=0` 告警、全屏截图（独立 `screenshotExecutor`）与紧凑树 dump（始终剔除无障碍覆盖层，默认保留全部应用窗口、弹窗、权限框、输入法与聚焦的系统面板、仅剔除未聚焦的系统窗口如常驻状态栏/导航栏，多窗口 Z-order 排序与 `[window ...]` 头、方向性 `clipped=<edges>` 与 `... off-screen <dir>` 折叠，不对外输出 `scroll=`/`scrollable`） |
| iOS Helper | `apps/ios-helper/` | 轻量 Swift XCTest 协议壳（产物名 **`TeaHelper`**，`dev.tea.helper.*`，`/ping` 返回 `service: "tea-helper"` 且省略 `tokenSet`）+ 内嵌固定版本 `WebDriverAgentLib.framework` 核心设备引擎与 `FBHTTPServer` 传输层（构建期经 `scripts/ensure-wda.sh` 按需拉取缓存，由 `TEAWDABridge` / `TEAWDAHttpServer` 直接委托，复用 `FBHTTPServer` HTTP/1.1 Keep-Alive 与 `standalone:YES` 无锁后台截屏/`/landing` 路由，不启动 `FBWebServer`，详见 `helper-protocol.md` 与 `storage.md`；含 `Packages/TeaIosCore`、`Host/`、`Runner/`、`TeaHelper.xcodeproj`、`scripts/build-simulator.sh`、`scripts/build-device-unsigned.sh` 与 `scripts/smoke-simulator.mjs`）：严格 `127.0.0.1` 环回/USB 转发 HTTP 协议（19 条路由，含 `POST /action_boundary` 与非阻塞 `GET /accessibility_ready` 支持可选 `?app_id=...` 区分 `kAXErrorServerNotFound` 与 `0.35s` 探针超时、仅限 `kAXErrorServerNotFound`/无障碍未就绪的 `app_not_ready` 快速拦截，`kAXErrorIPCTimeout` 如实报 HTTP 408 `timeout`，全部 18 个 `HelperErrorCode` 穷尽映射非 200 状态码，零隐式降级且全路由返回语义原因 + 简短错误名的纯事实 `detail`，含 `/text` → `set_text_failed`、`/key` → `key_failed`）、`preflight` 启动前清理旧 Runner 与 `landing`/`dispose()` 异步等待进程退出（零后台 Runner 残留）、WDA `FBFailureProofTestCase` 与 `FBConfiguration` 空闲静音、WDA `FBScreen` + 前景 `activeApp.interfaceOrientation` + `FBAdjustDimensionsForApplication` 显示尺寸与方向（零 SpringBoard AX IPC）、WDA `FBElementTypeTransformer` 控件短类型映射、O(1) 屏中 OS Hit-Test 覆盖探针（`TEAIsSpringBoardCoveringCenter()`，常态普通 App `/tree` 零 SpringBoard AX 树遍历）与仅在 SpringBoard 前台时区分 TCC 弹窗与主屏的 2 属性有界探针（`TEASpringBoardHasBlockingAlert()`）、P0 SpringBoard TCC 权限弹窗前景保活（`TEALastForegroundEntry` + `XCUIApplication.state` + `fb_limitedAccessPromptApplication` 严格非空阻塞覆盖层门控，作用于 `captureSnapshotContext` 与 `GET /state`，`pressHome` / 回主屏 / `terminateApplication` / `/landing` 驱逐缓存）、单趟 `captureSnapshotContext`（会话级 `pid -> bundleId` 缓存 + `TEALastForegroundEntry` 快速路径）与 `FBXCAXClientProxy` 直连 AX 快照与短超时（`.focused` 仅读 `hasKeyboardFocus`，模拟器与真机 `.xctestrun` 均设 `SystemAttachmentLifetime`/`UserAttachmentLifetime = keepNever` + `DisableDiagnosticScreenshots`）+ 后置遍历预算、无阻塞 `GET /state` 与 `TransientEventBuffer` `app_changed` 事件（`POST /action_boundary` 同步重置 `activeBannerTexts`）、`GET /tree` 与 `POST /find_elements` 原子 `X-Tea-Active-App`/`X-Tea-Width`/`X-Tea-Height` 响应头（`/find_elements` 支持 `visible_only`）、`.app/` 与 9 类 Apple 宿主机/沙盒根路径绝对文件 `id` 共享前缀剥离（`normalizeIdentifier`）、基于原生 `fb_uid` 的 `@eN` 短元素引用与 `ElementRefRegistry` 实时核验（失活报 HTTP 409 `stale_element`）、`click` 默认 `0ms`（上限 `500ms`）与 Host `30_000ms` HTTP 预算基线（超时常量见 `mcp_server/src/device/ios/helper-client.ts` 单一真源）、同边界幽灵节点去重与多匹配默认 `index=0` 告警、`WindowPartitioner.splitApplicationWindows` 原生多 `UIWindow` Z-order 自顶向下拆分（移除合成 `[window type=ime]`，剔除空 HUD 壳与屏外硬件键盘 `UIRemoteKeyboardWindow`）与 WDA `FBKeyboard` 可见性语义、点击期单点 OS Hit-Test 遮挡校验（`FBActiveAppDetectionPoint` + `OcclusionChecker.evaluateHitTest`，`/tree` 零开销、透明穿透浮窗与同窗口子视图零误报）、WDA `fb_pressDragEventFromPoint:` 防飞滚滑动（`pressDuration = 0.0` + 终点 `0.18s` 停顿纯派发，不附加额外稳态强等）与 `FBXCTestDaemonsProxy` 触控、纯已聚焦 `FBTypeText` 文本输入、`FBScreenshot` + 委托 WDA `FBImageProcessor` 单次 `ImageIO` 方向归一 JPEG 截屏、`FBPasteboard` 纯派发剪贴板、`XCUIDevice+FBHelpers` URL/Home 键、诚实报错应用终止、iOS 18+ 独立系统权限弹窗归并、锁屏检测与 `.ips` Crash/Watchdog 诊断（v0.1.2 运行时对外 `EXPOSED_PLATFORMS` 开放 `"android"` 与 `"ios-simulator"`，`"ios-device"` 保留为内部 WIP 暂不在 MCP `PlatformSchema` 或 GitHub Release 暴露；`TeaHelper.xcodeproj` Release 配置启用 `-Osize` / `wholemodule` / `GCC_OPTIMIZATION_LEVEL=s` / `DEAD_CODE_STRIPPING` / `STRIP_STYLE=non-global` / `STRIP_SWIFT_SYMBOLS` / `SYMBOLS_HIDDEN_BY_DEFAULT` / `DEBUG_INFORMATION_FORMAT=dwarf` / `ENABLE_TESTABILITY=NO`，`build-simulator.sh` 默认 Release 构建并支持 `--package <out-dir> [--version <ver>]` 打包通用双架构 `tea-ios-helper-simulator-v<ver>.zip` 与 `.sha256`；归档层统一收口为 `-ios`） |
| Jev 集成与兼容层 | `mcp_server/src/jev/`、`vision.ts` | 内置 `adapter/` 统一适配官方 `@typesafe-ai/sdk`（`typesafe`）与 `@openrouter/sdk`（`openrouter`），负责图片缩放校验、预览头注入与 `tea.fastFindByImage` 亚秒级纯视觉元素定位（单目标快捷或 1..8 并发命名目标，复用 `ScreenshotHandle` 并直连 `tea.click`） |
| 任务目录 | `mcp_server/src/run-dir.ts` | 创建本轮任务目录，保存全链路 `trace.jsonl`、`shots/` 实拍截图、`trees/` 界面树快照与 `logs/` 崩溃/ANR/Watchdog 日志（`landing` 与会话替换均永久留存） |
| TEA Skill | `skills/tea/` | 整合开场测试方案确认门、5 工具 + `tea_run_code` 测试执行、三层观察与遇阻询问流程及结果交付（档案维护直接引用 `tea-archive`，`tea.*` 签名与编排模式由 `tea_get_api_reference` 提供单一真源） |
| TEA 档案 Skill | `skills/tea-archive/` | 独立负责 Page/Feature 两层 App 档案建档、单页 `## 测试注意` 与 `notes/general.md` 作用域分流、整理与 `check_notes.py` 自检 |

仅有一个 TypeScript / Node.js 22+ `tea-mcp` 服务（通过 `npx -y tea-mcp` / `node mcp_server/dist/main.js` 启动），Jev 视觉兼容层已内聚至 `mcp_server/src/jev/adapter/`。语义树与视觉两条路线共存，严格遵守诚实工程哲学（P0 最高优先级）；独立 `jev_mcp/` 与旧版 Rust 实现均已移除。

## 当前状态

- MCP 顶层工具：**5 个**（对外 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]`，`ios-device` 保留为内部 WIP；内含 `tea_run_code` 全局 `tea.*` 19 个异步方法：18 个通用 + iOS 专属 `isAccessibilityReady`，见 `mcp.md`）
- helper 协议：Android 为 HTTP over `adb forward`（19 条路由，含 `POST /action_boundary`），iOS 模拟器（及内部 WIP 真机）共享 HTTP 协议（19 条路由，含 `POST /action_boundary`），见 `helper-protocol.md`
- 预编译分发与 CI / Release 流水线：
  - **零源码终端体验**：`tea-mcp` 内置签名 Android Helper APK；iOS Simulator 预编译包 `tea-ios-helper-simulator-v<ver>.zip` 随 GitHub Release 分发并附带统一 `SHA256SUMS.txt`（绝不打包进 npm `tea-mcp`），由 `mcp_server/src/device/ios/release-assets.ts` 按 `TEA_RELEASE_BASE_URL`（默认 `https://github.com/cipherTing/TEA/releases/download/v<ver>`）下载、强制校验 SHA-256 并原子解压至 `~/.TEA/ios-helper/releases/v<ver>/simulator/`。
  - **CI（`.github/workflows/ci.yml`）**：覆盖 `main` 与 `dev/**`，并行运行 `verify`（`ubuntu-latest`）、`android-helper`（`ubuntu-latest`）与 `ios-helper`（`macos-26`：`swift test`、`build-simulator.sh --package`、`.sha256` 校验、解包至仓库外并安装至实时启动的 iPhone 模拟器运行 `smoke-simulator.mjs`）。
  - **Release（`.github/workflows/release.yml`）**：3-job 流水线——并行 `build-android`（`ubuntu-latest`，签发非 Debug APK）与 `build-ios`（`macos-26`，打包 `tea-ios-helper-simulator-v<ver>.zip` 并跑真模拟器冒烟门禁），汇聚至 `publish`（`ubuntu-latest`，调用 `scripts/stage-release.mjs --ios-simulator-zip`、校验 npm tarball 禁止夹带 `.zip`/`.ipa`/密钥、校验 `SHA256SUMS.txt` 完整覆盖 APK / iOS Simulator zip / Skills zip、OIDC 发布 `tea-mcp` 并创建 GitHub Release）。
- 工作目录与运行配置，见 `storage.md`
- helper 侧已实现但未暴露到 MCP 的动作：`double_tap` / `drag` / `pinch`
- 调用者文档：`skills/tea/` 负责测试执行、探索与结果交付，`skills/tea-archive/` 独立负责 App 档案建档、维护与整理。地图与探索方法平台中立，执行端的已支持范围仍见 MCP 工具说明。
- 未实现：`app_state`（`openUrl` 已实现；退后台/切回通过 JS `pressKey("home") + setTimeout + openApp` 组合实现）

## 从源码构建（贡献者）

需要 Node.js `>= 22`、JDK 17 与 Android SDK（iOS 需 macOS + Xcode；iOS 构建脚本会自动调用 `apps/ios-helper/scripts/ensure-wda.sh` 拉取并缓存固定版本 `appium/WebDriverAgent` `v16.15.3` 至 `~/.TEA/cache/WebDriverAgent/v16.15.3`，离线可设 `TEA_WDA_DIR=/path/to/WebDriverAgent`）：

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
# 可选（macOS，iOS 模拟器）：构建 Release 模拟器 Helper（--package <dir> [--version <ver>] 可打通用双架构发布包）
# bash apps/ios-helper/scripts/build-simulator.sh
# 可选（macOS，内部 WIP iOS 真机）：构建未签名 arm64 Helper .ipa
# bash apps/ios-helper/scripts/build-device-unsigned.sh
npm link --workspace=tea-mcp
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

链接完成后，在 MCP 配置中将 `"command"` 改为 `"tea-mcp"`（移除 `"args"`）即可使用本地构建版本；提交前运行 `npm run verify` 与对应平台 Helper 单测。

## 文件

| 文件 | 内容 |
|---|---|
| `architecture.md` | 执行框架的职责、数据流和失败处理 |
| `mcp.md` | MCP 工具清单：入参、默认值、返回值、行为约定 |
| `helper-protocol.md` | MCP ↔ Android APK / iOS Helper 的 HTTP 协议：鉴权（Android Token / iOS 环回无 Token）、路由、错误码、截图、手势 |
| `storage.md` | 工作目录、任务文件与环境变量 |
| `repo-layout.md` | 仓库结构与分层 |
| `decisions.md` | 已确认决策、明确不做项、待做、待定 |

## 代码要求

- MCP 层与具体实现严格隔离；工具只经过平台适配层抽象。
- 使用官方 MCP TypeScript SDK v2（`@modelcontextprotocol/server` 高层 `McpServer.registerTool` + `serveStdio`，客户端测试使用 `@modelcontextprotocol/client`），不引第三方二次封装。
- 工具参数与语义平台中立；仅平台专属概念才出现平台词汇，且必须标注适用范围。

## 研究参考

长期保留的研究参考放在 `docs/research/`，与本目录的已实现开发说明分开：

- [App Map 图谱与执行设计调研](../research/app-map-graph-and-execution-design.md)：记录两层 App 地图拓扑与执行编排的调研设计背景。
- [iOS 自动化测试生态与底层技术客观调研存档](../research/ios-automation-ecosystem-survey.md)：高星活跃 iOS 自动化项目技术差异、4 条底层机制、模拟器与真机分发模式及双端无障碍差异客观记录（不含选型倾向）。
- [iOS 模拟器底层机制、分发模式与轻度界面树深度调研报告](../research/ios-deep-dive-mechanisms-distribution-tree.md)：基于 Context7 与源码核查的 Maestro、Appium/WDA、`mobile-mcp`/`devicekit-ios`、Midscene、AXe 机制实证（不含选型倾向）。
- [iOS 真机自动化架构深度剖析与评估](../research/ios-real-device-architecture-comparison.md)：深度拆解 Mobile-MCP（`mobilecli` + `devicekit-ios`）、Appium（`xcodebuild` / `devicectl` / `appium-ios-remotexpc`）及其他主流活跃真机方案的底层机制、优劣差异与 TEA 融合视角评估。
- [TEA iOS 适配对齐清单](../research/ios-alignment-tracker.md)：记录 iOS 模拟器与真机已落地共识、平台分叉边界及后期发版待议项。
- [Jev-ultrafast 的历史维护与状态回填](../research/jev-ultrafast-history.md)：记录上游源码做法与 TEA 后续候选设计，不代表短流程执行器已经实现。
- [TEA 测试 Skill 的调研依据](../research/tea-skill-sources.md)：保留工作流与 fast 使用案例的来源及改写边界。

## 调用者 Skill

面向 TEA 使用者的交付 Skill 保存在 `skills/`，分为 [TEA 自动化测试 Skill](../../skills/tea/SKILL.md)（开场确认门、测试执行、[测试结果交付](../../skills/tea/references/test-results.md) 与 Helper 准备脚本 [setup-helper.mjs](../../skills/tea/scripts/setup-helper.mjs)，支持 `android` 与 `ios-simulator` 并在零源码环境下自动下载校验 GitHub Release 预编译 iOS 模拟器包）与独立的 [TEA App 档案建档与整理 Skill（`tea-archive`）](../../skills/tea-archive/SKILL.md)（附带 [App 地图节点、连接与维护](../../skills/tea-archive/references/app-map.md)、[页面与功能档案完整示例](../../skills/tea-archive/references/examples.md) 和 [笔记自检脚本](../../skills/tea-archive/scripts/check_notes.py)）。仓库维护用的通用 `wikilink`、`pre-commit-audit` 与 `release-checklist` Skill 保留在 `.agents/skills/`，不作为交付依赖。

测试前先查当前 App 的存档，利用已有页面与路径减少重复寻找和准备。首次建档后集中确认尚缺的账号资料与初始探索范围，有明确测试目标时先补通向该目标的页面。每次测试和探索继续更新地图，测试要求与结果随运行保存。调研来源见 [调研记录](../research/tea-skill-sources.md)。
