# 页面、功能与领域档案完整示例

本文件提供各类页面（`layout`、`branch`、`modal`、常规 `page`、`external`）、页面依附功能（`features/*.md`）与领域契约（`domain/glossary.md`、`domain/rules.md`）的完整写作与 HTML 线框示范；字段契约与校验规则见 [app-map.md](app-map.md)。以下应用、页面、术语与控件标识均为通用示例。

## 目录

1. [`pages/主页.md`（`route: layout`）](#1-pages主页mdroute-layout)
2. [`pages/主页/我的.md` 与 `pages/主页/我的/侧边菜单.md`](#2-pages主页我的md-与-pages主页我的侧边菜单md)
3. [`pages/编辑资料.md` 与 `pages/外部协议页.md`](#3-pages编辑资料md-与-pages外部协议页md)
4. [`features/筛选面板.md` 与 `features/快捷工具悬浮层.md`](#4-features筛选面板md-与-features快捷工具悬浮层md)
5. [`domain/glossary.md` 与 `domain/rules.md`](#5-domainglossarymd-与-domainrulesmd)

---

### 1. `pages/主页.md`（`route: layout`）

（注：「启动与登录 → 主页」属于前后流程跳转，写在 `pages/启动与登录.md` 的 `## Navigation` 中；`主页` 承载多个同级 `branch` 子路由，因此在 YAML 声明 `route: layout`。）

````markdown
---
route: layout
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 主页

登录后应用主框架，顶部展示全局搜索与状态入口，中部为可切换的内容承载区，底部固定主导航 Tab。

## Reference Screenshots

![[screenshots/主页-发现.jpg]]

仅供参考，展示主框架、顶部分栏与底部 Tab 外观（已登录态）。

## UI Layout

<div style="max-width:420px;padding:14px;border:1px solid #777;border-radius:12px;background:#fff;color:#222;font-size:13px;">
  <!-- 顶部全局栏 -->
  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;">
    <strong>发现</strong>
    <div style="flex:1;padding:5px 10px;border:1px solid #bbb;border-radius:16px;color:#666;">搜索内容或用户（id/btn_search）</div>
    <span style="padding:4px 8px;border:1px solid #bbb;border-radius:6px;">消息</span>
  </div>
  <!-- 横向二级分类栏 -->
  <div style="display:flex;gap:10px;padding:6px 0;margin-bottom:10px;border-bottom:1px solid #eee;color:#555;">
    <strong style="color:#222;border-bottom:2px solid #222;padding-bottom:2px;">推荐</strong>
    <span>关注</span>
    <span>热门</span>
    <span style="margin-left:auto;color:#888;">→ 横向可滑</span>
  </div>
  <!-- 主内容承载区（示例：卡片列表，随选中 Tab 切换） -->
  <div style="padding:10px;background:#f8f9fa;border:1px solid #e5e7eb;border-radius:8px;margin-bottom:8px;">
    <div style="display:flex;gap:10px;">
      <div style="width:88px;height:60px;background:#dee2e6;border-radius:6px;display:flex;align-items:center;justify-content:center;color:#555;">封面槽位</div>
      <div style="flex:1;">
        <div style="font-weight:bold;margin-bottom:4px;">内容标题（最多两行）</div>
        <div style="color:#666;font-size:12px;">作者昵称 · 互动计数槽位</div>
      </div>
    </div>
  </div>
  <div style="padding:8px;text-align:center;color:#888;border:1px dashed #ccc;border-radius:6px;margin-bottom:12px;">↓ 主列表向下滚动加载更多</div>
  <!-- 底部固定主导航 Tab -->
  <div style="display:flex;justify-content:space-around;padding-top:10px;border-top:1px solid #ccc;">
    <strong>发现（已选）</strong>
    <span>消息</span>
    <span>我的</span>
  </div>
</div>

## Capabilities

- **底部导航切换**：点击底部标签在对应 `branch` 子路由间原位切换（引擎会沿 `layout` 自动合成 `branch` 间 1 跳 `lateral` 横向切换边）。
- **顶部全局搜索入口**：搜索框位于主框架顶栏，点击后整屏跳转至顶层全局页 [[pages/搜索页]]。

## Navigation

- [[pages/主页/发现]]：点击底部导航「发现」（`matchText: "发现", matchMode: "exact"`）。
- [[pages/主页/我的]]：点击底部导航「我的」（`matchText: "我的", matchMode: "exact"`）。
- [[pages/搜索页]]：点击顶栏「搜索」入口（`matchId: "com.example.app:id/btn_search"`）。
- [[pages/全局弹窗]]：触发活动公告浮层。
````

---

### 2. `pages/主页/我的.md` 与 `pages/主页/我的/侧边菜单.md`

（`pages/主页/我的.md` 直接位于 `route: layout` 的 `pages/主页/` 目录下，可继续建 `pages/主页/我的/` 挂下钻页或局部模态；`侧边菜单.md` 声明 `route: modal` 与 `back_action`，自动生成 `侧边菜单 -> 我的` 的 `back` 返回边。）

````markdown
---
route: branch
aliases:
  - 个人中心
unexplored:
  - 扫一扫
  - 订单记录
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 我的

「主页」下的「我的」分支页，展示个人资料摘要、资产/互动计数、快捷工具行与设置入口。

## Reference Screenshots

![[screenshots/我的.jpg]]

仅供参考（已登录态）。

## UI Layout

<div style="max-width:420px;padding:14px;border:1px solid #777;border-radius:12px;background:#fff;color:#222;font-size:13px;">
  <!-- 顶部栏 -->
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
    <strong>我的</strong>
    <div style="display:flex;gap:8px;">
      <span style="padding:3px 8px;border:1px solid #bbb;border-radius:6px;">扫一扫</span>
      <span style="padding:3px 8px;border:1px solid #777;border-radius:6px;">菜单（id/btn_menu）</span>
    </div>
  </div>
  <!-- 个人摘要卡 -->
  <div style="padding:12px;background:#f8f9fa;border:1px solid #e5e7eb;border-radius:8px;margin-bottom:10px;">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;">
      <div style="width:44px;height:44px;border-radius:50%;background:#dee2e6;display:flex;align-items:center;justify-content:center;font-size:11px;">头像</div>
      <div style="flex:1;">
        <div style="font-weight:bold;">用户昵称（动态）</div>
        <div style="color:#666;font-size:12px;">个人签名槽位 / 未填显示引导文案</div>
      </div>
      <span style="padding:4px 8px;border:1px solid #777;border-radius:6px;">编辑资料</span>
    </div>
    <div style="display:flex;justify-content:space-around;padding-top:8px;border-top:1px solid #e5e7eb;text-align:center;">
      <div><strong>关注数</strong><div style="font-size:11px;color:#666;">关注</div></div>
      <div><strong>粉丝数</strong><div style="font-size:11px;color:#666;">粉丝</div></div>
      <div><strong>获赞数</strong><div style="font-size:11px;color:#666;">获赞</div></div>
    </div>
  </div>
  <!-- 快捷功能横条 -->
  <div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:10px;text-align:center;">
    <div style="flex:1;padding:8px 4px;border:1px solid #ddd;border-radius:6px;">收藏</div>
    <div style="flex:1;padding:8px 4px;border:1px solid #ddd;border-radius:6px;">历史</div>
    <div style="flex:1;padding:8px 4px;border:1px solid #ddd;border-radius:6px;">订单记录</div>
    <div style="flex:1;padding:8px 4px;border:1px solid #ddd;border-radius:6px;">更多</div>
  </div>
  <!-- 分组入口列表 -->
  <div style="border:1px solid #ddd;border-radius:8px;overflow:hidden;margin-bottom:10px;">
    <div style="display:flex;justify-content:space-between;padding:9px 12px;border-bottom:1px solid #eee;"><span>设置</span><span>&gt;</span></div>
    <div style="display:flex;justify-content:space-between;padding:9px 12px;"><span>账号与安全</span><span>&gt;</span></div>
  </div>
  <div style="display:flex;justify-content:space-around;padding-top:8px;border-top:1px solid #ccc;color:#666;">
    <span>发现</span><span>消息</span><strong style="color:#222;">我的（已选）</strong>
  </div>
</div>

## Capabilities

- **资料摘要与账号状态**：展示当前用户的资料概览及关注、粉丝、获赞等动态计数槽位（随账号变化，不固化具体数值）；未填写签名时显示引导文案。
- **业务入口分发**：顶栏右侧「菜单」唤出 [[pages/主页/我的/侧边菜单]]；点击「编辑资料」进入个人资料编辑页；分组列表进入下级设置与账户服务页。

## Navigation

- [[pages/主页/我的/侧边菜单]]：点击右上角「菜单」图标（`matchId: "com.example.app:id/btn_menu"`）。
- [[pages/编辑资料]]：点击资料卡右侧「编辑资料」（`matchText: "编辑资料", matchMode: "exact"`）。
- [[pages/主页/我的/设置]]：点击列表项「设置」（`matchText: "设置", matchMode: "exact"`）。
````

````markdown
---
route: modal
back_action: "点击左侧半透明遮罩或按系统返回键收起抽屉"
aliases:
  - 侧边栏
unexplored:
  - 帮助与反馈
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 侧边菜单

从「我的」右上角触发的右侧滑出抽屉（局部模态），聚合设置与快捷搜索入口。

## Reference Screenshots

![[screenshots/侧边菜单.jpg]]

仅供参考，用于快速了解抽屉覆盖范围与入口排布。

## UI Layout

<div style="max-width:420px;display:flex;border:1px solid #777;border-radius:12px;overflow:hidden;background:#fff;color:#222;font-size:13px;">
  <!-- 左侧半透明遮罩 -->
  <div style="width:96px;background:#e9ecef;color:#666;display:flex;align-items:center;justify-content:center;text-align:center;padding:8px;">点击遮罩关闭</div>
  <!-- 右侧滑出抽屉主体 -->
  <div style="flex:1;padding:14px;">
    <div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:10px;border-bottom:1px solid #eee;">
      <strong>账户与会员信息</strong>
      <span style="padding:3px 8px;border:1px solid #777;border-radius:6px;">搜索（label="搜索"）</span>
    </div>
    <div style="margin-top:10px;display:flex;justify-content:space-between;padding:9px 10px;background:#f8f9fa;border-radius:6px;"><span>设置</span><span>&gt;</span></div>
    <div style="margin-top:8px;display:flex;justify-content:space-between;padding:9px 10px;background:#f8f9fa;border-radius:6px;"><span>帮助与反馈</span><span>&gt;</span></div>
    <div style="margin-top:16px;padding-top:10px;border-top:1px solid #eee;color:#666;font-size:12px;">底部版本信息 / 切换账号入口</div>
  </div>
</div>

## Capabilities

- **抽屉生命周期**：覆盖在当前分支页之上展示当前账户摘要与快捷入口，关闭后原地恢复来源页状态。
- **未测入口**：「帮助与反馈」仅见入口但尚未展开交互，归入 `unexplored`。

## Navigation

- [[pages/主页/我的/设置]]：点击「设置」（`matchText: "设置", matchMode: "exact"`）。
- [[pages/搜索页]]：点击顶部全局搜索快捷按钮（`matchLabel: "搜索"`）。
````

---

### 3. `pages/编辑资料.md` 与 `pages/外部协议页.md`

````markdown
---
tags:
  - 账号设置
  - 写状态
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 编辑资料

用于修改用户头像、昵称与个人简介。

## Reference Screenshots

![[screenshots/编辑资料.jpg]]

仅供参考。

## UI Layout

<div style="max-width:420px;padding:14px;border:1px solid #777;border-radius:12px;background:#fff;color:#222;font-size:13px;">
  <!-- 顶部栏 -->
  <div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:10px;margin-bottom:12px;border-bottom:1px solid #eee;">
    <span style="padding:2px 6px;border:1px solid #ccc;border-radius:4px;">← 返回</span>
    <strong>编辑资料</strong>
    <strong style="padding:3px 10px;border:1px solid #777;border-radius:6px;">保存（id/btn_save）</strong>
  </div>
  <!-- 头像编辑行 -->
  <div style="display:flex;justify-content:space-between;align-items:center;padding:10px;background:#f8f9fa;border-radius:8px;margin-bottom:10px;">
    <span>头像</span>
    <div style="display:flex;align-items:center;gap:8px;"><span style="padding:6px 10px;background:#dee2e6;border-radius:50%;">图</span><span>更换 &gt;</span></div>
  </div>
  <!-- 表单输入区 -->
  <div style="padding:10px;border:1px solid #ccc;border-radius:8px;margin-bottom:10px;">
    <div style="display:flex;justify-content:space-between;font-size:12px;color:#666;margin-bottom:4px;"><span>昵称（id/et_nickname）</span><span>字数上限槽位</span></div>
    <div>单行可编辑输入框</div>
  </div>
  <div style="padding:10px;border:1px solid #ccc;border-radius:8px;margin-bottom:10px;">
    <div style="font-size:12px;color:#666;margin-bottom:4px;">个人简介（id/et_bio）</div>
    <div style="min-height:36px;">多行可编辑输入框</div>
  </div>
  <!-- 只读字段行 -->
  <div style="display:flex;justify-content:space-between;align-items:center;padding:10px;background:#f8f9fa;color:#666;border-radius:8px;">
    <span>用户 ID（只读，不可编辑）</span>
    <span style="padding:2px 8px;border:1px solid #ccc;border-radius:4px;">复制</span>
  </div>
</div>

## Capabilities

- **可编辑字段与只读字段**：支持更换头像（交互规则见 [[features/更换头像]]）、修改昵称与个人简介；用户 ID 为系统固定只读标识，不可编辑，仅支持复制。
- **保存与放弃规则**：修改字段后必须点击右上角「保存」才提交生效；未保存直接返回则保留原值。

## Interaction Constraints

- 软键盘弹起时可能遮挡页面底部行，输入完成后先收起键盘再点击右上角「保存」或核对底部字段。

## Navigation

- （暂无新增下级路由页面。）
````

````markdown
---
route: external
tags:
  - webview
back_action: "点击外链页左上角关闭或按系统返回键回到应用"
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 外部协议页

从设置或登录页跳出的第三方/外部服务协议页面（外部边界终点，免报死胡同，豁免四必含小节、裸 HTML 示意与必含截图）。
````

---

### 4. `features/筛选面板.md` 与 `features/快捷工具悬浮层.md`

功能文档专门记录依附在某宿主页上的复杂面板、固定功能分区或局部浮层（必须声明 `updated_at` 与 `source_run`；可按需声明 `kind`、`trigger`、`dismiss`，严禁声明 `route` / `back_action`，**严禁反写指向 `pages/**` 的非嵌入 `[[pages/...]]` 链接**；跨页跳转一律写在宿主页 `pages/*.md` 的 `## Navigation`）：

````markdown
---
kind: panel
trigger: 点击发现页顶部「筛选」按钮展开
dismiss: 点击确认筛选或点击空白遮罩收起
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 筛选面板

所属页面：发现（由宿主页「## Capabilities」单向挂载）。

## Reference Screenshots

![[screenshots/筛选面板.jpg]]

## UI Layout

<div style="max-width:420px;padding:14px;border:1px solid #777;border-radius:10px;background:#fff;color:#222;font-size:13px;">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
    <strong>筛选条件</strong>
    <span style="padding:2px 6px;border:1px solid #ccc;border-radius:4px;">× 关闭</span>
  </div>
  <div style="font-size:12px;color:#666;margin-bottom:6px;">时间范围（单选）</div>
  <div style="display:flex;gap:8px;margin-bottom:12px;">
    <strong style="padding:4px 10px;border:1px solid #222;border-radius:6px;">全部</strong>
    <span style="padding:4px 10px;background:#f1f3f5;border-radius:6px;">近 7 天</span>
    <span style="padding:4px 10px;background:#f1f3f5;border-radius:6px;">近 30 天</span>
  </div>
  <div style="font-size:12px;color:#666;margin-bottom:6px;">内容类型（多选）</div>
  <div style="display:flex;gap:8px;margin-bottom:14px;">
    <span style="padding:4px 10px;background:#f1f3f5;border-radius:6px;">图文</span>
    <span style="padding:4px 10px;background:#f1f3f5;border-radius:6px;">视频</span>
    <span style="padding:4px 10px;background:#f1f3f5;border-radius:6px;">音频</span>
  </div>
  <div style="display:flex;justify-content:flex-end;gap:10px;padding-top:10px;border-top:1px solid #eee;">
    <span style="padding:5px 14px;border:1px solid #bbb;border-radius:6px;">重置</span>
    <strong style="padding:5px 14px;border:1px solid #222;border-radius:6px;">确认筛选</strong>
  </div>
</div>

## Behavior

- **重置 vs 确认筛选**：多条件组合选择后必须点击「确认筛选」才会刷新列表；点击「重置」只清空草稿条件，不立即关闭面板。
````

````markdown
---
kind: overlay
trigger: 点击视频播放页底栏「更多」或长按工具入口触发
dismiss: 点击右上角关闭或按系统返回收起
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
---

# 快捷工具悬浮层

所属页面：视频播放页（底部图标栏可横向滑动，左滑容器可展开右侧隐藏按钮，留意 `clipped=right` / `... off-screen right` 注解）。

## UI Layout

<div style="max-width:420px;padding:12px;border:1px solid #777;border-radius:10px;background:#fff;color:#222;font-size:13px;">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
    <strong>快捷工具</strong>
    <span>×</span>
  </div>
  <div style="display:flex;gap:8px;align-items:center;">
    <div style="padding:8px 10px;background:#f1f3f5;border-radius:6px;">静音</div>
    <div style="padding:8px 10px;background:#f1f3f5;border-radius:6px;">分享</div>
    <div style="padding:8px 10px;background:#f1f3f5;border-radius:6px;">清屏</div>
    <div style="padding:8px 10px;border:1px dashed #999;border-radius:6px;color:#666;">→ 左滑展开更多（clipped=right）</div>
  </div>
</div>

## Behavior

- **横向工具栏滚动**：工具按钮超过首屏宽度时，底部容器可横向左滑展开隐藏项；部分功能点击后直接切换本页状态，不触发跨页跳转。
````

---

### 5. `domain/glossary.md` 与 `domain/rules.md`

领域文档按需懒创建（首条专有术语或跨页业务规则定稿时再落盘），无需 `updated_at` / `source_run` YAML 头部，禁止声明 `route` / `back_action` / `kind` / `trigger` / `dismiss`，不混入 UI 控件细节或日期日记体：

````markdown
# 示例应用

电商交易与履约核心业务术语。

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
````

````markdown
# 领域规则与红线

仅记录跨页面、长期成立的声明式业务契约与安全边界；规则变化就地修订，失效即删。

## Invariants

- **订单取消边界**：仅未进入履约阶段的 **Order** 允许用户直接取消；已出库后只能走售后退单流程。
- **账单生成时机**：仅在 **Order** 完成签收后生成对应 **Invoice**，取消订单不产生账单。

## Roles & Guardrails

- **账号角色边界**：普通会员（`credentials.yaml#/example_qa/accounts/member`）仅可管理本人 **Order**；管理员账号（`credentials.yaml#/example_qa/accounts/admin`）才具备退款审批权限。
- **不可逆操作禁区**：未经用户当轮明确放行，严禁触发真实扣款、永久删除业务数据或注销账号。
````
