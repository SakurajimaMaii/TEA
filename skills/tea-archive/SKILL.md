---
name: tea-archive
description: 维护、建档与整理 TEA 的 App 档案（projects/<项目名>-<platform>/）。用于测试或探索结束后依据 runs/<run_id>/ 复盘更新页面/功能档案与测试笔记，或新建、修订、重构、巡检项目档案。不用于操作设备执行测试，也不负责撰写 runs/<run_id>/result.md 测试报告。
---

# TEA App 档案建档与整理（`tea-archive`）

## 一、何时归档

- **每轮测试或探索收尾时**：对照本轮 `runs/<run_id>/` 复盘，更新本轮实际经过的页面档案、路由归属、UI 示意、`unexplored` 与测试注意点。
- **长探索中途**：每新经过 **2～3 个未建档页面** 时即可增量落盘，避免集中到结尾大面积遗漏。
- **专项新建或整理**：需要初始化、修订、重构或巡检 `projects/<项目名>-<platform>/` 档案时直接按本流程处理。

---

## 二、四条核心边界

1. **目录、路由与四类文件归属边界**
   - **`pages/**`（`Page -> Page` 路由主干）**：采用「同级文件 + 同名子目录」表达强从属父子嵌套（目录层级即父子归属，严禁在 YAML 声明父节点）。五类互斥 `route` 字段（仅 `pages/` 允许声明）：
     - 常规 **`page`**（**必须省略 `route`**）：整屏压栈/替换路由；
     - **`layout`**：持久化主框架，引擎自动为直属 `branch`/嵌套 `layout` 合成 1 跳 `lateral` 横向切换边；
     - **`branch`**：主框架内平级分支，**必须直接位于 `route: layout` 子目录下**；
     - **`modal`**：覆盖层弹窗——局部模态放所属父页子目录，全局多入口模态放顶层 `pages/`（允许 `back_action`）；
     - **`external`**：跳出本应用/主域名的外部边界终点（免报死胡同，豁免四必含小节、裸 `<div>` 与必含截图）。
     - **入口与顶层归属铁律**：`index.md` 的 `## 入口页` 必须从真实冷启动或主框架入口起头（严禁跳过首页直挂二级页）；**多入口共享的全局页面**（搜索页、内容/商品详情页、个人/作者主页、登录页等）一律放顶层 `pages/`，由各来源页在 `## 页面跳转` 显式链接，绝不强塞在某条临时路径的子目录下。
   - **`features/*.md`（`Page -> Feature` 单向挂载叶子）**：严格单层平铺，仅记录依附于某宿主页的局部复杂功能块（可选 `kind: panel | section | overlay`、`trigger`、`dismiss`）。**`features/` 不是流程、严禁串联跨页**；由宿主页 `## 页面功能` 单向链接 `[[features/<功能名>]]`，严禁声明 `route`/`back_action` 或写出指向 `pages/**` 的非嵌入 Wikilink（报错拦截）。
   - **`## 测试注意` vs `notes/general.md`（按作用域单一归属、不双写）**：仅对单页或单功能生效的操作坑、定位技巧与判定口径 → 写入对应文档可选 **`## 测试注意`**（无则省略）；仅**跨页面、全应用级成立**的长期通用规律与环境约束 → 写入 **`notes/general.md`**（上限 3000 字，带 `（YYYY-MM-DD · runs/<run_id>）` 尾标，禁用相对时间，失效即删改）。
   - **永久契约 vs 运行期观测（严格分离）**：`pages/` 与 `features/` 只记跨账号、跨时刻稳定成立的结构、规则、定位锚点与实测跳转（必填 YAML `updated_at` 与 `source_run`）；**临时/偶发活动浮窗、当次运行具体人数/余额/榜单、临时 toast/报错回显、某轮尝试步数与瞬态现场观察严禁写入档案，留在 `runs/<run_id>/`**。
