# App 档案规范、领域契约与维护

App 档案是面向后续测试的**应用语义契约与界面路由地图**（而非实时测试的逐帧镜像），用于在开测前快速对齐业务术语、规则边界、页面拓扑与定位锚点，并在对话与实测过程中**持续修订维护**。以下应用、页面与术语均为通用示例。

## 目录

1. [文件路径与链接基准](#文件路径与链接基准)
2. [嵌套路由目录、五类路由与 `features/` 划分](#嵌套路由目录五类路由与-features-划分)
3. [`index.md` 写法](#indexmd-写法)
4. [YAML Frontmatter 契约](#yaml-frontmatter-契约)
5. [Wikilink 与图谱连接规则](#wikilink-与图谱连接规则)
6. [页面档案通用标准](#页面档案通用标准)
7. [能力契约与运行期观测](#能力契约与运行期观测)
8. [完整示例](#完整示例)
9. [UI Layout HTML 写法细则](#ui-layout-html-写法细则)
10. [`domain/` 领域契约与建模](#domain-领域契约与建模)
11. [后续测试发现变化时如何更新](#后续测试发现变化时如何更新)
12. [初始化、维护与自检脚本命令速查](#初始化维护与自检脚本命令速查)

## 文件路径与链接基准

所有项目目录统一采用 **`projects/<项目名>-<platform>/`** 命名（后缀必须为 `-android` 或 `-ios`，例如 `projects/示例应用-android/`、`projects/示例应用-ios/`，由 `check_archive.py` 强校验）；项目内文件和 Wikilink 路径都从所属项目根目录开始计算：

| 文件位置 | 用途与内容 | 从其他文档如何引用 |
|---|---|---|
| `index.md` | 应用身份（`name`、`app_id`）、简介、账号组指引、`## Entry Pages`，以及可选 `## Global Interaction Constraints`（仅极少数全应用级纯 UI 约束） | `[[index]]` |
| `domain/glossary.md` | 业务术语词表（懒创建）：专有业务术语、1～2 句定义、界面原文映射 `_UI_` 与 `_Avoid_` 边界 | `[[domain/glossary]]` 或 `[[domain/glossary#小节名]]` |
| `domain/rules.md` | 领域规则与红线（懒创建）：跨页面长期成立的声明式业务不变量、状态流转、角色权限与不可逆禁区 | `[[domain/rules]]` 或 `[[domain/rules#小节名]]` |
| `pages/<页名>.md` | 顶层常规页面/框架容器/全局模态/外链页（可直接在同级建 `pages/<页名>/` 挂子页） | `[[pages/启动与登录]]`、`[[pages/主页]]` |
| `pages/<...>/<父页>/<子页>.md` | 任意深度嵌套子路由（物理树即逻辑树，目录即父节点） | `[[pages/主页/我的]]`、`[[pages/主页/我的/设置]]` |
| `features/<功能名>.md` | 页面依附的局部复杂功能点（展开面板、页内分区、局部浮层；严格单层平铺、`Page -> Feature` 单向挂载） | `[[features/筛选面板]]` |
| `screenshots/<文件名>.jpg` | 参考截图（支持 `.jpg`/`.png`，helper 默认压为 `.jpg`；常规页 ≥ 1 张，建议 ≤ 3 张；`route: external` 豁免必含截图；`features/` 按需附） | `![[screenshots/<文件名>.jpg]]` |

完整目录结构参考：

```text
./
├── credentials.yaml                       # 按项目组存放账号与密钥资料
├── projects/<项目名>-<platform>/          # 必须以 -android 或 -ios 结尾（如 示例应用-android）
│   ├── index.md                           # 应用 UI 总入口：项目身份证 + ## Entry Pages + 可选 ## Global Interaction Constraints
│   ├── domain/                            # 100% 纯净领域层（懒创建，单层平铺，仅允许以下 2 个文件，不参与页面路由）
│   │   ├── glossary.md                    # 通用语言词表（首条术语定稿时创建）
│   │   └── rules.md                       # 跨页业务不变量、角色边界与安全红线（首条规则定稿时创建）
│   ├── screenshots/                       # 外观参考图（![[screenshots/...]]）
│   ├── features/                          # 页面依附功能叶子（单层平铺、Page -> Feature 单向挂载）
│   │   ├── 筛选面板.md
│   │   └── 快捷工具悬浮层.md
│   └── pages/                             # 业务路由页面（同级文件 + 同名子目录，任意深度）
│       ├── 启动与登录.md                  # 默认 page（省略 route）
│       ├── 主页.md                        # route: layout（持久化主框架）
│       ├── 主页/                          # 主页的直属子路由
│       │   ├── 发现.md                    # route: branch
│       │   ├── 发现/
│       │   │   └── 推荐.md                # branch 下的下钻 page
│       │   ├── 我的.md                    # route: branch
│       │   └── 我的/
│       │       ├── 侧边菜单.md            # route: modal（局部模态）
│       │       └── 设置.md                # 下钻 page（可继续建 设置/账号安全.md 等）
│       ├── 全局弹窗.md                    # 顶层 route: modal（全局多入口模态）
│       ├── 外部协议页.md                  # 顶层 route: external（外部边界终点）
│       ├── 编辑资料.md
│       └── 搜索页.md
└── runs/<run_id>/
    ├── result.md                          # 测试结果报告（可直接引用 shots/、trees/ 与 logs/）
    ├── trace.jsonl                        # 本轮运行全链路日志（不清理）
    ├── shots/                             # 本轮实拍截图（不清理）
    ├── trees/                             # 本轮界面树快照（不清理）
    ├── logs/                              # 本轮捕获的诊断日志（如 crash / ANR / watchdog，不清理）
    └── journal.md                         # 长过程或交接记录（按需）
```

运行报告另存在 `runs/<run_id>/`。报告引用 App 页面或领域档案时，使用相对 Markdown 链接（如 `[编辑资料](../../projects/示例应用-android/pages/编辑资料.md)`、`[领域词表](../../projects/示例应用-android/domain/glossary.md)`），引用本轮现场截图、界面树或日志直接写 `shots/...`、`trees/...` 与 `logs/...`。

## 嵌套路由目录、五类路由与 `features/` 划分

1. **同级文件 + 同名子目录**：
   - 从用户与业务视角发生明显界面切换时，对应 `pages/` 下的一份页面档案，不耦合底层实现类名。简单的页内状态或轻开关留在当前页 `## UI Layout` 与 `## Capabilities` 中（可分 `###` 小节），不必硬拆文件。
   - 节点路径为 `pages/<...>/<名称>.md`；需要拆出下级子路由时，直接在同级建立同名目录 `pages/<...>/<名称>/` 并放入 `<子页>.md`，支持**任意深度自然嵌套**（目录名支持含点号如 `pages/v1.0/`）。目录层级即父子归属，**无需且禁止在 YAML 中声明父节点**。
   - **多入口共享的全局页面放顶层 `pages/`**：物理目录树表达的是**强从属归属**（`layout` 下的直属 `branch`、单入口直属子页、局部 `modal`）。凡是可从多个入口进入的全局共享页面（如搜索页、内容/商品详情页、个人/作者主页、登录页），**应放在顶层 `pages/`**，由各来源页在 `## Navigation` 中显式链接，不要强挂在某一条临时路径的子目录下；且 `index.md` 的 `## Entry Pages` 必须从真实冷启动或主框架入口起头，不能跳过首页直接挂二级页。
   - **目录硬不变量**：`pages/` 下任意非空子目录 `pages/.../<X>/` 必须存在同级父文件 `pages/.../<X>.md`（缺失则报错）；空子目录会收到清理或补充子文档警告；若 `pages/.../<X>.md` 与 `pages/.../<X>/<X>.md` 同时存在，会警告无需在目录内重复建同名文件。
2. **五类互斥 `route`（仅 `pages/` 允许声明）**：
   | `route` 值 | 定位与语义 | 嵌套与校验规则 |
   |---|---|---|
   | 默认 **`page`**（**必须省略**） | 常规整屏压栈/替换路由 | 省略 `route`（或为空/`null`/`~`）；**显式写 `route: page`、大写或列表均报错** |
   | **`layout`** | 持久化框架容器，承载直属 `branch` 或嵌套 `layout` 原位平级切换 | 非 `stub` 的 `layout` 若无任何直属 `branch` 或嵌套 `layout` 子页会发出告警 |
   | **`branch`** | 在所属 `layout` 内原位平级切换的页内分支 | **必须直接位于 `route: layout` 子目录下**（顶层或父页非 `layout` 均报错）；自身可建同名目录挂下钻页 |
   | **`modal`** | 临时覆盖当前路由、不推进主栈、关闭原地恢复 | 位于子目录 = 局部模态（`back_action` 回目录父页）；位于顶层 `pages/` = 全局多入口模态（允许 `back_action` 且 0 警告、免报 `dead_end_pages`） |
   | **`external`** | 跳出本应用或主域名的外部边界终点 | 免报 `dead_end_pages`、允许顶层 `back_action` 且 0 警告；**豁免四必含小节、裸 `<div>` 与必含截图要求**（若仍写了 HTML 块、链接或截图仍按规则校验） |
   - **自动合成 `lateral` 横向切换边**：在 `layout` 容器内，直属 `branch` 与嵌套 `layout` 同级节点之间会自动支持 1 跳 `lateral` 原位切换（优先复用 `layout` 中记录的入口文案，显式 `## Navigation` 优先级更高）；一旦进入压栈的 `page`/`modal`/`external` 子页，外层 Tab 切换会被隔离，避免误漏外层导航。
3. **`features/<功能名>.md`（页面依附功能，单层平铺、单向挂载）**：
   - `features/` 专门存放**依附于某宿主页面的局部复杂功能点**（如滑出抽屉、复合筛选面板 `panel`、复杂页内交互分区 `section`、局部交互浮层 `overlay`），**绝不用于串联两个页面的操作历程**（跨页流转永远由 `pages/` 各自的 `## Navigation` 串联，形成纯粹的 `Page -> Page` 主干路由网）。
   - **拓扑方向铁律**：由宿主页面在 `## Capabilities` 中**单向链接** `[[features/<功能名>]]`（`Page -> Feature`）；**严禁在 `## Navigation` 中挂载 `[[features/...]]`**（`## Navigation` 只放 `Page -> Page` 路由），也**严禁在 `features/*.md` 正文中写出指向 `pages/**` 的非嵌入 Wikilink**（两者均会阻断校验并报错，功能文档内可用纯文字写明所属页面）；未被任何 `pages/**` 链接的功能文件会触发 `orphan_features` 孤儿功能告警。
   - **与 `pages/` `route: modal` 的划分**：具备独立路由身份或全应用多处共用入口的弹窗（如全局活动弹窗、多入口支付弹窗）建在 `pages/` 并标注 `route: modal`；仅附着在单一页面内触发的面板/侧栏/组件规则，写入 `features/`（可标注 `kind: panel | section | overlay`、`trigger`、`dismiss`）。
   - **严格单层平铺，禁止嵌套子目录**；**严禁声明 `route` 与 `back_action`**；**不参与页面主干寻路**。需要交代外观与位置时，可自带 `## UI Layout`（裸 HTML 线框）与可选的 `## Reference Screenshots`（建议 ≤ 3 张）。
4. **`domain/` 的边界**：`domain/` 严格单层平铺，**仅允许 `glossary.md` 与 `rules.md`**，存放与页面路由正交的业务通用语言与跨页声明式规则，不参与页面主干寻路，也不混入 UI 控件细节。

## `index.md` 写法

`index.md` 位于项目根目录，YAML 头部仅必填 `name` 与 `app_id`（用于标识应用，供自动定位当前项目）。

**应用 UI 总入口定位**：`index.md` 负责充当“项目身份证 + 启动入口”——正文简要说明应用用途、账号资料组引用（如有），以及 `## Entry Pages`（链接 1～2 个真实冷启动/登录或主框架入口页，不要跳过首页直接挂二级页）。仅当存在**真正跨全应用所有页面成立的纯 UI 技术交互约束**（如全应用采用自绘引擎无语义节点、全应用列表首屏异步占位加载）时，可附加可选的 **`## Global Interaction Constraints`**（无则省略；主框架导航交互归属对应 `route: layout` 页，单页特性归属对应 `pages/`/`features/` 的 `## Interaction Constraints`）。全库页面树与待探索前沿保存在各 `pages/` 文档中，无需在 `index.md` 手工维护全量页面清单。

````markdown
---
name: 示例应用
app_id: com.example.app
---

# 示例应用

用于浏览内容、下达订单与管理个人资料。

账号资料组：工作目录中的 `credentials.yaml` → `example_qa`。

## Entry Pages

- [[pages/启动与登录]]：未登录冷启动入口。
- [[pages/主页]]：登录后主框架容器页。
````

工作目录 `credentials.yaml` 示例（任何档案与报告仅写 `` `credentials.yaml#/...` `` 字段引用路径，字段名含 `~` 写 `~0`，含 `/` 写 `~1`，绝不写明文凭据）：

```yaml
example_qa:
  accounts:
    member:
      username: "<测试账号>"
      password: "<测试密码>"
      verify_code: "<固定测试验证码>"
```

## YAML Frontmatter 契约

所有 `pages/**/*.md` 与 `features/*.md`（含 `status: stub`）**必须包含 YAML 头部并填写 `updated_at` 与 `source_run`**；`domain/{glossary,rules}.md` **豁免**这两项（支持测前对话直接落盘），且严禁声明页面/功能专属字段。字段约定如下：

| 字段 | 是否必填 | 合法值与格式 | 作用 |
|---|---|---|---|
| `updated_at` | **`pages/` 与 `features/` 必填** | `YYYY-MM-DD` 合法公历日期（以电脑本地时区日期为准，如 `2026-11-30`） | 标注档案最后实测或修订日期；缺失、列表、相对时间或非法公历日期均报错 |
| `source_run` | **`pages/` 与 `features/` 必填** | `runs/<run_id>`（格式 `runs/YYYY-MM-DD-<10位小写十六进制>`） | 追溯写入或修订该档案时所依据的测试运行目录；缺失或格式非法均报错 |
| `route` | **仅 `pages/` 选填** | `layout` \| `branch` \| `modal` \| `external`（大小写敏感；常规 `page` **必须省略**） | 表达页面纯 UI 路由语义；显式写 `route: page`、列表、未知值或在 `features/`/`domain/`/`index.md` 中声明均报错 |
| `kind` | **仅 `features/` 选填** | `panel` \| `section` \| `overlay`（可省略，禁列表与空引号 `""`） | 标注页面依附功能的交互形态：滑出/弹出面板 `panel`、页内固定分区 `section`、局部浮层 `overlay`；用于 `map.overview` 与 `map.inspect({ kind })` 筛选；写在 `features/` 之外报错 |
| `trigger` | **仅 `features/` 选填** | 标量字符串（禁列表与空引号 `""`） | 说明如何从宿主页触发展开该功能（如 `"点击顶部筛选按钮"`）；写在 `features/` 之外报错 |
| `dismiss` | **仅 `features/` 选填** | 标量字符串（禁列表与空引号 `""`） | 说明如何收起或退出该局部功能（如 `"点击空白遮罩或关闭按钮"`）；写在 `features/` 之外报错 |
| `aliases` | 选填 | 字符串列表，如 `[我的, 个人中心]` | 记录界面别称/多语言原文，便于按界面叫法快速反查定位 |
| `tags` | 选填 | 多标签组合（按需 0～3 个，禁空白与 `#`，字母统一小写） | 用于**跨目录、跨页面的多维聚簇与筛选**（与路径、`route` 及标题/`aliases` 正交），主要承载三类横切维度（可组合）：① **业务域归属**；② **测试约束与状态副作用**（如资金交易、写持久状态、高风险不可逆操作、强鉴权边界）；③ **非典型载体与交互特性**（如内嵌网页、持续动态媒体、非标准自绘控件）。普通页无跨页聚簇价值时省略 `tags`；严禁把页面标题本身或其翻译写成标签 |
| `back_action` | 选填（**`features/` 与 `domain/` 严禁声明**） | 纯文字动作说明（仅亲自实测可稳定返回或关闭时填写） | 在子目录内自动生成 `子页 -> 目录父页` 的 `back` 返回边；顶层 `pages/<页名>.md` 仅 `modal` 与 `external` 允许声明且零警告，顶层 `page`/`layout`/`branch` 声明会触发告警；在 `features/` 或 `domain/` 声明直接报错 |
| `status` | 选填 | `verified`（默认）\| `stub` \| `broken`（禁列表与空引号 `""`/`''`） | 当主框架或已挂入跳转的页面尚未来得及补全内容时临时标 `stub` |
| `unexplored` | 选填 | 字符串列表，如 `[在线客服, 关于]` | 记录当前页内已见但未展开建档的入口，作为探索前沿，避免造空文件或断链 |

**目录层级即父子归属，无需且禁止在 YAML 中声明父节点**：目录路径已唯一确定父节点关系，在 YAML 中额外声明 `parent` 字段会被报错拦截。

**`unexplored` vs `status: stub`**：未点开的普通入口优先记在来源页的 `unexplored` 列表；只有少数已确定挂进跳转链路或先建了框架壳文件时才临时标 `status: stub`（同样须填 `updated_at` 与 `source_run`），随后尽快补齐。

## Wikilink 与图谱连接规则

### 基本链接写法

- **完整路径节点链接**：`[[pages/编辑资料]]`、`[[pages/主页/我的]]`、`[[pages/主页/我的/设置]]`、`[[features/筛选面板]]`、`[[domain/glossary]]`、`[[domain/rules]]`；需要界面别名显示文字时写 `[[pages/主页/我的|我的]]`；在 Markdown 表格内写显示文字时竖线需转义为 `[[pages/主页\|首页]]`。
- **页内小节锚点**：不拆出子文件或功能文件的局部面板、分栏开关优先写成当前页 `##` / `###` 小节，并用 `[[pages/编辑资料#昵称规则]]` 锚定；引用领域规则或术语区块可写 `[[domain/rules#Invariants]]`。
- **截图嵌入**：截图嵌入写 `![[screenshots/文件名.jpg]]` 或 `![[screenshots/文件名.png]]`（可用 `|400` 调整显示宽度）。

### 图谱连接四条铁律

1. **目录归属、横向合成与显式跳转解耦**：目录路径直接表达主从父子关系；`route: layout` 下直属 `branch`/`layout` 间的同级切换由引擎自动合成 `lateral` 边，无需在每个分支页重复交叉铺满所有其他分支链接（仅需为特定入口覆盖跳转描述时再手写）；`## Navigation` 重点记录 `layout -> branch` 入口、向子目录或常规页面的正向压栈跳转、跳出当前 `layout` 容器，以及非平凡跨级跳转。
2. **常规返回记 `back_action`，不在正文滥加回边**：从子目录页面收起/返回目录父页（或关闭全局 `modal`、退出 `external`）时，实测后写入 YAML `back_action`，**不要在 `## Navigation` 中重复写 `返回 [[父页]]`**；只有会跨越多级直达某页时才在 `## Navigation` 中写出显式链接。
3. **`## Navigation` 严格保持纯 `Page -> Page`**：每条一行一目标，写入目标页面 Wikilink、触发入口描述及已验证的定位特征（文本 / 控件属性 / 视觉特征）；**严禁在 `## Navigation` 中挂载 `[[features/...]]` 或 `[[domain/...]]`**（领域引用写在 `## Capabilities` 或 `## Interaction Constraints` 中）。
4. **严禁推断与留死链**：绝不从“能进入 B”倒推“B 能返回 A”；绝不给尚未建档的目标写 `[[...]]` 死链（记在 `unexplored` 或普通文字中）。

## 页面档案通用标准

**判定标准**：一个没见过这个页面、手上也没有设备的测试者，只读这份档案，就能回答下面 6 个问题。

| # | 问题 | 必须写清的内容 | 对应章节 |
|---|---|---|---|
| 1 | 我怎么确认自己在这页 | 页面标识（能拿到时写）、标题，以及至少一个本页独有控件的定位锚点（`matchId` / `matchText`） | YAML、`## Capabilities` |
| 2 | 页面长什么样、东西在哪 | 从上到下完整的区块排布，含可滚动区、折叠区；每个可交互控件都出现在示意图里；见过不同状态（空数据、加载中、未登录与已登录）时写明差异，并注明截图是哪种状态 | `## Reference Screenshots`、`## UI Layout` |
| 3 | 这页能干什么、规则是什么 | 每个可交互入口对应的业务能力、生效条件、校验规则、提交与放弃的语义（专业术语对齐 `domain/glossary.md`） | `## Capabilities` |
| 4 | 从哪来、到哪去 | 至少一条实测过的进入路径；每个入口实测的去向（页面、功能面板、弹窗或外部页）；怎么返回 | `## Navigation`、`back_action` |
| 5 | 怎么稳定地操作 | 只对本页成立的确定性交互契约：定位策略、异步加载标志、滚动裁切与遮挡边界 | `## Interaction Constraints`（可选） |
| 6 | 还有什么没测 | 看到了但没点开的入口 | YAML `unexplored` |

**三条贯穿原则**

1. **零静默遗漏**：页面上看到的每一个可交互元素，要么写进功能或跳转，要么列进 `unexplored`。
2. **只写稳定事实**：只写跨账号、跨时刻都成立的内容；动态数据写成语义槽位。
3. **事实有据可查**：每条页面/功能事实都能追溯到 `source_run`；没实测过的标“未实测”，不推测。

功能文档（`features/*.md`）用同一套标准，第 4 问换成“怎么唤出、怎么关闭”（对应 `trigger` / `dismiss`）。

## 能力契约与运行期观测

按上节原则 2，编写任何 `pages/` 或 `features/` 文档前，严格划分「永久页面契约」与「单次运行观察」：

- **页面锚点与语义槽位写法**：正文与 `## UI Layout` 写清稳定的控件定位锚点（`matchId`/`matchText`/`clipped=` 提示及局部容器滑动提示）与持久化业务规则，动态计数写成语义槽位（如“商品数量（当前/上限）”）。
- **严禁将 `runs/<run_id>/` 运行期事实混入页面档案**：
  - ❌ **错例（运行期观测混入 Page）**：“今天订单列表里有 5 笔待付款订单，弹出一个限时节日促销浮窗，顶部横幅显示系统正在维护（+1.0s 界面仍在刷新）。”
  - ✅ **正例（Page 永久契约）**：“订单列表按状态分栏展示每笔 **Order** 摘要与状态槽位；顶部筛选栏右侧存在可横向滑动的状态标签条（左滑可展开右侧隐藏标签，留意 `clipped=right`），点击「筛选」按钮展开 `[[features/筛选面板]]`。”
  - 临时活动浮窗、当轮触发的具体提示语、偶发超时与失败现场快照，只留在 `runs/<run_id>/result.md` 或 `shots/` / `trees/` / `logs/`。

- **`## Capabilities` 描述能力与规则，不复述界面摆件**：页面外观与区块排布已由截图与 `## UI Layout` 表达；`## Capabilities` 聚焦业务能力与生效规则，并将复杂局部面板/分区拆入 `features/`，在本节以 `[[features/<功能名>]]` 单向挂载。仅看到入口但未实测交互行为的能力，按原则 1 与原则 3 标“未实测”并归入 `unexplored`。
- **单页 / 单功能的 `## Interaction Constraints`（可选）**：位于 `## Capabilities` / `## Behavior` 之后、`## Navigation` 之前，承载上表第 5 问（仅对当前页面或功能长期成立的确定性自动化交互契约）；无特别约束时直接省略，不留空节，不写入 `domain/`。

## 完整示例

各类页面（`layout`、`branch`、`modal`、常规 `page`、`external`）、页面依附功能（`features/*.md`：`panel` / `overlay`）与领域契约（`domain/glossary.md`、`domain/rules.md`）的完整 Markdown 模板及合格 HTML 线框示范已拆至同级 [examples.md](examples.md)（首次建档或不确定写法与线框粒度时按需查阅）。

## UI Layout HTML 写法细则

`## UI Layout` 表达页面或功能模块的**完整空间布局线框**（从上到下的分区排布、横向排列关系、文字标题、主要可交互控件位置与稳定定位特征），兼顾 Obsidian 原生渲染与 Agent 纯文本读档理解 2D 结构；随界面改版持续修订维护。

- **硬性最低质量线（禁止敷衍）**：必须结合真实界面树（`trees/`）或截图还原顶栏左右控件、Tab/筛选条、列表或卡片内部元素排布、折叠/滚动区与底栏/浮层，用 `display:flex` 表现横向结构，并在主要可交互控件旁标出真实文案或稳定定位特征（`id`/属性）；
  - ❌ **禁止写成 2～3 行泛化文字盒**：如 `<div style="padding:12px;border:1px solid #aaa;"><div>搜索框</div><div>分类标签</div><div>结果卡</div></div>`（信息密度极低，无法体现控件位置与结构，核查时必须重写补厚）；
  - ✅ **合格写法**：参考 [examples.md](examples.md) 中各类页面的完整线框示范，按真实上下分层 + 左右 flex 排布还原核心控件与分区。
- 非 `stub` 且非 `external` 的 `pages/` 页面均须结合真实画面在 `## UI Layout` 小节下**独立裸写一份**（`route: external` 豁免四必含小节、裸 `<div>` 与必含截图要求，但若仍写了 HTML 块、链接或截图仍按规则校验）；`features/` 需要直观呈现按钮/面板布局时同样在 `## UI Layout` 下直接裸写；
- **严禁套 ```` ```html ```` 或任何代码围栏**；
- **最外层 `<div ...>...</div>` 闭合前内部严禁出现空行**（空行会截断 Markdown 的 HTML 块渲染）；
- 使用 `div`、`span`、`strong`、`p`、`br` 和行内样式排布区块形状、flex 横向排列、边框与圆角；不写脚本或交互事件；
- 不在 HTML 块内部写 `[[...]]` 链接；
- `pages/` 参考截图保存在 `screenshots/` 下（常规页至少 1 张、建议 ≤ 3 张，超过会触发拆分建议警告，建议拆入 `pages/<当前路径>/` 或 `features/`；`route: external` 豁免必含截图但同样校验 `> 3` 张警告），用 `![[screenshots/...]]` 嵌入 `## Reference Screenshots`；`features/` 按需附（同样建议 ≤ 3 张）；不在任何文档中引用的孤儿截图也会触发清理提示（自动跳过 `.DS_Store` 等隐藏文件）。

## `domain/` 领域契约与建模

`pages/` 与 `features/` 描述界面拓扑与控件契约，`runs/` 保留当次运行证据，**`domain/` 专门沉淀与应用业务本身绑定的通用语言与声明式规则**。目录严格单层平铺，**仅允许 `glossary.md` 与 `rules.md` 两份文件**（禁止子目录，禁止杂项专题文件，不混入 UI 控件或前端实现细节）。

### 1. 懒创建

- **读取与对齐节奏**：
  - `check_archive.py --init` **不会**预建 `domain/` 或空的 `glossary.md` / `rules.md`；读取阶段 `domain/` 不存在时静默跳过。
  - 等到**第一条专有业务术语或跨页业务规则真正确认**后再创建对应文件并写入真实条目。

### 2. `domain/glossary.md`

直接遵循四条纪律：
1. **只收本应用专有业务术语**：通用技术/测试概念（如加载、超时、弹窗、输入框）不入表。
2. **有主见，显式排除易混词**：同一概念有多种叫法时选定唯一规范词，把容易混淆或废弃的别名列入 `_Avoid_`。
3. **定义极简（1～2 句）**：定义“是什么”，不写操作流程或页面实现细节。
4. **术语互引加粗**：定义中提及词表内其他术语时写 `**Term**`，自然表达概念关系；同时用 `_UI_` 标注被测应用界面上实际呈现的控件或文案标签；若应用包含多个清晰子域，在文件内用 `## <Sub-domain>` 分组，不拆文件。

```markdown
# Example App

Core order and billing domain vocabulary.

## Language

**Order**:
A confirmed purchase request placed by a **Customer** for one or more items.
_UI_: Order, My Orders
_Avoid_: Purchase, Transaction

**Invoice**:
A payment request for an **Order**, sent to its **Customer** after delivery.
_UI_: Invoice
_Avoid_: Bill, Receipt

**Customer**:
A person or organization that places an **Order**.
_UI_: Member
_Avoid_: Client, Buyer, Account
```

### 3. `domain/rules.md`

仅记录跨页面长期成立的声明式契约，**不写日记体流水账**；规则变更就地修订，失效即删；历史临时异常或底层工具绕行严禁入库，只留 `runs/<run_id>/`。

- **`## Invariants`**：跨页面成立的业务守恒规律、核心对象状态迁移边界与生效前提。
- **`## Roles & Guardrails`**：各账号角色权限边界（账号仅写 `` `credentials.yaml#/...` `` 引用，禁明文）及默认禁止触发的不可逆操作。

### 4. 消费与分阶段建模

- **消费**：所有测试与报告在提及领域概念时统一使用 `domain/glossary.md` 规范词，不漂移至 `_Avoid_` 同义词。
- **分阶段建模与合并（测试期间绝不打断用户）**：
  1. **开测前**：若需求本身存在未收录专有词、冲突叫法或口径歧义，并入开场 5 题中的范围题一并确认；确认后当场写入 `domain/`。
  2. **测试执行中**：遇到新术语、文案变化或规则冲突时，照常继续测试，只留存客观界面原文与事实证据，留到收尾统一处理。
  3. **测试结束后**：零歧义纯事实（如已定稿术语新增实测 `_UI_` 映射）可直接落盘；需要人拍板的新专有术语、疑似同义词合并（并入已有词条 `_UI_`/`_Avoid_` 还是拆为独立术语）或规则冲突（产品缺陷 vs 业务变更），在交付测试报告末尾优先在单次调用中通过内置提问工具为每个待确认项各设 1 道独立选择题（无内置提问工具时直接文字分条提问）并附推荐方案，确认后再批量落盘并复跑校验。
  4. **独立建档/整理**：非测试执行场景下，优先在单次调用中通过内置提问工具为每个待澄清项各设 1 道独立选择题，确认冲突词、模糊概念与红线，定稿即写入 `domain/`。

### 5. UI 交互约束归属边界

| 作用域 | 归属位置 | 示例 |
|---|---|---|
| 仅对单页或单功能成立的确定性交互契约 | 对应 `pages/` 或 `features/` 的可选 **`## Interaction Constraints`** | 软键盘弹起遮挡底部按钮须先收起；横向工具栏左滑展开（`clipped=right`） |
| 持久化主框架导航的交互契约 | 对应 `route: layout` 页面（如 `pages/主页.md`）的 **`## Interaction Constraints`** | 底部 Tab 需点击外层容器并核对选中态 |
| 极少数全应用所有页面通用的纯 UI 技术契约 | `index.md` 可选 **`## Global Interaction Constraints`**（无则省略） | 全应用列表首屏异步占位 `0`，断言前需等主标题节点稳定 |
| 单次偶发异常、临时活动弹窗、临时工具绕行 | 仅留 **`runs/<run_id>/`** | 严禁写入 `projects/` 任何长期档案 |

## 后续测试发现变化时如何更新

后续执行任何测试或整理时，如果发现真实应用界面、布局、定位锚点、跳转关系、交互约束或领域语义已发生变化，按下面对应场景**同步更新档案（`pages/` 与 `features/` 刷新 YAML `updated_at` 与 `source_run`）**，最后运行自检确认 0 错误：

| 变化场景 | 标准更新步骤 | 是否用脚本辅助 |
|---|---|---|
| **1. 页面布局、文案或控件位置改版，或定位锚点失效** | 在对应 `pages/` 或 `features/` 文档中**就地修订 YAML 溯源（`updated_at`、`source_run`）、`## UI Layout` HTML、文字功能、实测定位锚点与可选 `## Interaction Constraints`**；若旧截图已严重失真，从 `runs/<run_id>/shots/` 复制新实拍图至 `screenshots/` 并删除不再被引用的旧截图。 | 修改后运行自检脚本 |
| **2. 原单页新增子路由，或页内某控件/面板变复杂** | - **拆出子路由**：直接在同级创建同名目录 `pages/<...>/<页名>/` 并在其中新建 `<子页>.md`（填写必填 `updated_at`/`source_run`，若子页声明 `route: branch` 同步为父页补充 `route: layout`），并在父页补全入口跳转；<br>- **拆出页面依附功能**：在 `features/<名称>.md` 新建功能文档（填写必填 `updated_at`/`source_run`，按需标注 `kind`/`trigger`/`dismiss` 及完整裸 HTML 线框），仅在宿主页 `## Capabilities` 单向链接 `[[features/<名称>]]`，禁止从 `features/` 反向链接 `pages/`。 | 无需迁移原父页 |
| **3. 页面、子树或功能改名 / 跨层级迁移** | **严禁只靠手工 `mv` 或裸改文件名**（极易造成全库断链）。统一调用 `--move`，脚本会原子搬移文件或连带同级 `<旧名称>/` 整棵子树一起迁移、跳过代码块与行内代码全库重写所有后代 `[[...]]` 链接（含 `#标题`、`|别名`），并在 `branch` 脱离 `layout` 或常规页移至顶层仍带 `back_action` 时给出非阻断提示；如有专属截图同步改名，需手动更新对应的 `![[screenshots/...]]`。 | 改名/迁移必须用 `--move` |
| **4. 点开了原 `unexplored` 入口，或页内跳转目标变化** | 建好目标页档案后，把已建档条目从来源页 YAML `unexplored` 中删去，刷新 `updated_at`/`source_run` 并在来源页 `## Navigation` 补入实测跳转行；若旧入口在新版本已移除或改走浮层，同步修订 `## UI Layout` 并删去失效跳转。 | 修改后运行自检 |
| **5. 某页面、子页或功能已从应用中下线** | 先全文检索查明所有引用位置，删清来源页 `## Navigation`、`index.md`、`features/` 与 `domain/` 中的链接后，再删除对应 `.md` 与仅该节点使用的孤立截图；若 `pages/<X>/` 下所有子页均已删除，清理空目录 `pages/<X>/` 即可（`pages/<X>.md` 自动保持为叶子页），或按需用 `--move` 迁走。 | 清理后运行自检确认无断链 |
| **6. 业务术语、规则或交互约束发生变化或失效** | 在 `domain/glossary.md`、`domain/rules.md`、对应页面/功能的 `## Interaction Constraints` 或 `index.md` 中**就地修订或直接删除过期条目**，不保留已失效历史描述。 | 修改后运行自检 |

## 初始化、维护与自检脚本命令速查

所有维护命令统一调用零依赖标准库脚本 [scripts/check_archive.py](../scripts/check_archive.py)（将 `<tea-archive_dir>` 替换为本 Skill 所在目录）：

- **初始化新项目**（目录名必须以 `-android` 或 `-ios` 结尾；创建 `pages/`、`features/`、`screenshots/`、`.obsidian/graph.json` 与 `index.md`，不预建空 `domain/`）：
  ```bash
  python3 <tea-archive_dir>/scripts/check_archive.py --init projects/<项目名>-<platform> --name "<应用名>" --app-id "<应用标识>"
  ```
- **重命名或跨层级迁移页面/子树/功能**（支持 `pages/旧页`、`pages/主页/旧子页`、`pages/主页`、`features/旧功能`；若存在同名子目录会连带整棵子树原子迁移并全库重写后代链接，禁止跨 `pages/` 与 `features/` 互迁或迁入自身子树）：
  ```bash
  python3 <tea-archive_dir>/scripts/check_archive.py --move <旧相对路径> <新相对路径> projects/<项目名>-<platform>
  ```
  示例：
  - 页面改名：`--move pages/搜索页 pages/全站搜索 projects/示例应用-android`
  - 单页迁入下级目录：`--move pages/编辑资料 pages/主页/我的/编辑资料 projects/示例应用-android`
  - 整棵容器子树改名：`--move pages/主页 pages/主框架 projects/示例应用-android`
  - 功能文档改名：`--move features/筛选面板 features/高级筛选 projects/示例应用-android`
- **文档格式校验**（独立脚本，校验项目目录 `-android`/`-ios` 后缀、目录/路由结构、`domain/` 纯净度（仅允许 `glossary.md` 与 `rules.md`，单层平铺，禁止已废弃的 `notes/` 目录）、YAML 约束、必填 `updated_at`/`source_run`、模板与裸 HTML 规范、Wikilink/锚点/截图完整性、可选 `--run` 下 `result.md`、明文凭据防线，以及项目目录 / `projects/` / `runs/<run_id>/` / 工作区根目录中疑似错放的意外文件或目录 Warning；自动探测工作区 `credentials.yaml` 或通过 `--credentials` 指定凭据文件，命中明文以警告返回 `Warning <file>:<line>: possible plaintext credential leak`；也可单独传 `--run runs/<run_id>` 仅校验 `result.md`）：
  ```bash
  python3 <tea-archive_dir>/scripts/check_archive.py projects/<项目名>-<platform> --run runs/<run_id>
  python3 <tea-archive_dir>/scripts/check_archive.py --run runs/<run_id>
  ```
