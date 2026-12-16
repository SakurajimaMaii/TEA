<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-zh-light.svg" />
    <img src="docs/assets/banner-zh-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>简体中文</strong> &nbsp;|&nbsp; <a href="README_EN.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-已可用-10B981?style=flat-square&logo=android&logoColor=white" alt="Android 已可用" />
  <img src="https://img.shields.io/badge/iOS_模拟器-开发者预览版_(macOS)-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS 模拟器 开发者预览版 (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#平台支持">平台支持</a> ·
  <a href="#tea-如何工作">工作流程</a> ·
  <a href="#为什么-tea-这么快">为什么这么快</a> ·
  <a href="#越测越懂你的-app-档案">App 档案</a> ·
  <a href="#安装与上手">安装与上手</a> ·
  <a href="#日常使用与工作区">日常使用</a>
</p>

**TEA（Test Engineer Anything）** 让任意支持 MCP 的 AI Agent（Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode）像真实移动端测试工程师一样工作——开测前先查阅已有应用档案、与你对齐测试方案后再动手，执行中遇阻主动暂停沟通，测完后输出带实证的测试报告并把新认识持续沉淀成可视化 App 档案。

---

## 平台支持

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/platforms-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/platforms-zh-light.svg" />
    <img src="docs/assets/platforms-zh-light.svg" alt="TEA 平台支持矩阵：Android 已可用、iOS 模拟器（开发者预览版）、iOS 真机开发中" width="100%" />
  </picture>
</p>

---

## TEA 如何工作

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-zh-light.svg" />
    <img src="docs/assets/workflow-zh-light.svg" alt="TEA 如何工作：下达任务、查阅档案、确认方案、执行测试、输出归档" width="100%" />
  </picture>
</p>

- **先查档案，一次问清再动手**：动手前先查已有页面地图、领域契约与 `credentials.yaml`，通过内置提问工具一次性确认范围、账号、前置条件、不可逆操作边界与补充约束（每题带流畅执行的默认推荐），拍板后再操作设备。
- **自主跑完，尽量不中途打扰**：测试一旦开始按约定全自动推进，不反复弹窗打扰；遇到不可逆硬阻塞或崩溃时如实留证，还有剩余可测项就继续推进，无剩余项则基于已有观察直接收尾交付。
- **实证交付，测后沉淀档案与术语**：全程保留时间线、截图、界面树与崩溃日志，交付基于实测事实的报告，同步更新页面地图；新发现的领域术语合并或规则冲突在交付末尾一次性汇总确认，不擅自污染领域真源。

---

## 为什么 TEA 这么快

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-zh-light.svg" />
    <img src="docs/assets/run-code-zh-light.svg" alt="为什么 TEA 这么快 — tea_run_code 执行架构" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent 在 `tea_run_code` 中编排一段连贯操作**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "保存" });
const toast = await tea.waitTransient({ matchText: "已保存" });

const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter((n) => n.id?.includes("badge"))
  .map((n) => n.text);

const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA 返回清晰时间线与按需选中的截图**

```text
status: ok (2.4s)

timeline:
   +0.0s  >>> openApp("com.example.shop")  ok 0.5s
   +0.5s  >>> click(text="保存")           ok 0.2s
   +0.8s  toast                            "已保存"
   +0.8s  waitTransient                    matched toast "已保存"
   +0.9s  page_changed                     .Edit -> .Home
   +1.1s  uiTree                           runs/.../0001-uitree.txt
   +1.7s  screenshot                       runs/.../0001-screenshot.jpg
   +1.8s  inspect                          { toast, badges: ["3"] }
                                           [image 1: inline MCP image]
```

</td>
</tr>
</table>

---

## 越测越懂你的 App 档案

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-zh-light.svg" />
    <img src="docs/assets/archive-zh-light.svg" alt="越测越懂你的 App 档案（App Map）原理与理念" width="100%" />
  </picture>
</p>

App 档案以纯 Markdown 与 Wikilink 保存，可直接用 Obsidian 打开成可交互的知识图谱，零私有格式锁定。页面路由主干（`pages/`）、局部功能叶子（`features/`）与懒创建的纯净领域契约层（`domain/`）三者清晰分层，每页自带可渲染的 HTML 空间线框、定位锚点、可选 `## Interaction Constraints` 与未探索前沿，并与单次运行的动态记录（`runs/`）严格隔离，让每一轮测试都成为下一轮的起点。

