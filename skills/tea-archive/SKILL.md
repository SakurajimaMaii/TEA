---
name: tea-archive
description: 维护、建档与整理 TEA 的 App 档案（projects/<项目名>-<platform>/），含页面/功能拓扑与领域契约（domain/glossary.md、domain/rules.md）。用于测试或探索结束后依据 runs/<run_id>/ 复盘更新档案，或在未操作设备时依据对话、需求文档或既有档案初始化、建模、修订、重构与巡检项目档案。不用于操作设备执行测试，也不负责撰写 runs/<run_id>/result.md 测试报告。
---

## 一、适用时机

- **每轮测试或探索收尾时**：对照 `runs/<run_id>/` 复盘并更新本轮实际经过的页面/功能档案、`## UI Layout`、`## Interaction Constraints`、`unexplored` 核销与 `domain/` 领域契约。
- **长探索中途**：每新经过 2～3 个未建档页面时增量落盘，避免结尾集中遗漏。
- **建档、领域建模与整理**：依据对话、PRD/需求文档或既有档案初始化项目、沉淀/修订 `domain/glossary.md` 与 `domain/rules.md`，或重构、迁移、巡检 `projects/<项目名>-<platform>/`。

---

## 二、四条核心架构边界

> 字段细则、校验规则与命令速查见 [references/app-map.md](references/app-map.md)。

1. **四类产物严格分离、高内聚**
   - **`pages/**`**：以「同级文件 + 同名子目录」表达强从属父子嵌套，禁止在 YAML 写 `parent`；使用五类互斥 `route`（默认省略 / `layout` / `branch` / `modal` / `external`）。`index.md` 从真实启动或主框架入口起头；多入口共享页放顶层 `pages/`。
   - **`features/*.md`**：严格单层平铺，仅承载依附于某宿主页的局部面板、分区或浮层，由宿主页 `## Capabilities` 单向链接 `[[features/<功能名>]]`；禁止串联跨页、禁止反向链接 `pages/**`、禁止声明 `route` / `back_action`。
   - **`domain/`**：严格单层平铺，仅允许 `glossary.md` 与 `rules.md` 两份文件，不参与页面路由、不混入 UI 控件细节、严禁写日记体流水账。按需懒创建，仅在第一条专有术语或业务规则定稿时创建写入，`--init` 不预建空文件。
   - **交互约束按作用域留在 UI 层**：单页/单功能确定性交互契约写入对应文档可选 `## Interaction Constraints`，无则省略；主框架导航约束归属对应 `route: layout` 页；极少数全应用级纯 UI 约束归入 `index.md` 可选 `## Global Interaction Constraints`。
2. **永久契约与运行期观测分离**
   - `pages/`、`features/` 与 `domain/` 只记录跨账号、跨时刻稳定成立的结构、锚点、跳转、交互约束与领域契约；`pages/` 与 `features/` 必填 `updated_at` 与 `source_run`，`domain/` 豁免。
   - 临时活动浮窗、当轮具体数值/余额/榜单、瞬态 toast、偶发异常与历史工具绕行严禁写入档案，全部留在 `runs/<run_id>/`。
3. **内容完整度与 `## UI Layout` 裸 HTML 质量线**
   - 页面档案遵循 6 问完整度标准：零静默遗漏、已见未点开入 `unexplored`、严禁捏造未实测行为；正文专业概念严格使用 `domain/glossary.md` 规范词。
   - 非 `stub` 且非 `external` 的 `pages/` 页面必须在 `## UI Layout` 对照真实 `trees/` 或 `shots/` 独立裸写 `<div>` 空间线框，禁代码围栏、闭合前禁空行、块内禁 `[[...]]`、严禁压成 2～3 行泛化文字盒。
4. **原子维护与截图卫生**
   - 新建项目用 `check_archive.py --init`，目录名必须以 `-android` 或 `-ios` 结尾；改名或跨层级迁移一律用 `check_archive.py --move` 原子搬移并全库重写链接，严禁手工 `mv`。
   - `screenshots/` 仅为参考副本，单页建议 ≤ 3 张并及时清理孤儿图；常规截图直接原图拷入，仅当画面暴露明文密码、密钥或 Token 时遮盖对应区域；档案中引用账号使用 `` `credentials.yaml#/...` ``。

---

## 三、维护流程

无论输入源是本轮 `runs/<run_id>/` 实测记录，还是用户对话 / PRD / 既有文档，均走同一套流程：

1. **盘点依据**：读取现有 `projects/<项目名>-<platform>/`、`check_archive.py` 审计结果，以及本轮 `runs/<run_id>/` 或用户提供的需求资料；尚无项目目录时先 `--init` 建骨架。
2. **澄清与校准事实**：
   - **领域层**：
     - 实测收尾场景：零歧义纯事实（如已定稿术语新增实测 `_UI_` 映射、开场已确认条目）直接落盘；新专有术语、疑似同义词合并或与既有 `domain/` 的规则冲突，不擅自改写 `domain/`，汇总推荐方案留待交付后一次性向用户确认再批量合并。
     - 独立建档/整理场景（无活跃测试打断顾虑）：直接优先使用内置提问工具（不可用时文字提问）一次性澄清冲突词、模糊概念与不可逆红线，定稿即写入 `domain/glossary.md` / `domain/rules.md`。
   - **拓扑层**：核查 `index.md` 启动入口、`pages/` 顶层全局页与子目录归属及 `features/` 单向挂载；历史错挂或改名走 `check_archive.py --move`。
3. **落盘更新与清理**：新建或修订缺失/变更的 `pages/`、`features/`（对照真实 `trees/`/`shots/` 补厚 `## UI Layout`、核销 `unexplored`、归位 `## Interaction Constraints`、刷新 `updated_at` 与 `source_run`、按需拷入参考截图）与 `domain/`；清理未引用的 `screenshots/` 孤儿副本。
4. **校验闭环**：运行 `python3 <tea-archive_dir>/scripts/check_archive.py projects/<项目名>-<platform>`（同交报告时加 `--run runs/<run_id>`），逐项修复直至 0 Error，并核查清理或归位报告出的疑似错放文件/目录 Warning。

---

## 四、参考文档与脚本

| 文件 | 用途 |
|---|---|
| [references/app-map.md](references/app-map.md) | 权威规范：目录结构、YAML 契约、图谱规则、6 问标准、HTML 线框细则、`domain/` 格式、变更维护表与脚本命令 |
| [references/examples.md](references/examples.md) | 完整示范：各类页面、`features/` 与 `domain/{glossary,rules}.md` 写作及 HTML 线框样例 |
| [scripts/check_archive.py](scripts/check_archive.py) | 零依赖维护与校验脚本，黑盒调用（参数查 `--help`，不必通读源码） |
