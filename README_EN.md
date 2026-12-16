<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-en-light.svg" />
    <img src="docs/assets/banner-en-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-Ready-10B981?style=flat-square&logo=android&logoColor=white" alt="Android Ready" />
  <img src="https://img.shields.io/badge/iOS_Simulator-Developer_Preview_(macOS)-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS Simulator Developer Preview (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#platform-support">Platforms</a> ·
  <a href="#how-tea-works">How It Works</a> ·
  <a href="#why-tea-is-fast">Why TEA Is Fast</a> ·
  <a href="#living-app-map">App Map</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#usage-and-workspace">Usage</a>
</p>

**TEA (Test Engineer Anything)** turns any MCP-compatible AI agent (Claude Code, Cursor, Codex, Antigravity, VS Code, OpenCode) into a disciplined mobile test engineer — consulting your existing App Map first, confirming a structured test plan before touching a device, pausing to ask when blocked, delivering evidence-backed reports, and compounding every run's discoveries into a living visual App Map.

---

## Platform Support

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/platforms-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/platforms-en-light.svg" />
    <img src="docs/assets/platforms-en-light.svg" alt="TEA Platform Support: Android Ready, iOS Simulator (Developer Preview), iOS Physical Device In Development" width="100%" />
  </picture>
</p>

---

## How TEA Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-en-light.svg" />
    <img src="docs/assets/workflow-en-light.svg" alt="How TEA Works: Task, Recall, Confirm, Test, Archive" width="100%" />
  </picture>
</p>

- **Recall first, align upfront in one round**: Before touching any device, TEA checks the existing App Map, domain contracts, and `credentials.yaml`, then uses the built-in question tool once to confirm scope, account, preconditions, irreversible-action boundaries, and extra constraints (each with a smooth-execution recommended default).
- **Run autonomously without constant interruptions**: Once confirmed, execution proceeds end-to-end without popping up repeated confirmation prompts; on irreversible hard blockers or crashes, TEA records factual evidence and either continues remaining testable items or closes cleanly with what was verified.
- **Evidence-first delivery &amp; post-run sync**: Full timelines, screenshots, UI trees, and crash logs stay preserved in `runs/`, verified pages and routes sync into your reusable App Map, and newly discovered domain glossary merges or rule conflicts are batched once at delivery for your sign-off.

---

## Why TEA Is Fast

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-en-light.svg" />
    <img src="docs/assets/run-code-en-light.svg" alt="Why TEA Is Fast — The tea_run_code Architecture" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent runs a multi-step TypeScript flow (`tea_run_code`)**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "Save" });
const toast = await tea.waitTransient({ matchText: "Saved" });

const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter((n) => n.id?.includes("badge"))
  .map((n) => n.text);

const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA returns one clear `timeline:` + selected shots**

```text
status: ok (2.4s)

timeline:
   +0.0s  >>> openApp("com.example.shop")  ok 0.5s
   +0.5s  >>> click(text="Save")           ok 0.2s
   +0.8s  toast                            "Saved"
   +0.8s  waitTransient                    matched toast "Saved"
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

## Living App Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-en-light.svg" />
    <img src="docs/assets/archive-en-light.svg" alt="TEA Living App Map — Principles and Architecture" width="100%" />
  </picture>
</p>

Every App Map is stored as plain Markdown and Wikilinks that open directly in Obsidian's graph view with zero vendor lock-in. Screen routing (`pages/`), attached local feature panels (`features/`), and the lazily-created pure domain contract layer (`domain/`) stay cleanly separated; each page carries a visual HTML spatial wireframe, verified anchors, optional `## Interaction Constraints`, and an unexplored frontier, isolated from per-run evidence (`runs/`) so knowledge compounds without bloat.

---

## Quick Start

**Prerequisites**:

- **Common**: Node.js `>= 22` (optional: Python 3 for App Map format validation)
- **Android**: `adb` (Android Platform Tools); a physical Android device with USB Debugging enabled, or a running Android emulator (no JDK or full Android SDK required)
- **iOS Simulator (Developer Preview)**: macOS + Xcode &amp; iOS Simulator runtime, with a simulator running *(iOS physical device support is currently in development)*

> [!NOTE]
> On-device helper download and installation are handled automatically by the Agent on first run — no manual app installation, source checkout, or extra background service is required.

**1. Register the MCP server** (Cursor / Antigravity / standard MCP clients):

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

When testing **Android**, if your MCP client does not auto-detect `adb` from `PATH` or default SDK paths (or you want to specify a path explicitly), add `"env"` under `"tea"`. To enable sub-second visual locate (`tea.fastFindByImage`), add the 4 optional `JEV_*` keys as well:

```json
"env": {
  "TEA_ADB": "/path/to/adb"
}
```

| Variable | Scope | Description |
|---|---|---|
| `TEA_ADB` | Android only (optional) | Path to local `adb` binary (e.g. macOS `/Users/<you>/Library/Android/sdk/platform-tools/adb`); auto-detected from default SDK paths &amp; `PATH` if omitted; not needed for iOS Simulator |
| `JEV_PROVIDER` | Optional | Visual locate provider (`typesafe` for System One format; `openrouter` also supported) — omit all 4 `JEV_*` keys if you don't need `tea.fastFindByImage` |
| `JEV_API_KEY` | Optional | Visual locate API key (provide together with the other 3 `JEV_*` keys when enabling `tea.fastFindByImage`) |
| `JEV_BASE_URL` | Optional | Endpoint URL (`https://api.typesafe.ai` for System One; `https://openrouter.ai` for OpenRouter) |
| `JEV_MODEL` | Optional | Model name (`jev-latest` for System One; `typesafe/jev-latest` for OpenRouter) |