2. **内容完整度与 `## UI 示意` 质量线**
   - 页面档案须让没见过屏幕、手头无设备的读者答清 6 问（怎么认出这页 / 长什么样 / 能干什么与规则 / 从哪来去哪怎么回 / 怎么稳定操作 / 还有什么没测）；坚持**零静默遗漏**（已见未点开入 `unexplored`）与**严禁捏造未实测行为**。
   - `## UI 示意` 必须对照真实 `trees/` 或 `shots/` 从上到下还原空间骨架（顶栏左右控件、横向 Tab/筛选/指标条、列表或卡片内部排布、可滚动/折叠区、底栏/浮层及关键控件文案或稳定定位特征），裸写 `<div>`（禁套代码围栏、最外层 `<div>` 闭合前禁空行、块内禁写 `[[...]]`），**严禁压成 2～3 行泛化文字盒**。
3. **原子维护与截图卫生**
   - 新建项目骨架用 `check_notes.py --init`（目录名必须以 `-android` 或 `-ios` 结尾）；页面、子树或功能的改名与跨层级迁移**一律用 `check_notes.py --move`** 原子搬移并全库重写链接，严禁手工 `mv`。
   - `screenshots/` 仅为参考副本（原图永久留在 `runs/<run_id>/shots/`），单页建议 ≤ 3 张，及时清理未被引用的孤儿图，绝不伪造尚不存在的截图链接。
4. **凭据与密钥脱敏红线**
   - 档案与笔记绝不写入 `credentials.yaml` 明文账号、密码、密钥、验证码或 Token（一律写 `` `credentials.yaml#/...` `` 引用）。
   - **常规页面截图直接原图拷入 `screenshots/`，不要对昵称、UID、头像等普通界面内容打码**；仅当截图画面中确实暴露了明文密码、密钥或 Token 时，才遮盖对应凭据区域。

---

## 三、如何归档（统一 5 步闭环）

1. **盘点依据**：读取本轮 `runs/<run_id>/{trace.jsonl,trees/,shots/}` 和/或现有 `projects/<项目名>-<platform>/` 文件与 `check_notes.py` 输出；尚无项目目录时先 `--init` 建骨架。
2. **校准入口与路由**：核查 `index.md` 真实启动/主框架入口、`pages/` 顶层全局页与子目录从属关系及 `features/` 单向挂载；历史错挂或改名统一走 `check_notes.py --move`。
3. **建档、补厚线框与核销**：新建缺失页面/功能或修订已有文档——对照真实 `trees/`/`shots/` 补厚过于粗略或失真的 `## UI 示意`，核销已点开实测的 `unexplored`，补全锚点/`## 页面跳转`/`back_action`，刷新 `updated_at` 与 `source_run`，按需直接拷入参考截图（仅画面露出明文密码/密钥/Token 时才遮盖）。
4. **笔记按作用域归位与清冗余**：单页/单功能坑写入对应文档 `## 测试注意`（已有则合并去重）；跨页全应用规律合入 `notes/general.md` 并删改失效旧条目（如有旧中文笔记文件名则更名为 `notes/general.md` 并更新引用）；清理未引用的 `screenshots/` 孤儿副本。
5. **校验反馈闭环（直至 0 Error）**：运行 `python3 <tea-archive_dir>/scripts/check_notes.py projects/<项目名>-<platform>`（同交报告时加 `--run runs/<run_id>`），按输出逐项修复直至 **0 Error** 并尽量清零可修复 Warning。

---

## 四、参考文档与脚本索引（按需一跳查阅）

| 文件 | 何时读取 / 使用 |
|---|---|
| [references/app-map.md](references/app-map.md) | 建档、改路由或核对字段级细则时查阅（顶部带目录）：目录基准、YAML 全字段合法值、Wikilink 反毛线球规则、6 问页面标准与正反例、HTML 写法细则、`notes/` 格式、6 类页面变化维护表、`check_notes.py` 命令速查 |
| [references/examples.md](references/examples.md) | 首次建档或不确定某类页面（`layout`/`branch`/`modal`/常规 `page`/`external`、`features/`）写法与 `## UI 示意` 线框粒度时按需读取（顶部带目录） |
| [scripts/check_notes.py](scripts/check_notes.py) | 零依赖维护与校验脚本，作为黑盒执行（查参数跑 `python3 <tea-archive_dir>/scripts/check_notes.py --help`，不必先通读源码） |
