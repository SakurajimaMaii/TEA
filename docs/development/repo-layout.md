# 仓库结构

## 当前实际结构

```text
TEA/
├─ package.json                # npm workspaces 根配置（Node.js 22+ ESM, TypeScript strict, Vitest）
├─ mcp_server/src/
│  ├─ main.ts                  # `tea-mcp` bin stdio 启动入口（官方 SDK v2 `serveStdio` 双时代入口与退出清理）
│  ├─ mcp.ts                   # 官方 MCP SDK v2 `McpServer` 装配、5 工具注册、`SERVER_INSTRUCTIONS` 与连接关闭/遗留 roots 处理
│  ├─ abort.ts                 # AbortSignal 合并、AsyncLocalStorage 当前请求信号与共享 abortableSleep
│  ├─ tools.ts / params.ts     # 5 个顶层 MCP 工具声明式 `registerTool`（Zod v4 Standard Schema、纯 content[] 返回）、对外 2 值 `PlatformSchema`（`EXPOSED_PLATFORMS = ["android", "ios-simulator"]`，`ios-device` 保留为内部 WIP 不在 `tools/list` 暴露）、共享 validateOpenUrl 与严格 camelCase 白名单校验
│  ├─ guidance.ts              # <=600 chars SERVER_INSTRUCTIONS 与平台感知的 tea_get_api_reference 生成器（ios-simulator / ios-device 共享单一真源分段，错误恢复速查表由 failure.ts 单一真源派生）
│  ├─ kernel.ts                # 主进程单一真值执行内核 TeaKernel（19 个 tea.* 异步方法：18 个通用含纯已聚焦 typeText + iOS 专属无状态 isAccessibilityReady(appIdOrOpts?)；异步 getCapabilities() 含 ios-simulator hardwareKeyboardConnected；click 支持选择器、iOS 专属 `@eN` 元素引用与坐标，严格校验 `timeoutMs` 0..500ms（越界报 invalid_argument）并记录显式 timeoutMs/ref 至 trace、openApp/pressKey 对象形态拒绝多余第二参数、动态 capabilities 校验、透传 Helper SimpleResponse.warning 至 ActionResult.warning、统一 swipe 优先复用 displayMetrics() 且 within 选择器透传 visible_only: true、findElements 消费 provider.findElements 原子头、waitTransient、fastFindByImage、uiTree 原子单次抓树 + 500ms 节流（除 setClipboard 外 UI 变更动作重置计时器）与落盘、screen_geometry_changed 失效几何缓存、全链路零字符串截断 sanitizeTraceValue 等）
│  ├─ repl/
│  │  ├─ transpile.ts          # TS 语法校验/类型擦除 + 持久顶层绑定重写
│  │  ├─ worker-source.ts      # env: {} 隔离子进程（node:vm、禁 eval/Function、global tea/parseTree/setTimeout/inspect/console）
│  │  └─ manager.ts            # Worker 调度、超时 SIGKILL、零截断 trace.jsonl（code/inspected_text/error 原样落盘）、Run 级 timeline 渲染（含动作 warning、非动作调用 durationMs、连续 isAccessibilityReady ready=false 轮询折叠、inspect 附图按需读盘内联插块）与 <system-reminder>
│  ├─ server.ts / session.ts   # 服务状态组合、SessionManager（DeviceProvider 工厂解耦、start() 记 pendingReplacedRunDir + await prev.close() + onReplaced 重置 REPL 后再 prepare() 与 stopAsync()）、issuedShots 句柄白名单、clockOffsetMs 校准、currentPage/eventBaselinePage 隔离、iOS trackedPackages 解耦、orientation_changed 几何失效、trace.jsonl event 保留 event_epoch_ms 与完整未截断 detail 及诊断日志落盘
│  ├─ device/                  # 平台中立 DeviceProvider 契约与平台适配实现
│  │  ├─ types.ts              # 内部 `TARGET_PLATFORMS` (3 值) + 对外 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]` (`ExposedPlatform`)、OsFamily (android/ios)、platformOsFamily/isIosPlatform/normalizeOsFamily、PlatformCapabilities（含 supportsElementRef）、可选钩子 runtimeInfo/displayMetrics/findElements、TreeCaptureResult/normalizeTreeResult、Connection（可选 token，仅 AndroidConnection 必选）
│  │  ├─ helper-http.ts        # 共享 Helper HTTP 纯事实错误解析（含 HTTP 408 / timeout -> DeviceError.timeout）、computePerformBudgetMs（默认等待 0ms，Android 基线 6000ms / iOS 基线见 helper-client.ts 单一真源）与 parseScreenshotResponse
│  │  ├─ setup.ts              # 统一 Helper 准备引擎（供 setup-helper.mjs 驱动 Android APK 安装/升级与 iOS Simulator Release 自动下载校验或本地构建与预装；内部 WIP iOS Device 经内部 `runHelperSetup({ platform: "ios-device" })` 重编/重签与装机）
│  │  ├─ android.ts / android-input-monitor.ts  # AndroidProvider（HTTP 19 条路由含 POST /action_boundary + X-Tea-Token + `adb forward tcp:0 tcp:18888` 动态宿主机端口 + ADB + selectAndroidDevice + displayMetrics/findElements 响应头 + 零单行截断 Crash/ANR 日志采集 + 后台只读人工输入采集 + dispose() 补发 best-effort /landing 并清理动态 adb forward）
│  │  └─ ios/                  # 高内聚 iOS Provider 模块群
│  │     ├─ index.ts           # 统一导出 IosSimulatorProvider、IosDeviceProvider 与共享类型
│  │     ├─ process.ts         # 子进程/端口/JSON 解析与异步 terminateRunner（SIGTERM -> 2s -> SIGKILL 等待彻底退出）
│  │     ├─ jpeg.ts            # JPEG SOF 像素尺寸解析
│  │     ├─ helper-client.ts   # 共享 iOS Helper HTTP 客户端与超时常量单一真源（19 条路由，含 POST /resolve_ref 与 POST /action_boundary，无 Token 环回协议，校验 /ping service==="tea-helper" 并支撑 displayMetrics，`waitForPing` 清理未读非 2xx 响应体，抓树/选择器/引用/手势 30_000ms 与就绪探测 6_000ms HTTP 预算基线，含 GET /accessibility_ready?app_id=...、`GET /tree` 与 `POST /find_elements` 原子头（X-Tea-Active-App/X-Tea-Width/X-Tea-Height）解析与设备真实时钟读取）
│  │     ├─ ips.ts             # 参数化 .ips Crash/Watchdog 扫描器（Simulator platform=7 / Device platform=2，与 trackedPackages 解耦并经 isTeaHelperAppId 自排除 TEA Helper）
│  │     ├─ release-assets.ts  # iOS Simulator GitHub Release 预编译包下载单一真源（动态读 package.json 版本、支持 TEA_RELEASE_BASE_URL、`SHA256SUMS.txt` 强制校验、原子解压至 `~/.TEA/ios-helper/releases/v<ver>/simulator/`）
│  │     ├─ simulator-build.ts # iOS Simulator 本地源码哈希缓存与预编译 Release 目录探测（`resolvePrebuiltSimulatorReleaseDir`；源码哈希与 build-simulator.sh 字节对齐）
│  │     ├─ simulator-provider.ts # IosSimulatorProvider（platform = "ios-simulator"，启动前 simctl terminate 清理旧 Runner，runtimeInfo() 实时读 ConnectHardwareKeyboard，dispose() 幂等守卫 + await terminateRunner）
│  │     └─ device/            # （内部 WIP，v0.1.2 暂未在 MCP 开放）iOS 真机专属层（零编译重签 + 纯 Node.js usbmuxd + devicectl）
│  │        ├─ resigner.ts     # .mobileprovision 解析、有效证书筛选、具体 Bundle ID 推导（默认 dev.tea.helper.uitests.xctrunner）与保留内嵌 WebDriverAgentLib.framework 的由内向外 codesign 重签缓存
│  │        ├─ usbmuxd.ts      # 纯 Node.js /var/run/usbmuxd plist v1 本地端口转发（USB 优先、htons、粘包无损透传）
│  │        ├─ devicectl.ts    # xcrun devicectl 封装（临时 --json-output、锁屏检查、装包/启停、残留 Runner 进程清理、系统崩溃日志拉取）
│  │        └─ device-provider.ts # IosDeviceProvider（platform = "ios-device"，无 Token 环回协议、启动前残留 Runner 清理、dispose() 异步等待退出与 iOS 27+ 零编译双重 keepNever xctestrun 派发）
│  ├─ observation.ts           # 轻量最新观察尺寸 geometry 与 clearGeometry()（用于坐标/滑动/视觉几何守卫，方向或尺寸变化时失效）
│  ├─ text.ts                  # portablePattern 正则转译、truncateChars 与树头尺寸解析
│  ├─ tree-parser.ts           # 紧凑树解析单一真源（将 ios/ios-simulator/ios-device 归入 iOS 分支、解析可选 `@eN` ref、多窗口 [window ...] 及 ParsedUiWindow.roots/.find/.filter、非可枚举 node.window/.parent、可选 rotation、app-id/label/value 与前序 DFS find/filter）
│  ├─ timeline.ts              # 双通道设备事件 mergeAndDedupe（过滤页面自身 window_changed 回声、无条数上限）与运行级时间线渲染（含非动作调用 durationMs 与连续 isAccessibilityReady ready=false 折叠）
│  ├─ execution.ts             # HOLD_MS、foregroundHeader、foregroundField 与 currentForegroundField 公共辅助
│  ├─ failure.ts               # 平台中立错误码目录（含 helper_setup_required、app_not_ready、stale_element、element_index_out_of_range、timeout、bad_request、interrupted、set_text_failed、unsupported_key、device_locked 等）与自包含 next: 恢复指引及 listReferenceRecoveryEntries 单一真源
│  ├─ run-dir.ts               # 当前工作目录 runs/<id>/（trace.jsonl、shots/、trees/、logs/ 含 crash/anr/watchdog）持久化留痕管理
│  ├─ vision.ts                # `tea.fastFindByImage` 参数校验、`ScreenshotHandle`/`ScreenshotHandleLike` 校验与 `locate` 点击参数提取
│  ├─ jev/                     # 视觉定位配置诊断（`JEV_*`）、脱敏错因映射、`JevService.locate` 与内置 `adapter/`（`@typesafe-ai/sdk` / `@openrouter/sdk` 兼容层）
│  ├─ map/                     # App Map 解析、增量缓存（cache.ts 经 normalizeOsFamily 让 ios-simulator/ios-device 共享 -ios 档案）、Page/Feature 两层图谱、溯源校验与 BFS 路由
│  └─ config.ts / reply.ts
├─ apps/android-helper/        # 无头原生 Android Helper APK（纯 Framework SDK + Ktor CIO，19 条路由含 POST /action_boundary，无 Token 时 setServiceInfo(eventTypes=0) 0 Binder 唤醒 + 正常 /landing 立刻 disableSelf() + 30 分钟零轮询被动空闲看门狗停机，零 AndroidX/Compose，/ping 附带实时显示尺寸/旋转，service.findFocus(FOCUS_INPUT) 多窗口焦点纯已聚焦 /text、IME Z 层级遮挡修正、click 默认 0ms 上限 500ms 且强制 visibleOnly、/find_elements 支持 visible_only 与尺寸响应头、BAD_REQUEST->400、同边界幽灵节点去重与多匹配告警、多窗口 Z-order、方向性 clipped/off-screen 与单元测试）
├─ apps/ios-helper/            # iOS Helper（TeaHelper，支持模拟器与真机，通过 scripts/ensure-wda.sh 按需拉取缓存并内嵌 WebDriverAgentLib.framework 作为底层核心引擎与 FBHTTPServer 传输层，TEA 仅保留薄门面、TeaIosCore 格式化/匹配/事件层与 app_not_ready 守卫，不启动 FBWebServer）
│  ├─ Packages/TeaIosCore/     # 纯 Swift 核心包（ProtocolModels 含全 18 错误码穷尽 httpStatusCode、CompactTreeFormatter、ElementRefRegistry、OrientationGeometry、WindowPartitioner、OcclusionChecker、TransientEventBuffer、PointerGesturePlanner、SnapshotPolicy、SelectorMatcher、XCTIssueCollector 及单元测试）
│  ├─ Host/                    # 最小宿主 App 目标（TeaHelperHost，dev.tea.helper.host，显示名 TEA Helper）
│  ├─ Runner/                  # 轻量 XCTest 协议壳与 WDA 门面（TeaHelperUITests.swift、XCTestDriver、SnapshotEngine、AppAndAlertObserver、DeviceMediaAndSystem、WDABridge.h/.m 含 TEAWDAHttpServer 封装 WDA FBHTTPServer 与 TeaHelperUITests-Bridging-Header.h）
│  ├─ TeaHelper.xcodeproj/     # Xcode 工程配置（Target TeaHelperHost / TeaHelperUITests，Scheme TeaHelperUITests.xcscheme 设双重 keepNever，通过 gitignored 符号链接 build/WebDriverAgent 链接并内嵌 WebDriverAgentLib.framework）
│  └─ scripts/                 # ensure-wda.sh（固定版本 WDA 拉取缓存）、build-simulator.sh（默认 Release 构建 + `--package <out-dir> [--version <ver>]` 通用双架构 zip/.sha256 打包）、build-device-unsigned.sh（内部 WIP 未签名 arm64 .ipa 打包）与 smoke-simulator.mjs（零业务依赖真 testmanagerd XPC 冒烟脚本）
├─ scripts/                    # 发版工具脚本（release-utils.mjs/.d.mts、stage-release.mjs：APK/iOS Simulator zip/Skills zip 打包、SHA256SUMS.txt 生成与 npm README 链接改写）
├─ .github/workflows/          # CI（ci.yml：verify + android-helper + macos-26 ios-helper 真模拟器冒烟）与 Release（release.yml：3-job 并行 build-android + build-ios -> publish）
├─ docs/development/
├─ docs/research/
├─ tests/                      # Skill 脚本 Python 单元测试（test_check_notes.py）
├─ skills/                     # 面向 TEA 使用者的交付 Skill
│  ├─ tea/                     # 测试执行、tea_run_code 编排、主动探测与结果交付（档案维护引用 tea-archive）
│  └─ tea-archive/             # 独立 App 档案建档、维护、整理与 check_notes.py 自检脚本
└─ .agents/skills/             # 仓库维护用 Skill
   ├─ pre-commit-audit/        # 提交前深度审查与敏感信息防泄漏流程
   ├─ release-checklist/       # 发版前检查清单与发后验收流程
   └─ wikilink/                # 通用 Obsidian Wikilink 用法
