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
│  ├─ guidance.ts              # <=600 chars SERVER_INSTRUCTIONS 与平台感知的 tea_get_api_reference 生成器（iOS 单层规范由 ios-simulator / ios-device 共享并在必要处标注模拟器差异，错误恢复速查表由 failure.ts 单一真源派生）
│  ├─ kernel.ts                # 主进程单一真值执行内核 TeaKernel（19 个 tea.* 异步方法：18 个通用含纯已聚焦 typeText + iOS 专属无状态 isAccessibilityReady(appIdOrOpts?)；异步 getCapabilities() 含 ios-simulator hardwareKeyboardConnected；click 支持选择器、iOS 专属 `@eN` 元素引用与坐标，严格校验 `timeoutMs` 0..500ms（越界报 invalid_argument）并记录显式 timeoutMs/ref 至 trace、openApp/pressKey 对象形态拒绝多余第二参数、动态 capabilities 校验、透传 Helper SimpleResponse.warning 至 ActionResult.warning、统一 swipe 优先复用 displayMetrics() 且 within 选择器透传 visible_only: true、findElements 消费 provider.findElements 原子头、waitTransient、fastFindByImage、uiTree 原子单次抓树 + 500ms 节流（除 setClipboard 外 UI 变更动作重置计时器）与落盘、screen_geometry_changed 失效几何缓存、全链路零字符串截断 sanitizeTraceValue 等）
│  ├─ repl/
│  │  ├─ transpile.ts          # TS 语法校验/类型擦除 + 持久顶层绑定重写
│  │  ├─ worker-source.ts      # env: {} 隔离子进程（node:vm、禁 eval/Function、global tea/parseTree/setTimeout/inspect（util.inspect compact: true）/console）
│  │  └─ manager.ts            # Worker 调度、超时 SIGKILL、零截断 trace.jsonl（code/inspected_text/error 原样落盘）、Run 级 timeline 渲染（含动作 warning、非动作调用 durationMs、连续 isAccessibilityReady ready=false 轮询折叠、inspect 附图按需读盘内联插块）与 <system-reminder>
│  ├─ server.ts / session.ts   # 服务状态组合、SessionManager（DeviceProvider 工厂解耦、start() 记 pendingReplacedRunDir + await prev.close() + onReplaced 重置 REPL 后再 prepare() 与 stopAsync()）、issuedShots 句柄白名单、clockOffsetMs 校准、geometry/recordGeometry/clearGeometry 显示几何守卫、currentPage/eventBaselinePage 隔离、iOS trackedPackages 解耦、orientation_changed 几何失效、trace.jsonl event 保留 event_epoch_ms 与完整未截断 detail 及诊断日志落盘
│  ├─ device/                  # 平台中立 DeviceProvider 契约与平台适配实现
│  │  ├─ types.ts              # 内部 `TARGET_PLATFORMS` (3 值) + 对外 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]` (`ExposedPlatform`)、OsFamily (android/ios)、platformOsFamily/isIosPlatform/normalizeOsFamily、PlatformCapabilities（含 supportsElementRef）、可选钩子 runtimeInfo/displayMetrics/findElements、TreeCaptureResult/normalizeTreeResult、Frame/FrameMeta、HOLD_MS/foregroundField/currentForegroundField、Connection（可选 token，仅 AndroidConnection 必选）
│  │  ├─ process.ts            # 共享子进程执行（defaultExecFile / defaultSpawn）、空闲端口分配、JSON 解析与异步 terminateRunner（SIGTERM -> 2s -> SIGKILL 等待彻底退出）
│  │  ├─ helper-http.ts        # Android 与 iOS 共享 Helper HTTP 传输层（opPath、parseDisplayMetricsHeaders、requestHelperResponse / requestHelperTextWithResponse 含可选鉴权与 401/403 单次重试、sendBestEffortLanding、纯事实错误解析（HTTP 504 优先走结构化响应体、HTTP 408 / code==="timeout" -> DeviceError.timeout）、computePerformBudgetMs 与 parseScreenshotResponse）
│  │  ├─ setup.ts              # 统一 Helper 准备引擎（供 setup-helper.mjs 驱动 Android APK 安装/升级与 iOS Simulator Release 自动下载校验或本地构建与预装；内部 WIP iOS Device 经内部 `runHelperSetup({ platform: "ios-device" })` 重编/重签与装机）
│  │  ├─ android-config.ts     # Android 内置 Helper APK 路径定位、包根目录解析与版本清单读取
│  │  ├─ android-logcat.ts     # Android logcat 崩溃/ANR/ApplicationExitInfo/设备时钟纯解析模块
│  │  ├─ android.ts / android-input-monitor.ts  # AndroidProvider（复用 helper-http.ts 与 process.ts，HTTP 16 条路由含 POST /action_boundary + X-Tea-Token + `adb forward tcp:0 tcp:18888` 动态宿主机端口 + ADB + selectAndroidDevice + `/ping.now_epoch_ms` 时钟与显示尺寸 + `/key` 批量 `count` + findElements 响应头 + 零单行截断 Crash/ANR 日志采集 + 后台只读人工输入采集 + dispose() 补发 best-effort /landing 并清理动态 adb forward）
│  │  └─ ios/                  # 高内聚单层 iOS Provider 模块群
│  │     ├─ index.ts           # 统一导出 IosProvider、IosSimulatorProvider、IosDeviceProvider 与共享类型
│  │     ├─ plist.ts           # 共享 XML plist 解析与 iOS UDID 归一化
│  │     ├─ host-adapter.ts    # IosHostAdapter 接口、IosHostConnection、模拟器/真机设备选择与共享 xctestrun Runner 启动辅助
│  │     ├─ ios-provider.ts    # 统一 IosProvider（封装 19 条 Helper HTTP 路由含 GET /state?peek=1、POST /resolve_ref、POST /action_boundary 及双变体统一的 /terminate_app /open_url /clipboard，作为 iOS HTTP 超时常量单一真源，无 Token 环回协议）
│  │     ├─ simulator-adapter.ts # IosSimulatorProvider 适配层（platform = "ios-simulator"，simctl 设备/应用清单/启动/清理旧 Runner、runtimeInfo() 实时读 ConnectHardwareKeyboard、dispose() 幂等守卫 + await terminateRunner）
│  │     ├─ ips.ts             # 参数化 .ips Crash/Watchdog 扫描器（Simulator platform=7 / Device platform=2，与 trackedPackages 解耦并经 isTeaHelperAppId 自排除 TEA Helper）
│  │     ├─ release-assets.ts  # iOS Simulator GitHub Release 预编译包下载单一真源（动态读 package.json 版本、支持 TEA_RELEASE_BASE_URL、`SHA256SUMS.txt` 强制校验、Zip Slip 校验并原子解压至 `~/.TEA/ios-helper/releases/v<ver>/simulator/`）
│  │     ├─ simulator-build.ts # iOS Simulator 本地源码哈希缓存与预编译 Release 目录探测（`resolvePrebuiltSimulatorReleaseDir`；源码哈希与 build-simulator.sh 字节对齐）
│  │     └─ device/            # （内部 WIP，v0.1.2 暂未在 MCP 开放）iOS 真机专属适配层（零编译重签 + 纯 Node.js usbmuxd + devicectl）
│  │        ├─ resigner.ts     # .mobileprovision 解析、有效证书筛选、具体 Bundle ID 推导（默认 dev.tea.helper.uitests.xctrunner）与保留内嵌 WebDriverAgentLib.framework 的由内向外 codesign 重签缓存
│  │        ├─ usbmuxd.ts      # 纯 Node.js /var/run/usbmuxd plist v1 本地端口转发（USB 优先、htons、粘包无损透传）
│  │        ├─ devicectl.ts    # xcrun devicectl 封装（临时 --json-output、锁屏检查、装包/启停、残留 Runner 进程清理、系统崩溃日志拉取）
│  │        └─ device-adapter.ts # IosDeviceProvider 适配层（platform = "ios-device"，无 Token 环回协议、启动前残留 Runner 清理、dispose() 异步等待退出与 iOS 27+ 零编译双重 keepNever xctestrun 派发）
│  ├─ text.ts                  # portablePattern 正则转译、truncateChars 与树头尺寸解析
│  ├─ tree-parser.ts           # 紧凑树解析单一真源（将 ios/ios-simulator/ios-device 归入 iOS 分支、解析可选 `@eN` ref、多窗口 [window ...] 及 ParsedUiWindow.roots/.find/.filter、非可枚举 node.window/.parent、可选 rotation、app-id/label/value 与前序 DFS find/filter）
│  ├─ timeline.ts              # 双通道设备事件 mergeAndDedupe（过滤页面自身 window_changed 回声、无条数上限）与运行级时间线渲染（多行 inspect 固定 2 空格缩进、非动作调用 durationMs 与连续 isAccessibilityReady ready=false 折叠）
│  ├─ failure.ts               # 平台中立错误码目录（含 helper_setup_required、app_not_ready、stale_element、element_index_out_of_range、timeout、bad_request、interrupted、set_text_failed、unsupported_key、device_locked 等）与自包含 next: 恢复指引及 listReferenceRecoveryEntries 单一真源
│  ├─ run-dir.ts               # 当前工作目录 runs/<id>/（trace.jsonl、shots/、trees/、logs/ 含 crash/anr/watchdog）持久化留痕管理
│  ├─ vision.ts                # `tea.fastFindByImage` 参数校验、`ScreenshotHandle`/`ScreenshotHandleLike` 校验与 `locate` 点击参数提取
│  ├─ jev/                     # 视觉定位配置诊断（`config.ts`）、直连 `@typesafe-ai/sdk` / `@openrouter/sdk` 适配（`providers.ts`）与 `JevService.locate` 脱敏错因映射（`service.ts`）
│  ├─ map/                     # App Map 解析、增量缓存（cache.ts 经 normalizeOsFamily 让 ios-simulator/ios-device 共享 -ios 档案，单趟 loadOverview -> loadProject）、ScalarField frontmatter、Page/Feature 两层图谱、溯源校验与 BFS 路由
│  └─ reply.ts                 # 共享返回类型（AppInfo、MCP content 辅助）
├─ apps/android-helper/        # 无头原生 Android Helper APK（纯 Framework SDK + Ktor CIO，16 条路由含 POST /action_boundary，仅 `X-Tea-Token` 请求头鉴权，无 Token 时 setServiceInfo(eventTypes=0) 0 Binder 唤醒 + 正常 /landing 立刻 disableSelf() + 30 分钟零轮询被动空闲看门狗停机，零 AndroidX/Compose，/ping 附带实时显示尺寸/旋转与 now_epoch_ms，/key 支持 count，service.findFocus(FOCUS_INPUT) 多窗口焦点纯已聚焦 /text、IME Z 层级遮挡修正、click 默认 0ms 上限 500ms 且强制 visibleOnly 并复用单趟窗口快照、`Closest:` 含 `id`、/find_elements 支持 visible_only 与尺寸响应头、BAD_REQUEST->400、同边界幽灵节点去重与多匹配告警、多窗口 Z-order、方向性 clipped/off-screen 与单元测试）
├─ apps/ios-helper/            # iOS Helper（TeaHelper，支持模拟器与真机，通过 scripts/ensure-wda.sh 按需拉取缓存并内嵌 WebDriverAgentLib.framework 作为底层核心引擎与 FBHTTPServer 传输层，TEA 仅保留薄门面、TeaIosCore 格式化/匹配/事件层与 app_not_ready 守卫，不启动 FBWebServer）
│  ├─ Packages/TeaIosCore/     # 纯 Swift 核心包（ProtocolModels 含全 18 错误码穷尽 httpStatusCode、CompactTreeFormatter、ElementRefRegistry、OrientationGeometry 含正反旋转变换、WindowPartitioner、OcclusionChecker 含单元素属性探针与同窗口/跨窗口遮挡、TransientEventBuffer、PointerGesturePlanner、SnapshotPolicy、SelectorMatcher 含 `Closest:` `id`、XCTIssueCollector 及单元测试）
│  ├─ Runner/                  # 轻量 XCTest 协议壳、WDA 门面与中英本地化（TeaHelperUITests.swift、XCTestDriver、SnapshotEngine、AppAndAlertObserver、WDABridge.h/.m 含 TEAWDAHttpServer 封装 WDA FBHTTPServer 与 `probeAttributesForAxElement:` 单元素实时属性探针、TeaHelperUITests-Bridging-Header.h 与 Localization/{en,zh-Hans,zh-Hant}.lproj/InfoPlist.strings）
│  ├─ TeaHelper.xcodeproj/     # Xcode 工程配置（单 Target TeaHelperUITests，无独立宿主 App，Scheme TeaHelperUITests.xcscheme 设双重 keepNever，通过 gitignored 符号链接 build/WebDriverAgent 链接并内嵌 WebDriverAgentLib.framework）
│  └─ scripts/                 # ensure-wda.sh（固定版本 WDA 拉取缓存）、localize-runner.sh（向 XCTRunner 外壳注入双语 InfoPlist.strings 与显示名键）、build-simulator.sh（默认 Release 构建 + `--package <out-dir> [--version <ver>]` 通用双架构 zip/.sha256 打包）、build-device-unsigned.sh（内部 WIP 未签名 arm64 .ipa 打包）与 smoke-simulator.mjs（零业务依赖真 testmanagerd XPC 冒烟脚本）
├─ scripts/                    # 发版工具脚本（release-utils.mjs/.d.mts、stage-release.mjs：APK/iOS Simulator zip/Skills zip 打包、SHA256SUMS.txt 生成与 npm README 链接改写）
├─ .github/workflows/          # CI（ci.yml：verify + android-helper + macos-26 ios-helper 真模拟器冒烟）与 Release（release.yml：3-job 并行 build-android + build-ios -> publish）
├─ docs/development/
├─ docs/research/
├─ tests/                      # Skill 脚本 Python 单元测试（test_check_archive.py）
├─ skills/                     # 面向 TEA 使用者的交付 Skill
│  ├─ tea/                     # 测试执行、tea_run_code 编排、在线领域对齐与结果交付（档案维护引用 tea-archive）
│  └─ tea-archive/             # 独立 App 档案建档、领域契约维护与 check_archive.py 自检脚本
└─ .agents/skills/             # 仓库维护用 Skill
   ├─ pre-commit-audit/        # 提交前深度审查与敏感信息防泄漏流程
   ├─ release-checklist/       # 发版前检查清单与发后验收流程
   └─ wikilink/                # 通用 Obsidian Wikilink 用法
