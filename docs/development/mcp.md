# MCP 工具清单与代码运行器契约（与实现同步）

TEA MCP Server 在 `tools/list` 中暴露 **5 个顶层工具**，全仓统一采用纯 MCP `CallToolResult { content, isError? }` 返回标准（**移除全部 5 个工具的 `outputSchema` 与 `structuredContent`**，彻底规避 Codex `#10334` / Claude Code 等客户端在双标准共存时丢弃图像块的问题）。`SERVER_INSTRUCTIONS` 严格控制在 `<= 600` 字符内。

## 顶层 MCP 工具（5 个）

| 工具 | 职责 | 会话要求 |
|---|---|---|
| `preflight` | 按目标 `platform`（v0.1.2 `PlatformSchema` 绑定 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]`，`ios-device` 保留为内部 WIP 不在 `tools/list` 暴露）先 `await` 旧会话 `dispose()`——若替换了未 `landing` 的残留旧会话，立刻记录 `pendingReplacedRunDir` 并在 **`provider.prepare()` 之前**通过 `onReplaced(replacedRunDir, signal)` 重置 REPL（即使替换期 `prepare()` 失败或取消也绝不泄漏旧会话变量，且后续重试成功仍会如实回报 `replaced_run_dir` 与单次 `<system-reminder>`）——再经 `provider.prepare()` 锚定设备（Android 与 `setup.ts` 共用 `selectAndroidDevice` 对齐错误码：0 设备报 `device_unreachable`，未知或多设备报 `invalid_argument`）并执行轻量 Helper 就绪校验、旧 Runner 清理（iOS 模拟器）与拉起握手（缺包/未缓存/版本不一致时直接返回 `helper_setup_required` 引导运行 `setup-helper.mjs`，绝不隐式下载/编译/装包），创建测试会话与 `runs/<id>/`（`trace.jsonl`、`shots/`、`trees/`、`logs/`）并写入 `session_start`（`ios-simulator` 同步经 `provider.runtimeInfo(c)` 实时检测 `ConnectHardwareKeyboard`，记录 `hardware_keyboard_connected`，只要测得 `true` 即无条件写入 `warnings` 并注入停顿告知 `<system-reminder>`），返回精简会话信息（含 `run_id`、`started_at`、`platform`）、路径、警告与 `<system-reminder>`（不再拼接大段 API 手册） | 无（创建会话） |
| `landing` | 结束活跃设备测试会话：通知设备侧收尾、拉取尾部事件、写入精简 `session_end`、保留 `runs/<id>/` 全量记录（不删除 `trace.jsonl`、`shots/`、`trees/`、`logs/`）、`await` 等待设备侧 `dispose()` 彻底关闭会话（iOS `await` Runner 进程退出不留后台残留；Android 停止输入监听、按需补发 best-effort `POST /landing` 触发端侧 `disableSelf()` 停机并清理该连接动态分配的 `adb forward --remove tcp:<port>`）并清空 REPL，返回 `run_id`、`started_at`、`ended_at`、`duration_s`、`device`、`goal`、产物路径（含 `shots_dir`、`trees_dir`、`logs_dir`）与附带归档系统家族 `platform=android\|ios`（供 `result.md` 填写）并指向 TEA Skill 收尾流程的 `<system-reminder>`（不耦合调用 `check_archive.py`） | 必须已有会话 |
| `tea_get_api_reference` | 纯只读平台速查接口（接受可选 `platform`：`PlatformSchema` 暴露 `"android" \| "ios-simulator"`，内部 WIP 保留 `"ios-device"` 供单元测试）：执行 `tea.map.*` 查本地档案无需先调用本工具，应在 `preflight` 建立会话后、首段操作设备的 `tea_run_code` 前调用 `tea_get_api_reference({})`（跨平台重新 `preflight` 后须重新调用；已知平台也可显式传 `{ platform }`）。存在活跃会话时以活跃会话平台为准（若请求 `platform` 不一致则忽略并在开头附加 Platform Mismatch Notice，同时写入 `trace.jsonl`）；无会话时传 `platform` 返回对应平台文档，未传 `platform` 返回 `[invalid_argument]`。返回面向调用方的紧凑 `tea.*` TS 签名（不暴露底层 WDA 符号与内部路由）、参数范围、Worker 全局辅助（含 `parseTree` 窗口归属、前序 DFS 与裸坐标点击提醒，且在规则段明示 `settle` 非内置全局函数）、平台感知窗口头说明（Android `[window type=<app\|ime\|system\|...>` vs iOS `[window type=<app\|system\|...>`，iOS 详述原生多 `UIWindow` Z-order 排序与点击期单点 OS Hit-Test 遮挡校验，`ios-simulator` 额外说明 `tea.getCapabilities().hardwareKeyboardConnected`，仅 iOS 文档包含 `@eN` 短引用、`within: { ref }` 与 `stale_element`，Android 输出零 iOS/`UIWindow` 泄漏）、通用编排模式与直接由 `failure.ts`（`listReferenceRecoveryEntries`）单源派生的错误恢复表（按 `referenceScope` 与视觉配置门控精确覆盖全部活跃错误码） | 无（无会话时需传 `platform`） |
| `tea_run_code` | 在隔离持久 REPL 中运行 TS/JS 编排代码（全异步 `tea.*`、同步全局 `parseTree`、受控 `setTimeout`、`inspect` 与 `console.*`），返回 `status`（报错时附 `error:`）、按时间交错的 Run 级 `timeline:`（`inspect` 附图内联紧跟对应行）与条件 `<system-reminder>`；`tea.map.*` 查询无需会话与 `tea_get_api_reference`，操作设备前须先 `preflight` 再调用 `tea_get_api_reference({})` | 本地档案查询无需会话；设备能力需会话 |
| `tea_reset` | 中止运行中脚本并重启 REPL Worker（排空等待中的设备队列），清空脚本内存变量但不关闭当前设备会话 | 无 |

---

## `tea_run_code` 运行时契约

- **入参**：
  - `code`（非空 string）：合法 TypeScript/JavaScript 语句；支持顶层 `await`、顶层 `const`/`let`/`var`/`function`/`class` 持久保存与跨轮同名重声明。提供全局异步 `tea.*`、同步全局 `parseTree(tree)`、`setTimeout`/`clearTimeout`、`inspect(...values)` 与 `console.*`。拒绝 `import`、`export`、`enum`、`namespace`、顶层 `return`、`eval` 与 `new Function`（`setTimeout` 也拒绝字符串参数）。
  - `description`（非空 string）：动作概括。
  - `timeout_ms`（可选 integer，默认 `120000`，范围 `100..600000`）：超时触发 Worker `SIGKILL` 并标记 REPL 状态清空。
- **沙箱定时器边界**：每次运行结束（无论成功或抛错）都会自动清理 `currentRun.timers` 中残留的 `setTimeout` 句柄，避免跨轮泄漏。
- **返回值（统一纯 `content[]`）**：
  - 返回结构仅包含三部分：
    1. `status: ok|error (<s>s)`（必有；报错时紧跟 `error: [code] op=... | target=... | detail: ... | next: ...`）
    2. `timeline:`（全量归并时间线，**零字符串截断**、不设条数上限——包括 `isAccessibilityReady` 的 `ready=false (<detail>)`、回退动作标签等均完整原样渲染；时间单位为秒、保留一位小数，统一以本轮脚本开始时刻 `runStartHostMs`（对齐至设备时钟）为 `0.0s`，脚本内调用单调递增并与顶层 `status: ok (Xs)` 一致，本轮开始前发生而在本轮取到的被动设备事件如 `user_interaction`/通知/崩溃显示负数）
    3. `<system-reminder>...</system-reminder>`（仅在触发条件成立时附于末尾）
  - **`inspect` 与 `console.*` 输出规则（对齐 DSH CUA）**：两者均按调用时刻直接并入 `timeline:`；字符串原样输出，其他值经 Node `util.inspect`（不限深度、数组长度与字符串长度）格式化，多行内容缩进挂在该行下方；`console.*` 与文字 `inspect` 等价进入同一输出流（无 `[warn]`/`[error]` 前缀）；不对树文本做特殊拦截（需要看完整树可直接 `inspect(snap.tree)`，需局部提取时可用 `parseTree` 筛选，同时自动落盘并在 `timeline:` 给出 `trees/` 路径）。
  - **图像内联管线**：
    1. Worker 侧以内部 `WeakMap` 绑定图像 ID，向用户脚本返回冻结原型的 `ScreenshotHandle`（不向脚本暴露内部图像 ID 字段）；`inspect(...)` 对齐 CUA，依托冻结原型上的 `[util.inspect.custom]` 递归识别直接或嵌套在数组、对象、`Map`、`Set` 中的句柄，经结构化 `{ text, images }` IPC 传回宿主机（无魔数标记或正则解析）；
    2. `ReplManager.buildRunResponse()` 按 `images` 统一从会话级 `Session.issuedShots` 按需异步读盘（支持跨轮复用，失效或删盘句柄如实报 `[image unavailable: ...]` 不抛异常），在 `timeline:` 对应行标记 `[image N: runs/<id>/shots/NNNN-screenshot.jpg]`，并在 `content[]` 中于该行处切分文本、紧跟其后内联插入纯 `{ type: "image", data, mimeType }` 块；
    3. 单轮按 `imageId` 自动去重。
- **`<system-reminder>` 注入条件（安静时完全不输出）**：
  1. 本轮运行捕获到新 `crash`、`anr` 或 `watchdog`（附带工作区相对落盘路径 `runs/<id>/logs/...`，不暴露宿主机绝对路径）
  2. 本轮运行（含上次返回至本轮结束期间）在 Android 设备上捕获到人工物理操作（`user_interaction`，提醒界面或应用状态可能已变化）
  3. 本轮存在被 500ms 节流延后的 `uiTree()` 调用（标明最小间隔 `500ms` 与等待时长）
  4. `repl_state === "cleared"`（超时/崩溃重置提醒）

---

## 运行时全局接口（在 `tea_run_code` 内调用；`tea.*` 全异步，共 19 个方法：18 个通用 + 1 个 iOS 专属）

### 顶层全局辅助（非 `tea.*`）

- `inspect(...values)` / `console.*`：在调用时刻向 `timeline:` 输出选定文本、格式化数据（字符串原样，其他值无上限 `util.inspect`）与截图句柄（含嵌套在数组、对象、`Map`、`Set` 中的句柄，内联附带图片块）；`console.*` 输出与文字 `inspect` 等价。
- `parseTree(input: string | { tree: string })` → `ParsedUiTree`（**同步本地解析**；由 `tree-parser.ts` `TREE_PARSER_JS_SOURCE` 单一真源提供，按当前会话平台分叉解析并将 `"ios" | "ios-simulator" | "ios-device"` 统一归入 iOS 分支，保留 `.parent`/`.children`/`.depth` 层级与多窗口归属，`.parent` 与 `.window` 均非可枚举以保持 `JSON.stringify`/`util.inspect` 无循环引用；暴露 `.width`/`.height`/可选 `.rotation`（未知朝向时省略）、`.windows`（`ParsedUiWindow[]`，每项含 `{ type, layer, bounds, focused, roots }` 以及窗口内 `.find(pred)` / `.filter(pred)`；无 `[window ...]` 头的单窗口树保持 `.windows = []` 且节点 `.window = null`）、`.roots`、节点只读非可枚举 `.window: ParsedUiWindow | null`、可选 `.ref`（解析 iOS 树中 `- ` 后的 `@eN` 短引用，无前缀或 Android 树时省略，不改变 `.tag`）、`.bounds`（`.left`/`.top`/`.right`/`.bottom`/`.width`/`.height`/`.center`）、`.visible`、`.clipped` / `.clippedEdges`、通用状态标志（`.disabled`/`.checked`/`.focused`/`.selected`/`.password`）、通用元数据（`.tag`/`.appId`/`.label`/`.text`/`.id`/`.hint`）、平台扩展字段（Android：`.clickable`/`.longClickable`/`.checkable`/`.focusable`/`.inputType`；iOS：`.value`，不附加 Android 字段）与 `.find(pred)` / `.filter(pred)`。注意：`.find()` / `.filter()` 按**前序 DFS** 遍历，带文本的外层容器可能先于内部控件命中；裸坐标 `tea.click(node.bounds.center)` 会绕过选择器的 `ambiguous` 告警与跨窗口 `target_occluded` 预检，优先使用 `tea.click(selector)` 或 iOS 下的 `tea.click({ ref: node.ref })`，确需裸坐标点击时先限定 `tag`/`bounds` 或检查 `.filter(...)`）。
- `setTimeout(fn, ms?, ...args)` / `clearTimeout(id)`：受控定时器（用于切后台停留、动作后 `>= 200ms` 稳定与有界条件轮询；选择器内置 `timeoutMs`（`0..500ms`，默认 `0ms`）仅用于极短微稳定；`waitTransient` **仅**用于 OS 级瞬态事件——Android 系统 Toast/通知、iOS 系统通知横幅；应用内异步加载/页面收敛应使用基于 `deadline` 的有界条件轮询如 `5–15s` 预算、`500–800ms` 显式等待间隔，命中目标/异常/弹窗即退出，绝不把 500ms 节流当 sleep）。

### 1. 自省

- `tea.getCapabilities()` → `{ platform, activeSession, currentPage | currentApp, runDir, visionConfigured, supportedKeys, supportsAppEntry, supportsInputAppend, supportsElementRef, hardwareKeyboardConnected?, methods }`（异步方法，动态读取当前会话 `provider.capabilities()` 并按需调用 `provider.runtimeInfo?.(connection)`；`platform` 为 `"android" | "ios-simulator" | "ios-device"` 或 `null`；Android 返回 `currentPage`，iOS 返回 `currentApp`；`supportsElementRef` 在 `ios-simulator` / `ios-device` 为 `true`、在 `android` 或无会话时为 `false`；`hardwareKeyboardConnected: boolean | null` 仅在活跃 `ios-simulator` 会话实时读取 `com.apple.iphonesimulator` `ConnectHardwareKeyboard` 返回，在无会话/`android`/`ios-device` 中省略；`methods` 按活跃平台过滤，仅 iOS 会话列出 `isAccessibilityReady`；无会话时 `platform: null`、`activeSession: false`、`currentPage: null`、`supportedKeys: []`、`supportsAppEntry: false`、`supportsInputAppend: false`、`supportsElementRef: false`）

### 2. 应用生命周期与深链

- `tea.listApps(opts?: { includeSystemApps?: boolean; query?: string })` → `{ total, matched, query?, apps }`（`apps` 每项包含 `{ appId, name, entries? }`；`ios-device` 经 `devicectl` 列出应用并自动过滤动态重签的 `runnerBundleId` 与 `dev.tea.helper.*`）
- `tea.openApp(appIdOrOpts: string | { appId: string; entry?: string }, opts?: { entry?: string })` → `ActionResult`（对象形态收到多余第二参数直接报 `[invalid_argument]`；若当前平台 `supportsAppEntry === false` 且传入 `entry` 直接报 `[invalid_argument]`；Android 经 `am start -W -n` 等待首个窗口并在启动前 best-effort 标记 `POST /action_boundary`；iOS 中 `ios-simulator` 经 `simctl launch`、`ios-device` 经 `devicectl device process launch` 并在启动前 best-effort 标记 `POST /action_boundary`，非阻塞纯派发并返回 `{ dispatched: true, detail? }`——**仅代表已派发启动，不代表目标 App 的无障碍服务立即可用**，需显式调用 `tea.isAccessibilityReady(appId)` 确认就绪后再调树/选择器接口，平台编排范例以 `tea_get_api_reference` / `guidance.ts` 为单一真源）
- `tea.openUrl(url: string | { url: string })` → `ActionResult`（经共享 `validateOpenUrl` 校验 URI scheme 并拒绝空白/控制字符；Android 经 POSIX 单引号转义后通过 `am start -W -a android.intent.action.VIEW -d ...` 调起并在派发前 best-effort 标记 `POST /action_boundary`；iOS 模拟器与真机统一经 Helper `POST /open_url` 委托 `WebDriverAgentLib` `fb_openUrl:` 并在 Helper 内标记边界）
- `tea.closeApp(appIdOrOpts: string | { appId: string })` → `ActionResult`（Android 经 `am force-stop` 并在派发前 best-effort 标记 `POST /action_boundary`；iOS 模拟器与真机统一经 Helper `POST /terminate_app` 幂等终止并在 Helper 内标记边界）

### 3. 观察与瞬态等待（观察均纯只读，绝不轮询事件或修改事件基线）

- `tea.isAccessibilityReady(appIdOrOpts?: string | { appId?: string })` → `{ ready: boolean, app: string | null, detail?: string }`（**仅 iOS 平台可用，接受可选目标 `appId`**）
  - 传入非字符串/非普通对象、空串/含空白的 `appId`、未知字段、`> 1` 个参数或在非 iOS 平台（Android）调用均直接报 `[invalid_argument]`；不触发也不更新 `uiTree()` 的 500ms 节流计时器，原始逐次调用完整写入 `trace.jsonl`，`timeline:` 中连续的 `ready=false` 轮询自动折叠为单条汇总行（`ready=true` 与错误行保持原样展示）。
  - **无状态显式查询（已删除隐式待启动状态机）**：`openApp(bundleId)` 后显式传入 `tea.isAccessibilityReady(bundleId)`（或 `{ appId: bundleId }`）查询 Helper `GET /accessibility_ready?app_id=<bundleId>`；省略参数或传 `{}` 时查询当前真实前景应用（`GET /accessibility_ready`）。当返回 `ready === true` 且 `app !== null` 时顺带更新实时 `currentApp`（不篡改事件基线）。
  - `ready === true` 仅表示目标应用无障碍服务已可安全抓树而不触发 60s 阻塞，不代表业务首屏内容已加载完成（冷启动空壳窗可通过短有界 `uiTree()` 轮询等待真实业务节点渲染）。
- `tea.uiTree(opts?: { includeSystemUi?: boolean })` → `{ page | app: string | null, tree: string, savedPath: string }`（Android 返回 `page`，iOS 返回 `app`；`savedPath` 返回工作区相对路径 `runs/<id>/trees/NNNN-uitree.txt`，不暴露宿主机绝对路径；无状态只观察当前真实前景应用，iOS 当前前景无障碍未就绪时立即返回 `app_not_ready`）
  - 每次调用自动落盘至 `runs/<id>/trees/NNNN-uitree.txt`，并在 `timeline:` 记一行（路径、行数及延后时长）。
  - **500ms 成本护栏（改界面动作重置）**：会话级记录上一次 `uiTree()` 的返回时刻；所有 UI 变更动作（除 `setClipboard` 外的全部动作成功派发后）会清零该计时器，使改界面动作后 `>= 200ms` 稳定等待再读 `uiTree()` 零节流惩罚；仅连续无改界面动作的只读 `uiTree()` 调用（含 `uiTree() -> setClipboard() -> uiTree()`）间隔不足 `500ms` 时，运行时在抓树前自动等待剩余时间（支持取消、不报错），并在 `timeline:` 标注 `delayed X.Xs by uiTree throttle`、在 `<system-reminder>` 中提示最小间隔与等待时长、在 `trace.jsonl` 记录 `delayed_ms`。不要把 500ms 节流当隐式 sleep：选择器内置 `timeoutMs`（`0..500ms`，默认 `0ms`）仅用于极短微稳定，`waitTransient(...)` 仅用于 OS 级 Toast/通知横幅，应用内异步加载/状态收敛使用基于 `deadline` 的 `5–15s` 有界条件轮询（每轮显式等待 `500–800ms` 再读 `uiTree()`，命中目标/错误态/遮挡弹窗即退出）。
  - `includeSystemUi` 始终剔除无障碍覆盖层（`TYPE_ACCESSIBILITY_OVERLAY`）；默认 `false` 仅剔除未聚焦的系统窗口（`TYPE_SYSTEM && !isFocused && !isActive`，如常驻状态栏、导航栏等），保留全部应用窗口、弹窗、权限框（iOS 下当 SpringBoard 阻塞权限弹窗覆盖前台常规应用时，保留底层被测应用界面树于 `[window type=system layer=100 focused]` 之下，且不产生误报 `app_changed`）、屏内可见软键盘（Android 为 `[window type=ime ...]`；iOS 取消合成 `type=ime` 窗口，由 `WindowPartitioner.splitApplicationWindows` 将含浮层与屏内可见 `UIRemoteKeyboardWindow` 在内的全部非空原生 `UIWindow` 按 Z-order 降序输出为 `[window type=app layer=N ...]` 块，同时剔除空 HUD 壳与外接硬件键盘屏外 `UIRemoteKeyboardWindow`）与获得焦点的系统面板；`true` 时一并保留未聚焦的系统窗口。
  - 紧凑树首行为 `[WxH rotation=R]`（`R` 为顺时针角度 `0` / `90` / `180` / `270`；朝向未知时省略为 `[WxH]`），使用平台中立属性 `app-id="..."` 与 `label="..."`，不混入瞬态提示行（Toast 与通知全部作为设备事件进入时间线）；iOS 树在可见且具备原生 `fb_uid` 的节点类型名前附加 `@e1`、`@e2`、... 短引用（如 `- @e9 Link text="Diamonds" [798,315][1011,375]`），对含 `.app/` 的绝对包路径与 9 个 Apple 宿主机/沙盒根路径前缀（`/Users/`、`/private/var/`、`/var/`、`/Library/`、`/System/`、`/Applications/`、`/Volumes/`、`/private/tmp/`、`/tmp/`）的 `id` 剥离宿主机前缀归约为相对路径或 basename，并全局抑制与 `text` 或 `label` 完全一致的冗余 `value`；仅存在多个窗口时按 Z-order 降序输出 `[window type=... layer=N bounds=[x1,y1][x2,y2] focused]` 头（Android `type` 含 `app`/`ime`/`system` 等；iOS 仅 `app`/`system`/`other`，无 `type=ime`）；部分超屏节点输出方向性 `clipped=<edges>`，完全超屏兄弟按方向折叠为 `... off-screen <dir> (N): "..."`；超限裁剪树在末尾输出 `... truncated (...)`；**不再对外输出 `scroll=` / `scrollable`**。同步更新最新观察页/应用与 `Session.geometry`。
  - **原子前景标识与单次抓树**：`TeaKernel.uiTree()` 先执行 `provider.tree()` 并优先消费其随树返回的前景标识（iOS 通过单次 `GET /tree` 响应头 `X-Tea-Active-App` 原子提供 `app`，免去抓树前的冗余 `GET /state` 调用并确保 `uiTree().app` 恒与树内前景 `app-id` 一致）；仅在 `tree()` 未携带前景标识时回退调用 `provider.page()`（Android 执行单次按 API 级别在设备端 `grep` 过滤的 `dumpsys window displays/windows`，保留 `Display:` 区块头并只解析主屏 `mDisplayId=0` 的焦点窗口，无焦点时返回显式 `null`）。
- `tea.findElements(selector: Selector & { includeSystemUi?: boolean; limit?: number })` → `{ page | app: string | null, matches, count }`（与 `uiTree` 共用窗口选择语义、跨端同边界幽灵节点去重及 iOS 无状态前景 `app_not_ready` 守卫；双端输出单行扁平匹配不含子树，默认 `visible_only=false` 保留屏外匹配行，0 命中时正常返回 `{ page | app, matches: "", count: 0 }` 而非抛 `element_not_found`，仅选择器非法报 `invalid_selector` 或有命中但 `matchIndex` 越界报 `element_index_out_of_range`；优先经 `provider.findElements()` 解析响应头 `X-Tea-Width`/`X-Tea-Height`（兼容老 Helper 回退 `[WxH]`）刷新 `Session.geometry`，并在 iOS 消费 `X-Tea-Active-App` 实时更新前景 `app`，Android 保持零额外 `provider.page()` IPC 复用当前 `page`；`timeline:` 记匹配数摘要）
- `tea.screenshot()` → `ScreenshotHandle`（纯图像原语：`{ width, height, format, savedPath }`，**不包含 `page` / `app` 字段且零额外 `provider.page()` 设备查询**；每次调用自动存盘至 `runs/<id>/shots/NNNN-screenshot.jpg`、在 `timeline:` 记路径与尺寸并登记于 `Session.issuedShots`，`trace.jsonl` 自动附带当前已知 `session.currentPage`；对外暴露的 `savedPath` 为工作区相对路径 `runs/<id>/shots/NNNN-screenshot.jpg`，宿主机绝对路径仅留存在 `Session.issuedShots` 内部用于按需读盘；仅在传给 `inspect(...)` 时附带像素；同步记录 `Session.geometry`；Android `sdkInt < 30` 固定走 `adb exec-out screencap -p`，`>= 30` 固定走 Helper `/screenshot`，运行期不跨路径偷换；`ios-simulator` 与 `ios-device` 统一经 Helper `GET /screenshot`（WDA `FBHTTPServer` `standalone:YES` 无锁后台路由）委托内嵌 `WebDriverAgentLib` `FBScreenshot` 截屏（旋转时经 `UIGraphicsImageRenderer` 归一正向像素并编码 JPEG），冷启动未就绪期不受 `app_not_ready` 拦截）
- `tea.waitTransient({ matchText, matchMode?, timeoutMs? })` → `{ matched: true, timedOut: false, kind: "toast" | "notification", text, elapsedMs } | { matched: false, timedOut: true, elapsedMs }`（事件驱动等待系统瞬态反馈，零 `uiTree` 轮询；绕过 Helper 的宿主侧动作由各 Provider 在派发前通过 `POST /action_boundary` 对齐 2s 回看窗口，iOS 动作边界同时清空 `activeBannerTexts` 使跨动作重复通知横幅不触发假超时；`timeline:` 记命中状态与文字；`matchMode` 默认 `"contains"`，`"regex"` 经 `portablePattern` 校验转译；`timeoutMs` 范围 `100..5000` 默认 `3000`；正常超时绝不抛错以便脚本分支；自绘在常规控件树里的提示仍用 `uiTree()` / `findElements()`）

### 4. 动作（单路径派发、无隐式降级或重试；返回 `ActionResult = { dispatched: true, detail?, warning? }`；派发完成不等于动画落定，调用后建议至少等待 `200ms` 再调用 `uiTree()`，点击输入框聚焦后也建议至少等待 `200ms` 再调用 `typeText()`）

通用选择器 `Selector`（**严格单拼写 camelCase**，所有 `tea.*` 均执行未知选项白名单校验，传入拼错字段或旧下划线别名立即报 `[invalid_argument]` 并列出允许字段）：`matchText`、`matchLabel`、`matchType`（Android 同时匹配完整类名与末段短类名，与 `uiTree` 短标签一致）、`matchId`、`anchorText`（必须搭配其他 `match*`）、`matchIndex`、`matchMode`（**默认 `"contains"`**，支持 `"contains" | "exact" | "regex"`，其中 `"regex"` 经 `portablePattern` 校验转译）。双端点击/长按动作（`click_element`/`long_press_element`）均强制 `visibleOnly = true`（排除裁切后屏外 `[0,0][0,0]` 节点），`swipe({ within: selector })` 透传 `visible_only: true` 过滤屏外容器。Android 与 iOS 均先对**同窗口 + 同非窗口类型（排除 `Application`/`Window`）+ 至少含一个非空语义属性且全部语义属性一致 + 完全相同非空像素边界**的幽灵节点去重；在选择器动作（`tea.click(selector)` 含 `longPress: true`、`tea.swipe({ within })`）中，去重后若仍命中多个真实目标且未显式传 `matchIndex`，默认作用于 `matchIndex=0` 并通过 `ActionResult.warning` 与 `timeline:` 显式告警（不再以 `ambiguous_element` 硬失败），0 命中仍报 `element_not_found`，显式 `matchIndex` 越界仍报 `element_index_out_of_range`。

- `tea.click(selector | { ref, longPress?, timeoutMs? } /* 仅 iOS */ | [x, y] | { x, y, unit?, description?, longPress?, durationMs?, expectedWidth?, expectedHeight? } | FastFindResult, coordOpts?)` → `{ dispatched: true, detail?, warning? }`（JS 层无独立 `tea.longPress()` 方法，长按统一通过 `longPress: true` 触发并路由至 Helper `POST /long_press_element`）：
  - **严格 `timeoutMs` 校验（`0..500ms`）与 trace 记录**：传选择器或 iOS `ref` 时，设备侧可选短暂等待 `timeoutMs` **默认 `0ms`（不轮询重试），合法范围 `0..500ms`**（仅用于极短微稳定；MCP `kernel.ts` 对非有限数、`< 0` 或 `> 500` 直接报 `[invalid_argument]`，不再静默夹紧）；调用方显式传入 `timeoutMs` 时原样记入 `trace.jsonl` `args`。宿主机 HTTP 预算基线 Android `6000ms`、iOS 选择器/引用/手势与抓树为 `30_000ms`（就绪探测 `6_000ms`，完整超时常量以 `mcp_server/src/device/ios/ios-provider.ts` 为单一真源，避免慢 AX 快照期间 Host 抢先掐断 Helper 的语义超时报错）。
  - **iOS 专属 `@eN` 短引用点击（`supportsElementRef: true`）**：传入 `{ ref: "@e9", longPress?, timeoutMs? }` 时，非 iOS 平台（Android）直接报 `[invalid_argument]`；`ref` 严格单拼写 `/^@e[1-9]\d*$/`，与选择器匹配字段（`matchText`/`matchLabel`/`matchType`/`matchId`/`anchorText`/`matchMode`/`matchIndex`）、`includeSystemUi` 及坐标互斥，混用或格式非法报 `[invalid_argument]`。MCP 下发 `{ ref, timeout_ms, duration_ms? }`（省略 `selector`）至 `POST /click_element` / `POST /long_press_element`；iOS Helper 复用最新 `GET /tree` 登记的实时 `liveAxElements` 句柄发起单元素属性探针（`probeAttributesForAxElement:` + `OrientationGeometry.fromSpringboardPortrait*` + `OcclusionChecker.resolveTapPoint`），校验有效性、屏内可见边界与同窗口/跨窗口遮挡（局部遮挡优先取 `VisiblePoint`，被遮挡时在错误路径补充单点 OS Hit-Test 诊断报 `target_occluded`）后派发单次点击/长按，失效或离屏报 HTTP 409 `stale_element`；`ref` 同步记入 `trace.jsonl` `args` 与 `timeline:`（`click(ref="@e9")` / `longPress(ref="@e9")`）。
  - 坐标与视觉定位结果默认自动附带最近观察尺寸做 `screen_geometry_changed` 防护（命中 `screen_geometry_changed` 时主动清空 `Session.geometry`）；传选择器时适用跨端 `visibleOnly` 过滤、同边界去重与多匹配默认 `matchIndex=0` + `warning`；iOS 传选择器或 `ref` 时无状态检查当前前景应用（未就绪报 `app_not_ready`），坐标点击不受拦截。
- `tea.typeText(...)` → `{ dispatched: true, detail?, warning? }`（**纯已聚焦单步输入**，拒绝 `value`、`match*`、`anchorText`、`matchIndex`、`matchMode`、`includeSystemUi`、`timeoutMs` 等未知键并报 `[invalid_argument]`；不查树、不隐藏点击、不轮询焦点，输入前由调用方显式 `tea.click(...)` 并等待 `>= 200ms`；因不依赖快照，不受 `app_not_ready`、`target_occluded` 或 `uiTree` 节流拦截）：
  - **Android**：`tea.typeText(textOrOpts: string | { text: string; append?: boolean }, opts?: { append?: boolean })` — 端侧单次调用 `service.findFocus(FOCUS_INPUT)` 跨多窗口探测当前聚焦输入（零焦点轮询），无焦点立即报 `no_focus`，不可编辑立即报 `not_editable`，否则仅走无障碍 `ACTION_SET_TEXT`（默认覆盖且 `""` 原子清空，`append: true` 追加；控件拒绝时直报 `set_text_rejected`，绝不暗切剪贴板或退回按键流）。
  - **iOS（`ios-simulator` / `ios-device`）**：`tea.typeText(textOrOpts: string | { text: string })` — 向当前焦点一次性派发键盘事件（无自动清空；传 `append`、空串 `""` 或多余第二参数均直接报 `[invalid_argument]`，且报错提示不提及 `{ append }`；底层派发失败报 `set_text_failed`；清空需显式 `tea.pressKey("backspace", { count })` 或点清除按钮；仅承诺派发，动作后通过观察确认）。
- `tea.setClipboard(text: string | { text: string })` → `{ dispatched: true, detail?, warning? }`（**全平台通用纯剪贴板写入原语**：仅把明文写入设备系统剪贴板，零 UI 副作用，因此**不重置 `uiTree()` 500ms 节流计时器**；Android 经 Helper `/clipboard` 写入并可衔接 `tea.pressKey("paste")` 完成粘贴，iOS 模拟器与真机统一经 Helper `POST /clipboard` 标记边界并写入 `UIPasteboard.generalPasteboard.string`——遵循 DSH 纯派发原则、不暗切前台也不做后台回读猜测；iOS 双变体均由调用方点击或长按输入框在系统编辑菜单执行粘贴）
- `tea.swipe(opts)` → `{ dispatched: true, detail?, warning? }`（**全系统唯一滑动原语**，移除 `swipeTo` 与 `scrollUntilVisible`；全屏/百分比坐标计算经 `ensureDisplayGeometry` 优先调用轻量 `provider.displayMetrics()` 复用双端 `GET /ping` 读取旋转后实时尺寸，绝不暗中调用 `provider.tree()` 且不覆写 `Session.geometry`）：
  - **形态 1（方向滑）**：`{ direction: "up" | "down" | "left" | "right" /* 手指移动方向 */, within?: Selector | { ref: string } /* 仅 iOS */ | { left, top, right, bottom, unit?: "px" | "percent" }, distance?: number /* 10..90，默认 50 */, durationMs?: number /* 50..5000，缺省按像素行程自适应 350/550/800/900ms */, includeSystemUi?: boolean }`（垂直方向默认取容器宽 `60%` 避开边缘返回与字母索引条；水平取 `y = 50%`；`within` 为选择器时向 `/find_elements` 透传 `visible_only: true` 过滤屏外 `[0,0][0,0]` 容器，适用跨端同边界去重与多匹配默认 `matchIndex=0` + `warning`，iOS 同时受无状态前景 `app_not_ready` 守卫；`within: { ref: "@eN" }` 仅在 `supportsElementRef: true` 的 iOS 平台可用，Android 传入直报 `invalid_argument`，与 `includeSystemUi`/选择器/矩形混用或格式非法报 `invalid_argument`，经 Helper `POST /resolve_ref` 获取实时像素边界（过期或类型变化报 `stale_element`，`target=@eN`）并在 `timeline:` 渲染为 `swipe(<dir>, within=ref="@eN")`；全部转像素 `x1,y1,x2,y2,duration` 下发至 Helper `/swipe`）；
  - **形态 2（显式起止点拖拽）**：`{ from: [x1, y1], to: [x2, y2], unit?: "px" | "percent" /* 默认 "px" */, durationMs?: number /* 50..5000，缺省按像素行程自适应 */ }`。
- `tea.pressKey(key: PressKey | { key: PressKey, count? }, opts?: { count?: number })` → `{ dispatched: true, detail?, warning? }`（对象形态收到多余第二参数直接报 `[invalid_argument]`；按 `provider.capabilities().supportedKeys` 动态校验，不支持的按键立即报 `unsupported_key`；Android 支持 `home` / `enter` / `backspace` / `paste` / `back` / `recents` / `notifications`，其中 `back` / `home` / `recents` / `notifications` 走 Helper 全局动作，`enter` / `backspace` / `paste` 在 best-effort 标记 `POST /action_boundary` 后直走系统按键 `KEYCODE_ENTER` / `KEYCODE_DEL` / `KEYCODE_PASTE` 并支持 `count: 1..200`；iOS 支持 `home` / `enter` / `backspace`，失败报 `key_failed`）

### 5. 亚秒级视觉元素定位（受 `JEV_*` 环境变量门控）

- `tea.fastFindByImage(shot, target, opts?)` / `tea.fastFindByImage({ shot, target | targets, minPresenceProbability? })` → `FastFindResult | Record<string, FastFindResult>`：
  - 亚秒级纯视觉元素定位（单目标快捷写法或同屏 1～8 命名目标并发），复用 `tea.screenshot()` 的 `ScreenshotHandle`（从 `Session.issuedShots` 白名单安全读盘，跨轮可用并拒绝伪造句柄）。
  - 返回设备像素坐标（`box` / `center` / `expectedWidth` / `expectedHeight`），`present: false` 时省略坐标；单目标遇上游拒答仅隔离该目标返回 `{ ok: false, kind: "locate", refused: true, error }`；可直接传入 `tea.click(found, opts?)` 发起带尺寸守卫的单次点击。
  - 若 `JEV_*` 未配置或配置不完整，`preflight` 会在 `<system-reminder>` 中注入英文禁调提醒（`"Visual localization is not configured for this session; do not call tea.fastFindByImage()."`，不泄漏内部环境变量名），调用 `tea.fastFindByImage()` 统一报错 `vision_not_configured`。

### 6. App Map 本地知识图谱（`tea.map.*`）

> 归档层按 OS 家族统一采用 `-android` / `-ios` 目录后缀（`map/graph.ts` 导出 `isValidProjectDirName` / `projectDirNameError` 与 `check_archive.py` 1:1 对齐，不合规目录名或 `-ios-simulator`/`-ios-device` 记入 `audit_errors`；`map/cache.ts` 与 `map/frontmatter.ts` 移除未文档化的 `index.md` `platform:` 覆写，仅由目录后缀推导平台并通过 `normalizeOsFamily` 将活跃的 `ios-simulator` 与 `ios-device` 会话统一匹配到 `projects/<name>-ios/`，不与 `-android` 混淆）。

- `tea.map.overview({ workspaceRoot?, project?, root?, maxDepth?, includeAudit? })`
  - 当工作区 `projects/` 下存在多个项目、未传 `project` 且当前页无法唯一匹配单个项目时，返回 `{ initialized: true, multiple: true, projects, report }` 列出所有项目及其 `app_id`（不抛错）；单项目或指定 `project` 时返回完整图谱概览（含 `domain_count`）：存在领域文档时在 `stats:` 之后、`tree:` 之前输出 `domain:` 清单（`domain/glossary`、`domain/rules` 及其标题），`features:` 段落显示 `[panel]` / `[section]` / `[overlay]` 标签；`includeAudit: true` 额外输出 `orphan_features` 与 `dead_end_pages` 告警列表（均计入 `audit_warnings`），并在 `audit_errors` 拦截非嵌入 `Feature -> Page` 链接、非法 `kind`/`trigger`/`dismiss`、已废弃的 `notes/` 目录以及 `domain/` 额外文件或子目录。
- `tea.map.inspect({ workspaceRoot?, project?, node?, query?, route?, kind?, depth?, direction?, edgeTypes?, limit? })`
  - `kind: "panel" | "section" | "overlay"` 筛选（与 `node` 及 `route` 互斥）；`edgeTypes` 支持 `"parent" | "nav" | "lateral" | "back" | "feature" | "domain" | "embed" | "index"`；节点详情输出 `kind`、`trigger`、`dismiss`；`node` 支持带/不带 `pages/`/`features/`/`domain/` 前缀、相对子路径及纯文件名解析。
- `tea.map.route({ workspaceRoot?, project?, from, to, maxHops?, alternatives?, exclude? })`（`from`/`to`/`exclude` 均宽容支持带或不带 `pages/` 前缀、相对子路径、文件名或别名）

- `tea_get_api_reference`、`tea_reset` 与活跃会话内所有 `tea_run_code` 调用（`run_code_start` / 全部 `tea.*` 调用，含 `click` 显式 `timeoutMs` 与 iOS `ref` / `run_code_end`）、轮询事件 `event`（保留事件真实发生时间戳 `event_epoch_ms`，同时保留单调落盘 `ts` 与 `elapsed_ms`）及 `session_end` 全链路实时写入 `runs/<id>/trace.jsonl`，**全部字符串字段零截断**（`code`、`inspected_text`、`args`、`result`、`warning`、`error`/`error_msg`、`event.detail`、`session_end.note` 均完整原样落盘；`sanitizeTraceValue` 无字符串长度、数组长度、键数或深度上限，循环安全且跨 realm 保留 `Error`（`name`/`message`/`cause`/自有可枚举属性）、`Date`、`RegExp`、`Map`、`Set`，仅结构性跳过已落盘/二进制大载荷 `tree`/`matches`/`bytes` 并将 `Buffer`/`ArrayBuffer`/`SharedArrayBuffer`/TypedArray 记为 `"[Binary]"`；Worker 进程内部仅对 `child.stderr` 保留 `2000` 字符环形缓冲用于崩溃诊断，用户 `console.*` 经 IPC 传输且零截断）；运行取消（MCP 取消信号/超时/`tea_reset`/关账）通过 `AbortController` 叠加 `Session.closeSignal` 立即打断主进程排队与网络/ADB/视觉定位请求，并阻断终态后写 `trace.jsonl`。

---

## Run 级统一紧凑时间线格式

在 `tea_run_code` 结束时，先由 `TeaKernel.finalizeRun()` 拉取并去重设备事件写入 `scope.deviceEvents`，再由 `ReplManager.buildRunResponse()` 将本轮调用记录（`calls`/`inFlightCalls`）与流式 `inspect`/`console.*` 输出的宿主 `Date.now()` 时间戳按 `session.clockOffsetMs` 对齐至设备时钟后全量归并，统一以本轮脚本开始时刻 `runStartHostMs`（对齐至设备时钟）为 `0.0s`，**全部返回、不设条数上限**：

- **调用行**：除 `getCapabilities`、`listApps`、`map.overview` / `map.inspect` / `map.route` 外，每个 `tea.*` 调用各记一行：
  - 动作：`>>> <label>  ok <d.d>s`（含 `warning` 时附 `[warning: ...]`）或 `>>> <label>  error <code> <d.d>s`
  - 非动作调用（`uiTree` / `screenshot` / `isAccessibilityReady` / `findElements` / `waitTransient` / `fastFindByImage`）均在单行摘要中渲染耗时 `durationMs`（`formatDurationSec`）：
    - `uiTree`：`runs/<id>/trees/NNNN-uitree.txt (N lines)` + 耗时，触发 500ms 自动间隔时附 `, delayed X.Xs by uiTree throttle`（时间戳为发起调用时刻）
    - `screenshot`：`runs/<id>/shots/NNNN-screenshot.jpg (WxH)` + 耗时
    - `isAccessibilityReady` / `findElements` / `waitTransient` / `fastFindByImage`：单行就绪态 / 匹配数 / 命中文字 / 坐标摘要 + 耗时；其中连续多次 `isAccessibilityReady` `ready=false` 轮询在 `timeline:` 中保持自动折叠为单条汇总行（如 `isAccessibilityReady x14 ready=false (7.2s)`），`ready=true`、错误行及原始 `trace.jsonl` 保持完整不折叠
- **`inspect` / `console.*` 行**：在调用时间点展开，多行内容缩进挂在下方；截图（含嵌套在数组、对象、`Map`、`Set` 中）显示 `[image N: runs/<id>/shots/NNNN-screenshot.jpg]` 并在该行后内联返回对应 MCP 图片块。
- **设备事件行**：包含 `user_interaction`（Android 被动采集的人工物理触摸/按键）、`page_changed`（Android Activity 切换）、`app_changed`（iOS 前台应用切换）、非页面 `window_changed`（类名属于当前页或本会话见过的页面时从时间线过滤，保留弹窗与浮层）、`toast`、`notification`（不按 App 过滤，1.5s 同内容回声去重）、`keyboard_shown`/`keyboard_hidden`、`crash`、`anr`、`watchdog`、`process_died` 等；被过滤的页面回声事件仍完整写入 `trace.jsonl`。

```text
status: ok (3.8s)

timeline:
   -0.4s  window_changed        com.example.app.LoadingDialog
   +0.0s  >>> click(text="确认")  ok 0.2s
   +0.3s  toast                 "保存成功"
   +0.4s  page_changed          .EditActivity -> .MainActivity
   +0.6s  uiTree                runs/2026-12-04-a3f27c91bd/trees/0001-uitree.txt (64 lines)  0.3s
   +1.1s  screenshot            runs/2026-12-04-a3f27c91bd/shots/0001-screenshot.jpg (1080x2400)  0.2s
   +1.2s  inspect               result [image 1: runs/2026-12-04-a3f27c91bd/shots/0001-screenshot.jpg]
```

---

## 错误码与恢复目录

> `mcp_server/src/failure.ts` 的 `CATALOG` 与 `listReferenceRecoveryEntries(platform, visionConfigured)` 为全部运行期错误 `next:` 恢复指引及 `guidance.ts` `Error-Code Recovery Quick Table` 的唯一真源（外加紧随 `element_index_out_of_range` 之后的非错误 `ambiguous` 动作告警行；设备端 Helper、`device/types.ts`、`device/helper-http.ts` 与 `device/ios/device/device-adapter.ts` 的 `detail` 均严格只输出纯客观事实与必要命令，不夹带重复的恢复建议句）；按 `referenceScope`（`all` / `android` / `ios` / `ios-device`）与 `visionGate`（`configured` / `unconfigured`）精确过滤：全平台包含 `timeout`、`element_index_out_of_range`、`screenshot_failed`、`bad_request`、`invalid_argument` 与 `internal`；Android 额外包含 `no_focus` / `not_editable` / `set_text_rejected` / `screenshot_unsupported` / `authentication_failed` / `interrupted` 且不包含 `device_locked` / `set_text_failed`；iOS 包含 `app_not_ready` / `stale_element` / `set_text_failed` / `device_locked`；`ios-device` 变体额外包含 `device_not_paired`、`developer_mode_disabled`、`signing_identity_missing`；`vision_target_not_found` 与 `vision_error` 仅在视觉已配置时出现，`vision_not_configured` 仅在视觉未配置时出现。

| 错误码 | 说明与恢复指引 |
|---|---|
| `session_missing` | 未启动会话；先调用顶层 `preflight` |
| `helper_setup_required` | 设备端 Helper 缺失、未构建、未重签或版本不匹配（MCP 报错中对宿主机主目录路径统一脱敏为 `~`，并仅列逻辑检索来源不暴露宿主机绝对路径）；对外平台按报错中的命令在终端运行 `node <tea_skill_dir>/scripts/setup-helper.mjs --platform <platform> [--device <id>]` 查看实时进度完成准备后再重试 `preflight`（内部 WIP `ios-device` 直接指引 `apps/ios-helper/scripts/build-device-unsigned.sh` 与 `mcp_server/src/device/setup.ts` 的 `runHelperSetup({ platform: "ios-device" })`） |
| `app_not_ready` | （仅 iOS）当前前景或目标应用仍在冷启动、无障碍服务尚未就绪（仅在未就绪或 `kAXErrorServerNotFound` 时返回；Helper 仅提供纯事实 `detail`，恢复指引由 `failure.ts` 单一归口）；短暂等待并轮询 `tea.isAccessibilityReady(appId?)`（传入刚打开的 bundle ID 或省略查当前前景）直到 `ready === true`（或先用 `tea.screenshot()` 观察启动画面）后再调用 `uiTree()`、`findElements()` 或选择器/引用动作 |
| `stale_element` | （仅 iOS）`@eN` 元素引用已过期（不在最新 `uiTree()` 快照表、目标已消失/不可见或被原位复用导致控件类型变更；Helper 返回 HTTP 409）；重新调用 `tea.uiTree()` 查看当前界面并获取新 `@eN` 引用后重试 |
| `timeout` | 请求或底层 AX IPC 超时（含 iOS `kAXErrorIPCTimeout`，不再误映为 `app_not_ready`；已纳入全平台 `tea_get_api_reference` 恢复速查表）；先观察 `tea.uiTree()`、`inspect(await tea.screenshot())` 或 `timeline:` 核实实际状态后再决定是否重试 |
| `bad_request` | 请求参数、载荷格式或边界值非法（如 Helper HTTP 400 参数校验失败）；参照 `tea_get_api_reference` 修正参数范围与结构后重试 |
| `interrupted` | 手势或底层设备操作被系统打断（如 Android 手势 `onCancelled`）；先通过 `tea.uiTree()`、`inspect(await tea.screenshot())` 或 `timeline:` 观察当前界面状态，再决定是否重试 |
| `element_not_found` | 当前树未命中；检查 `tea.uiTree()`（应用窗口、弹窗、权限框、输入法与聚焦的系统面板默认已包含，仅需检查未聚焦的系统栏/覆盖层如常驻状态栏或导航栏时传 `includeSystemUi: true`）、尝试 `tea.swipe({ direction: "up" })` 或改用 `tea.fastFindByImage(...)` / 坐标点击 |
| `element_index_out_of_range` | 请求的 `matchIndex` 超出当前匹配数量（全平台 `tea_get_api_reference` 恢复表均已包含）；重读 `tea.uiTree()` 或 `tea.findElements()` 确认匹配总数后再选择索引 |
| `ambiguous`（动作告警） | 选择器动作（`tea.click(selector)` 含 `longPress: true`、`tea.swipe({ within })`）在同边界幽灵节点去重后若仍多匹配且未传 `matchIndex`，默认作用于 `matchIndex=0` 并通过 `ActionResult.warning` 与 `timeline:` 发出 `ambiguous` 告警（不再以错误码中断）；若目标并非第 0 项，用 `anchorText`、`matchId`、`matchLabel`、`matchType` 或 `matchMode: "exact"` 缩窄条件，或检查 `uiTree()`/`findElements()` 后指定 `matchIndex` |
| `no_focus` | 无聚焦输入框；先显式调用 `tea.click(...)` 点击目标输入域并等待 `>= 200ms` 焦点稳定，再调用 `tea.typeText(...)` |
| `set_text_rejected` / `not_editable` | 聚焦控件拒绝或不支持直接文本输入（Android `ACTION_SET_TEXT`）；通过 `tea.uiTree()` 检查可编辑子节点，或聚焦后用 `tea.setClipboard(text)` 写入剪贴板再粘贴（Android 衔接 `tea.pressKey("paste")`，iOS 通过系统编辑菜单点粘贴） |
| `set_text_failed` | （仅 iOS）`POST /text` 文本事件未能派发至当前聚焦控件（已纳入 iOS 恢复表）；通过 `tea.uiTree()` 核实焦点状态后显式 `tea.click(...)` 并等待 `>= 200ms` 重试，或改用 `tea.setClipboard(text)` + 系统编辑菜单粘贴 |
| `clipboard_failed` | 剪贴板写入失败；核实会话状态并重试 `tea.setClipboard(text)` 或改用 `tea.typeText(...)` |
| `key_failed` | 按键派发被拒绝（含 iOS `POST /key` 失败）；观察界面状态后重试 |
| `unsupported_key` | 请求的按键不被当前平台支持；通过 `tea.getCapabilities()` 查看 `supportedKeys` 并改用支持按键或界面控件 |
| `device_locked` | （仅 iOS）目标设备处于锁屏状态（`preflight` 经 `devicectl device info lockState` 前置拦截，或运行期设备侧检测到锁屏）；请先解锁设备后重试或重新 `preflight` |
| `device_not_paired` | 目标设备未与本机信任配对（`ios-device` 恢复表已包含）；请解锁设备并点击「信任此电脑」后重试 `preflight` |
| `developer_mode_disabled` | 目标设备未开启开发者模式（`ios-device` 恢复表已包含）；请在系统设置中启用开发者模式、重启解锁后重试 `preflight` |
| `signing_identity_missing` | 本机钥匙串中未找到有效的代码签名证书（`ios-device` 恢复表已包含）；请先登录 Xcode 或安装有效开发证书、运行准备入口后再重试 `preflight` |
| `display_metrics_unavailable` | 读取物理屏幕尺寸失败；确认解锁亮屏并重试或重新 `preflight` |
| `target_occluded` | 目标被上层窗口、跨进程系统弹窗、同窗口更高层遮罩或软键盘遮挡（Android 按快照高 Z 层校验，iOS 经单元素实时 `IsVisible`/`VisiblePoint` 属性探针与错误路径单点 OS Hit-Test 校验）；通过 `tea.uiTree()` 或 `inspect(await tea.screenshot())` 识别遮挡层或键盘，先关闭/处理遮挡（或按需滑动使目标可见）后重试 |
| `screen_geometry_changed` | 屏幕尺寸或旋转与上次观察不一致（捕获时自动清空 `Session.geometry`）；重读 `uiTree()` 或重新 `screenshot()` 后重试 |
| `vision_target_not_found` | 视觉定位未置信命中或被拒答（仅视觉已配置时出现在速查表）；把同一 `shot` 传给 `inspect(shot)` 交主模型核实或换选择器 |
| `vision_error` | 视觉定位服务异常或返回不可用结果（仅视觉已配置时出现在速查表）；检查诊断原因、瞬态可重试或交 `inspect(shot)` / `tea.uiTree()` 接管 |
| `vision_not_configured` | `JEV_*` 未完整配置（仅视觉未配置时出现在速查表），不可调用 `tea.fastFindByImage()` |
| `invalid_argument` | 一个或多个调用参数非法；查阅 `tea_get_api_reference` 确认精确参数名与范围后修正重试 |
| `invalid_selector` | 选择器或正则不合规（`portablePattern`） |
| `screenshot_failed` | 设备无法捕获截图（常见于受保护/安全窗口标志）；改用 `tea.uiTree()` 与 `tea.findElements()` 观察与操作 |
| `screenshot_unsupported` | （仅 Android）当前系统版本不支持 Helper 直接截图；重新 `preflight` 检测能力或通过 `tea.uiTree()` 观察 |
| `authentication_failed` | （仅 Android）设备 Helper 拒绝会话 Token；调用顶层 `preflight` 重建会话 |
| `internal` | 设备 Helper 发生未预期内部错误；核查 `detail` 与当前界面状态，持续出现时重新 `preflight` |
| `device_unreachable` | 传输断开；确认连接后重新 `preflight` |