```

## 分层

完整职责、安全边界、数据流和错误处理见 [执行框架](architecture.md)。工具与 `TeaKernel` 仅通过 `device/types.ts` 定义的 `DeviceProvider` 契约及 `SessionManager` 注入的适配实现（`AndroidProvider` `device/android.ts`、`IosSimulatorProvider` `device/ios/simulator-provider.ts` 与内部 WIP `IosDeviceProvider` `device/ios/device/device-provider.ts`）操作设备；v0.1.2 对外 MCP `PlatformSchema` 收敛为 2 值 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]`（`ios-device` 保留于内部 `TARGET_PLATFORMS` 供后续研发，不在 `tools/list` 暴露）；`tea-repl-worker` 子进程不持有宿主机 `env` 也不直触文件系统，所有特权/设备 IO 全部通过 IPC 回宿主机 `TeaKernel` 执行。

根目录通过 npm workspaces 管理单一发版包 `mcp_server/`（`tea-mcp`）；GitHub Release 额外附带 `tea-android-helper-v<ver>.apk`、`tea-ios-helper-simulator-v<ver>.zip`、`tea-skills-v<ver>.zip` 与统一 `SHA256SUMS.txt`（iOS zip 严禁进入 npm 包）。

`skills/tea/` 保存测试执行 Skill（`SKILL.md`、`references/test-results.md` 与 Helper 准备脚本 `scripts/setup-helper.mjs`，对外支持 `android` / `ios-simulator` 并在零源码环境下自动拉取校验 GitHub Release iOS 模拟器预编译包）；`skills/tea-archive/` 保存独立的档案建档与整理 Skill（`SKILL.md`、`references/app-map.md`、`references/examples.md` 与 `scripts/check_notes.py`），`tea` 通过相对路径直接引用 `tea-archive`，零重复定义。

工作目录根下的 `projects/` 和 `runs/` 同级。`projects/<项目名>-<platform>/`（目录名按系统家族必须以 `-android` 或 `-ios` 结尾，`ios-simulator` 与 `ios-device` 共享 `-ios` 档案）保存应用概览（`index.md`）、页面主干（`pages/`）、页面依附功能（`features/`）、截图副本（`screenshots/`）与应用级通用笔记（`notes/general.md`）。`runs/<run_id>/` 保存本轮 `trace.jsonl`、实拍截图 `shots/`、界面树快照 `trees/`、诊断日志 `logs/`（如 crash / ANR / watchdog）及交付报告 `result.md`（其 YAML `platform` 同样按系统家族填写 `android` 或 `ios`）。

## 尚未建立

- MCP ↔ Helper 协议的单一来源定义文件（当前 TypeScript 侧与 Android Kotlin / iOS Swift 侧各自维护类型，两边靠人工对齐，见 `helper-protocol.md`）。