```

## 分层

完整职责、安全边界、数据流和错误处理见 [执行框架](architecture.md)。工具与 `TeaKernel` 仅通过 `device/types.ts` 定义的 `DeviceProvider` 契约及 `SessionManager` 注入的适配实现（`AndroidProvider` `device/android.ts`、统一 `IosProvider` `device/ios/ios-provider.ts` 装配的 `IosSimulatorProvider` `device/ios/simulator-adapter.ts` 与内部 WIP `IosDeviceProvider` `device/ios/device/device-adapter.ts`）操作设备；v0.1.2 对外 MCP `PlatformSchema` 收敛为 2 值 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]`（`ios-device` 保留于内部 `TARGET_PLATFORMS` 供后续研发，不在 `tools/list` 暴露）；`tea-repl-worker` 子进程不持有宿主机 `env` 也不直触文件系统，所有特权/设备 IO 全部通过 IPC 回宿主机 `TeaKernel` 执行。

根目录通过 npm workspaces 管理单一发版包 `mcp_server/`（`tea-mcp`）；GitHub Release 额外附带 `tea-android-helper-v<ver>.apk`、`tea-ios-helper-simulator-v<ver>.zip`、`tea-skills-v<ver>.zip` 与统一 `SHA256SUMS.txt`（iOS zip 严禁进入 npm 包）。