---

## 安装与上手

**开始前准备**：

- **通用**：Node.js `>= 22`（可选：Python 3，用于运行 App 档案格式校验）
- **Android**：已安装 `adb`（Android Platform Tools）；准备一台开启 USB 调试的 Android 真机，或启动一台 Android 模拟器（无需安装 JDK 或完整 Android SDK）
- **iOS 模拟器（开发者预览版）**：macOS + Xcode 及 iOS Simulator 运行时，并保持目标模拟器处于运行状态*（iOS 真机支持目前正在开发中）*

> [!NOTE]
> 设备端 Helper 的下载与安装会在首次测试时由 Agent 自动完成，无需手动安装 App、拉取源码或提前启动后台服务。

**1. 注册 MCP 服务**（Cursor / Antigravity / 标准 MCP 客户端）：

```json
{
  "mcpServers": {
    "tea": {
      "command": "npx",
      "args": ["-y", "tea-mcp@0.1.2"]
    }
  }
}
```

测试 **Android** 时，若客户端未自动探测到本机 `adb`（或希望显式指定路径），在 `"tea"` 下补充 `"env"` 即可；如需启用亚秒级视觉定位（`tea.fastFindByImage`），再按需追加 4 个 `JEV_*` 字段：

```json
"env": {
  "TEA_ADB": "/path/to/adb"
}
```

| 环境变量 | 适用范围 | 说明 |
|---|---|---|
| `TEA_ADB` | 仅 Android（可选） | 本机 `adb` 可执行文件路径（如 macOS `/Users/<用户名>/Library/Android/sdk/platform-tools/adb`）；未设置时自动探测默认 SDK 目录与 `PATH`，仅测试 iOS 模拟器时无需配置 |
| `JEV_PROVIDER` | 可选 | 视觉定位服务商（按 System One 格式填 `typesafe`，亦支持 `openrouter`）；不用 `tea.fastFindByImage` 时可省略全部 4 个 `JEV_*` 字段 |
| `JEV_API_KEY` | 可选 | 视觉定位服务 API 密钥（启用 `tea.fastFindByImage` 时与其余 3 项一起填写） |
| `JEV_BASE_URL` | 可选 | 服务地址（System One 格式填 `https://api.typesafe.ai`；OpenRouter 填 `https://openrouter.ai`） |
| `JEV_MODEL` | 可选 | 模型名称（System One 格式填 `jev-latest`；OpenRouter 填 `typesafe/jev-latest`） |

<details>
<summary>其他客户端配置（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

- **Claude Code**：
  ```bash
  claude mcp add tea -- npx -y tea-mcp@0.1.2
  ```
  *（Android 如需显式指定 `adb`，追加 `-e TEA_ADB=/path/to/adb`；如需启用视觉定位，追加 `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`）*
- **VS Code**：
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.1.2"]}'
  ```
  *（Android 如需显式指定 `adb`，在对象内添加 `"env":{"TEA_ADB":"/path/to/adb"}`）*
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.1.2"]

  # 按需启用环境变量：
  # [mcp_servers.tea.env]
  # TEA_ADB = "/path/to/adb"          # 仅 Android：显式指定 adb 路径
  # JEV_PROVIDER = "typesafe"         # 可选视觉定位（System One 格式）
  # JEV_API_KEY = "your-api-key"
  # JEV_BASE_URL = "https://api.typesafe.ai"
  # JEV_MODEL = "jev-latest"
  ```
- **OpenCode**（`opencode.json`）：
  ```json
  {
    "mcp": {
      "tea": {
        "type": "local",
        "command": ["npx", "-y", "tea-mcp@0.1.2"]
      }
    }
  }
  ```
  *（Android 如需显式指定 `adb`，在 `"tea"` 内添加 `"environment": { "TEA_ADB": "/path/to/adb" }`）*

</details>

**2. 安装同版本配套 Skills**（开启开场决策提问、自主测试执行、测试报告与 App 档案维护）：