<details>
<summary>Other MCP clients (Claude Code, VS Code, Codex CLI, OpenCode)</summary>

- **Claude Code**:
  ```bash
  claude mcp add tea -- npx -y tea-mcp@0.1.2
  ```
  *(Android with explicit `adb`: append `-e TEA_ADB=/path/to/adb`; optional visual locate: append `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`)*
- **VS Code**:
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.1.2"]}'
  ```
  *(Android with explicit `adb`: add `"env":{"TEA_ADB":"/path/to/adb"}` to the JSON object)*
- **Codex CLI** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.1.2"]

  # Optional environment variables:
  # [mcp_servers.tea.env]
  # TEA_ADB = "/path/to/adb"          # Android only: explicit path to adb
  # JEV_PROVIDER = "typesafe"         # Optional visual locate (System One format)
  # JEV_API_KEY = "your-api-key"
  # JEV_BASE_URL = "https://api.typesafe.ai"
  # JEV_MODEL = "jev-latest"
  ```
- **OpenCode** (`opencode.json`):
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
  *(Android with explicit `adb`: add `"environment": { "TEA_ADB": "/path/to/adb" }` under `"tea"`)*

</details>

**2. Install the matching companion skills** (upfront alignment, autonomous test execution, test reports &amp; App Map / domain maintenance):

Download the matching `tea-skills-v0.1.2.zip` from [GitHub Releases](https://github.com/cipherTing/TEA/releases) and extract it into your agent's skills directory (for example `~/.claude/skills/`):

```bash
unzip tea-skills-v0.1.2.zip -d ~/.claude/skills/
```

**3. Try your first prompt** (with an Android device/emulator connected via `adb`, or an iOS Simulator running):

- **Android**:
  ```text
  Test the Settings app on my Android device: open "About phone" and verify that device information loads properly.
  ```
- **iOS Simulator**:
  ```text
  Test the Settings app on my iOS Simulator: open "General -> About" and verify that device information loads properly.
  ```

To audit or tidy an existing App Map directly, just ask in plain language:

```text
Audit and organize the App Map in this workspace: fix misplaced routes, reconcile domain terms & rules, and run validation.
```

*Building from source or contributing? See the [development guide](docs/development/README.md).*

---

## Usage and Workspace

### Workspace Outputs &amp; Credential Safety

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *Per-run test records*
- `trace.jsonl` — complete action, throttle &amp; event timeline
- `shots/` &amp; `trees/` — raw screenshots &amp; UI tree snapshots
- `logs/` — Crash / ANR / Watchdog diagnostic logs
- `result.md` — structured test report with YAML metadata

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Reusable App Map (OS family suffix `-android` / `-ios`)*
- `index.md` — app identity, real launch entry points &amp; optional `## Global Interaction Constraints`
- `domain/` — lazily-created domain glossary (`glossary.md`) &amp; declarative business rules (`rules.md`)
- `pages/**` — route hierarchy, HTML wireframes &amp; optional `## Interaction Constraints`
- `features/*.md` &amp; `screenshots/` — attached local panels, sections, overlays &amp; reference shots

</td>
</tr>
</table>

> [!NOTE]
> Keep test accounts in workspace-root `credentials.yaml`. Archives and reports only cite field paths (`credentials.yaml#/...`), regular reference shots are kept as-is (mask only if plaintext passwords, API keys, or tokens appear on screen), and `check_archive.py` automatically scans for accidental plaintext leaks.

<details>
<summary>Reference: 5 MCP tools &amp; <code>tea.*</code> script APIs</summary>

**MCP Tools**: `preflight` (verify helper readiness &amp; attach device) · `tea_get_api_reference` (platform API signatures &amp; idiomatic orchestration patterns) · `tea_run_code` (run TS/JS test flow) · `tea_reset` (reset script session) · `landing` (end session &amp; preserve `runs/`)

| Category | Available inside `tea_run_code` |
|---|---|
| **Session Info** | `tea.getCapabilities()` |
| **Apps &amp; Links** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observe &amp; Wait** | `tea.uiTree()`, `tea.findElements()`, `tea.screenshot()`, `tea.waitTransient()`, `tea.isAccessibilityReady()` *(iOS only)* |
| **Interactions** | `tea.click()`, `tea.typeText()`, `tea.setClipboard()`, `tea.swipe()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, requires `JEV_*`)* |
| **App Map Queries** | `tea.map.overview()`, `tea.map.inspect()`, `tea.map.route()` |
| **Helpers** | `parseTree(snap)`, `inspect(...values)`, `console.*`, `setTimeout` / `clearTimeout` |

</details>

<details>
<summary>System Overview</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
    <img src="docs/assets/architecture-en-light.svg" alt="TEA System Overview" width="100%" />
  </picture>
</p>

</details>

---

**Acknowledgments**: Special thanks to **DSH's CUA (Computer Use Agent)** for inspiring TEA's `run_code` script orchestration and selective `inspect(...)` workflow.

**License**: [Apache License 2.0](LICENSE) (the third-party `WebDriverAgentLib` embedded in the iOS Helper is licensed under the [BSD-3-Clause License](https://github.com/appium/WebDriverAgent/blob/master/LICENSE), Copyright © 2015-present Facebook, Inc.)