`skills/tea/` 保存测试执行 Skill（`SKILL.md`、`references/test-results.md` 与 Helper 准备脚本 `scripts/setup-helper.mjs`，对外支持 `android` / `ios-simulator` 并在零源码环境下自动拉取校验 GitHub Release iOS 模拟器预编译包）；`skills/tea-archive/` 保存独立的档案建档与维护 Skill（`SKILL.md`、`references/app-map.md`、`references/examples.md` 与 `scripts/check_archive.py`），`tea` 通过相对路径直接引用 `tea-archive`，零重复定义。

工作目录根下的 `projects/` 和 `runs/` 同级。`projects/<项目名>-<platform>/`（目录名按系统家族必须以 `-android` 或 `-ios` 结尾，`ios-simulator` 与 `ios-device` 共享 `-ios` 档案）保存应用概览（`index.md`，含可选 `## Global Interaction Constraints`）、懒创建的纯净领域层（`domain/glossary.md`、`domain/rules.md`）、页面主干（`pages/`）、页面依附功能（`features/`）与截图副本（`screenshots/`）。`runs/<run_id>/` 保存本轮 `trace.jsonl`、实拍截图 `shots/`、界面树快照 `trees/`、诊断日志 `logs/`（如 crash / ANR / watchdog）及交付报告 `result.md`（其 YAML `platform` 同样按系统家族填写 `android` 或 `ios`）。

## 尚未建立

- MCP ↔ Helper 协议的单一来源定义文件（当前 TypeScript 侧与 Android Kotlin / iOS Swift 侧各自维护类型，两边靠人工对齐，见 `helper-protocol.md`）。