前往 [GitHub Releases](https://github.com/cipherTing/TEA/releases) 下载对应版本的 `tea-skills-v0.1.2.zip`，解压到你的 Agent Skills 目录（例如 `~/.claude/skills/`）：

```bash
unzip tea-skills-v0.1.2.zip -d ~/.claude/skills/
```

**3. 发出第一条指令**（已通过 `adb` 连接 Android 设备/模拟器，或已启动一台 iOS 模拟器）：

- **Android**：
  ```text
  帮我测一下 Android 手机系统设置里的「关于手机」页面，确认能正常打开并显示设备信息。
  ```
- **iOS 模拟器**：
  ```text
  帮我测一下 iOS 模拟器「设置」里的「通用 → 关于本机」页面，确认能正常打开并显示设备信息。
  ```

如果是已有项目档案想集中整理路由、补厚线框或梳理领域契约，也可以直接用自然语言让 Agent 整理：

```text
帮我巡检并整理当前工作区的 App 档案，修正错挂路由、梳理领域术语与规则并跑完格式校验。
```

*如需从源码构建或参与开发，请参阅 [开发文档](docs/development/README.md)。*

---

## 日常使用与工作区

### 工作区产出与凭据边界

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *单次测试事实与证据*
- `trace.jsonl` — 全链路操作、节流与设备事件日志
- `shots/` 与 `trees/` — 实拍截图与界面树快照
- `logs/` — Crash / ANR / Watchdog 诊断日志
- `result.md` — 带 YAML 元数据的结构化测试报告

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *长期复用的 App 档案（按 OS 家族使用 `-android` / `-ios`）*
- `index.md` — 应用身份、真实启动入口与可选 `## Global Interaction Constraints`
- `domain/` — 懒创建的领域词表（`glossary.md`）与声明式业务规则/红线（`rules.md`）
- `pages/**` — 页面路由树、HTML 空间线框与可选 `## Interaction Constraints`
- `features/*.md` 与 `screenshots/` — 依附宿主页的局部面板/分区/浮层与参考截图

</td>
</tr>
</table>

> [!NOTE]
> 测试账号与密码统一存放在工作区根目录的 `credentials.yaml` 中；档案与报告里只写 `credentials.yaml#/...` 字段引用，常规截图原图复用（仅当画面暴露明文密码、密钥或 Token 时才遮盖对应区域），并由 `check_archive.py` 自动反查明文凭据防线。

<details>
<summary>速查手册：5 个 MCP 工具与 <code>tea.*</code> 脚本 API</summary>

**MCP 工具**：`preflight`（校验 Helper 就绪并连接设备）· `tea_get_api_reference`（获取平台 API 手册与通用编排模式）· `tea_run_code`（运行 TS/JS 测试脚本）· `tea_reset`（重置脚本环境）· `landing`（结束会话并完整保留 `runs/`）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **会话信息** | `tea.getCapabilities()` |
| **应用与链接** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()`、`tea.isAccessibilityReady()` *（仅 iOS）* |
| **交互操作** | `tea.click()`、`tea.typeText()`、`tea.setClipboard()`、`tea.swipe()`、`tea.pressKey()` |
| **视觉定位** | `tea.fastFindByImage()` *（可选，需配置 `JEV_*`）* |
| **档案查询** | `tea.map.overview()`、`tea.map.inspect()`、`tea.map.route()` |
| **辅助函数** | `parseTree(snap)`、`inspect(...values)`、`console.*`、`setTimeout` / `clearTimeout` |

</details>

<details>
<summary>整体结构图</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-zh-light.svg" />
    <img src="docs/assets/architecture-zh-light.svg" alt="TEA 整体结构" width="100%" />
  </picture>
</p>

</details>

---

**致谢**：特别感谢 **DSH 的 CUA（Computer Use Agent）** 项目，TEA 的 `run_code` 脚本编排与按需 `inspect(...)` 工作流深受其启发。

**开源协议**：[Apache License 2.0](LICENSE)（iOS Helper 内嵌的第三方组件 `WebDriverAgentLib` 采用 [BSD-3-Clause](https://github.com/appium/WebDriverAgent/blob/master/LICENSE) 协议，Copyright © 2015-present Facebook, Inc.）
