import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter } from "../src/map/frontmatter.js";
import { parseMarkdownDoc } from "../src/map/parser.js";
import {
  ProjectGraph,
  isValidProjectDirName,
  projectDirNameError,
} from "../src/map/graph.js";
import {
  MapCache,
  decodeFileUri,
  resolveWorkspaceRoot,
  scanProjectTree,
} from "../src/map/cache.js";
import {
  handleMapInspect,
  handleMapOverview,
  handleMapRoute,
} from "../src/map/index.js";

const PROV = "updated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd";

function sampleDocs() {
  const files: Array<[string, string]> = [
    [
      "index.md",
      "---\nname: 示例应用\napp_id: com.example.app\n---\n# 示例应用\n- [[pages/主页]]\n",
    ],
    [
      "pages/主页.md",
      `---\nroute: layout\n${PROV}\n---\n# 主页\n主容器。\n## Reference Screenshots\n![[screenshots/main.png]]\n## UI Layout\n<div>main</div>\n## Capabilities\n- 切换 Tab\n## Navigation\n- [[pages/主页/发现]]：点击底栏「发现」。\n- [[pages/主页/我的]]：点击底栏「我的」。\n- [[pages/主页/搜索弹窗]]：点击顶栏搜索。\n`,
    ],
    [
      "pages/主页/发现.md",
      `---\nroute: layout\ntags: [feed]\n${PROV}\n---\n# 发现\n发现子容器。\n## Reference Screenshots\n![[screenshots/discover.png]]\n## UI Layout\n<div>discover</div>\n## Capabilities\n- 顶部频道切换；复杂筛选见 [[features/筛选面板]]。\n## Navigation\n- [[pages/主页/发现/推荐]]：点击「推荐」Tab。\n- [[pages/主页/发现/关注]]：点击「关注」Tab。\n`,
    ],
    [
      "pages/主页/发现/推荐.md",
      `---\nroute: branch\n${PROV}\n---\n# 推荐\n推荐信息流。\n## Reference Screenshots\n![[screenshots/rec.png]]\n## UI Layout\n<div>rec</div>\n## Capabilities\n- 刷推荐流\n## Navigation\n- [[pages/全局弹窗]]：点击活动浮窗。\n`,
    ],
    [
      "pages/主页/发现/关注.md",
      `---\nroute: branch\n${PROV}\n---\n# 关注\n关注动态。\n## Reference Screenshots\n![[screenshots/follow.png]]\n## UI Layout\n<div>follow</div>\n## Capabilities\n- 看关注\n## Navigation\n- [[pages/外链页]]：点击外链卡片。\n`,
    ],
    [
      "pages/主页/我的.md",
      `---\nroute: branch\naliases: [个人中心]\n${PROV}\n---\n# 我的\n个人资料。\n## Reference Screenshots\n![[screenshots/me.png]]\n## UI Layout\n<div>me</div>\n## Capabilities\n- 看资料；换头像见 [[features/换头像]]。\n## Navigation\n- [[pages/主页/我的/设置]]：点击「设置」。\n`,
    ],
    [
      "pages/主页/我的/设置.md",
      `---\nback_action: 点击返回箭头\nunexplored: [账号注销]\n${PROV}\n---\n# 设置\n应用设置。\n## Reference Screenshots\n![[screenshots/settings.png]]\n## UI Layout\n<div>settings</div>\n## Capabilities\n- 清缓存\n## Navigation\n- [[pages/外链页]]：点击隐私政策。\n`,
    ],
    [
      "pages/主页/搜索弹窗.md",
      `---\nroute: modal\nback_action: 点击取消\ntags: [search]\n${PROV}\n---\n# 搜索弹窗\n页内搜索浮层。\n## Reference Screenshots\n![[screenshots/search.png]]\n## UI Layout\n<div>search</div>\n## Capabilities\n- 搜内容\n## Navigation\n- 无\n`,
    ],
    [
      "pages/全局弹窗.md",
      `---\nroute: modal\nback_action: 点击关闭按钮\n${PROV}\n---\n# 全局弹窗\n全局活动弹窗。\n## Reference Screenshots\n![[screenshots/global_modal.png]]\n## UI Layout\n<div>modal</div>\n## Capabilities\n- 活动提醒\n## Navigation\n- 无\n`,
    ],
    [
      "pages/外链页.md",
      `---\nroute: external\nback_action: 点击浏览器返回\n${PROV}\n---\n# 外链页\n跳转至外部站点。\n`,
    ],
    [
      "features/筛选面板.md",
      `---\nkind: panel\ntrigger: 点击发现页筛选按钮\ndismiss: 点击遮罩关闭\ntags: [panel]\n${PROV}\n---\n# 筛选面板\n在发现页中展开的高级筛选面板。\n## UI Layout\n<div>filter panel</div>\n`,
    ],
    [
      "features/换头像.md",
      `---\nkind: section\n${PROV}\n---\n# 换头像\n从我的页面点击头像触发换头像流程。\n`,
    ],
    [
      "domain/glossary.md",
      "# 示例应用\n\n## Language\n\n**Order**:\nA confirmed purchase request placed by a **Customer**.\n_UI_: Order, My Orders\n_Avoid_: Purchase, Transaction\n",
    ],
    [
      "domain/rules.md",
      "# 领域规则与红线\n\n## Invariants\n\n- 未履约前允许用户取消 **Order**。\n",
    ],
  ];

  const docs = files.map(([p, c]) => parseMarkdownDoc(p, c));
  const fsCtx = {
    structureErrors: [],
    structureWarnings: [],
    existingImages: new Set([
      "screenshots/main.png",
      "screenshots/discover.png",
      "screenshots/rec.png",
      "screenshots/follow.png",
      "screenshots/me.png",
      "screenshots/settings.png",
      "screenshots/search.png",
      "screenshots/global_modal.png",
    ]),
  };
  return { docs, fsCtx };
}

describe("App Map YAML frontmatter, markdown parser, cache, and graph engine", () => {
  it("parses frontmatter routes, back_action, provenance fields, normalized tags, and syntax errors", () => {
    const content = `---
route: branch # 页内分支
back_action: '点击空白遮罩返回'
status: stub
updated_at: 2026-11-30
source_run: runs/2026-11-30-a3f27c91bd
aliases: [侧边栏, "菜单抽屉"]
tags:
  - "Drawer"
  - WebView
  - webview
unexplored:
  - 主题切换
---
# 设置`;
    const { frontmatter: fm, bodyStart } = parseFrontmatter(
      content.split("\n"),
      "pages/主页/设置.md",
    );
    expect(fm.errors).toEqual([]);
    expect(bodyStart).toBe(14);
    expect(fm.route).toEqual({ kind: "kind", route: "branch" });
    expect(fm.backAction.value).toBe("点击空白遮罩返回");
    expect(fm.status.value).toBe("stub");
    expect(fm.updatedAt.value).toBe("2026-11-30");
    expect(fm.sourceRun.value).toBe("runs/2026-11-30-a3f27c91bd");
    expect(fm.aliases).toEqual(["侧边栏", "菜单抽屉"]);
    expect(fm.tags).toEqual(["drawer", "webview"]);
    expect(fm.unexplored).toEqual(["主题切换"]);

    const { frontmatter: tabErr } = parseFrontmatter(["---", "\tstatus: stub", "---"], "b.md");
    expect(tabErr.errors[0]).toContain(":2 ");
    expect(tabErr.errors[0]).toContain("Tab");
  });

  it("extracts bare div diagnostics, jump triggers, and ignores fenced code", () => {
    const src = `---
route: modal
${PROV}
---

# 编辑资料

修改用户个人资料与头像。

## Reference Screenshots

![[screenshots/编辑资料.png]]

## UI Layout

<div style="padding:8px;">
  <span>保存</span>
</div>

## Capabilities

- 修改昵称：\`[[inline/code/ignored]]\`

## Navigation

- [[pages/主页/我的/选择头像]]：点击头像入口（\`match_id="iv_avatar"\`）。`;
    const doc = parseMarkdownDoc("pages/主页/我的/编辑资料.md", src);
    expect(doc.id).toBe("pages/主页/我的/编辑资料");
    expect(doc.frontmatter.route).toEqual({ kind: "kind", route: "modal" });
    expect(doc.uiHasBareDiv).toBe(true);
    expect(doc.imageEmbedCount).toBe(1);
    expect(doc.links).toHaveLength(2);
    expect(doc.links[1]!.inJumpsSection).toBe(true);
    expect(doc.links[1]!.triggerText).toBe('点击头像入口（`match_id="iv_avatar"`）。');
  });

  it("renders overview, lateral edges across contiguous layouts, routing, provenance, and inspect", () => {
    const { docs, fsCtx } = sampleDocs();
    const graph = ProjectGraph.build("示例应用-android", docs, fsCtx);
    const text = graph.renderOverview(null, 5, true);

    expect(text).toContain(
      "stats: 9 pages (page: 1, layout: 2, branch: 3, modal: 2, external: 1; 0 stub), 2 features, 2 domain, 9 nav_edges, 6 lateral_edges",
    );
    expect(text).toContain("domain:\n- domain/glossary — 示例应用\n- domain/rules — 领域规则与红线");
    expect(text.indexOf("domain:")).toBeLessThan(text.indexOf("tree:"));
    expect(text).toContain("- pages/外链页 (external) (multi_entry: 2) [2026-11-30]");
    expect(text).toContain("- pages/主页/我的/设置: [账号注销]");
    expect(text).toContain("summary: 0 errors, 0 warnings");

    const lat = graph.routeResult("pages/主页/发现/推荐", "pages/主页/我的", 6, 1, []).report;
    expect(lat).toContain("route 1 (1 hops): pages/主页/发现/推荐 -> pages/主页/我的");
    expect(lat).toContain("[lateral]");

    // Prefix-optional & relative subpath node resolution in route / inspect / overview
    const latNoPrefix = graph.routeResult("主页/发现/推荐", "主页/我的", 6, 1, []).report;
    expect(latNoPrefix).toContain("route 1 (1 hops): pages/主页/发现/推荐 -> pages/主页/我的");
    const latRelative = graph.routeResult("发现/推荐.md", "我的/设置", 6, 1, []).report;
    expect(latRelative).toContain("pages/主页/发现/推荐 -> pages/主页/我的 -> pages/主页/我的/设置");
    expect(graph.renderInspect("主页/我的/设置", null, null, 0)).toContain("node: pages/主页/我的/设置");
    expect(graph.renderInspect("glossary", null, null, 0)).toContain("node: domain/glossary");
    expect(graph.renderInspect("rules", null, null, 0)).toContain("node: domain/rules");
    expect(graph.renderOverview("主页/发现", 2, false)).toContain("- pages/主页/发现");

    const combo = graph.routeResult("设置", "全局弹窗", 6, 1, []).report;
    expect(combo).toContain(
      "route 1 (4 hops): pages/主页/我的/设置 -> pages/主页/我的 -> pages/主页/发现 -> pages/主页/发现/推荐 -> pages/全局弹窗",
    );
    expect(combo).toContain("[back]");

    expect(() => graph.routeResult("features/筛选面板", "pages/主页", 6, 1, [])).toThrow(
      /is not a page/,
    );

    const extList = graph.renderInspect(null, null, "external", 2, "both", null, 10);
    expect(extList).toContain("route: external\ncandidates (1):\n1. pages/外链页 (external)");

    const combinedOne = graph.renderInspect(null, "搜索", "modal", 1, "both", null, 10);
    expect(combinedOne).toContain("matched_by: query (搜索)");
    expect(combinedOne).toContain("node: pages/主页/搜索弹窗 [search]");
    expect(combinedOne).toContain("updated_at: 2026-11-30");
    expect(combinedOne).toContain("source_run: runs/2026-11-30-a3f27c91bd");

    expect(text).toContain("- features/筛选面板 [panel] [2026-11-30] —");
    const panelList = graph.renderInspect(null, null, null, 1, "both", null, 10, "panel");
    expect(panelList).toContain("kind: panel\ncandidates (1):\n1. features/筛选面板 (panel) [panel]");
    const featDetail = graph.renderInspect("features/筛选面板", null, null, 1, "both", null, 10);
    expect(featDetail).toContain("kind: panel");
    expect(featDetail).toContain("trigger: 点击发现页筛选按钮");
    expect(featDetail).toContain("dismiss: 点击遮罩关闭");
    expect(featDetail).toContain("updated_at: 2026-11-30");
    expect(featDetail).toContain("source_run: runs/2026-11-30-a3f27c91bd");

    const badFeatureDocs = [
      ...docs.filter((d) => d.id !== "features/筛选面板" && d.id !== "features/换头像"),
      parseMarkdownDoc(
        "features/跨页流.md",
        `---\nkind: panel\ntrigger: 点击\n${PROV}\n---\n# 跨页流\n跳去 [[pages/主页]]。\n`,
      ),
      parseMarkdownDoc(
        "features/孤儿功能.md",
        `---\nkind: overlay\n${PROV}\n---\n# 孤儿功能\n未挂载。\n`,
      ),
    ];
    const badGraph = ProjectGraph.build("示例应用-android", badFeatureDocs, fsCtx);
    expect(badGraph.audit.errors.some((e) => e.includes("features/ cannot link back to pages/"))).toBe(true);
    expect(badGraph.audit.orphanFeatures).toContain("features/孤儿功能");
    expect(badGraph.auditCounts().warnings).toBeGreaterThanOrEqual(1);
    const badOv = badGraph.renderOverview(null, 5, true);
    expect(badOv).toContain("orphan_features (2):");
    expect(badOv).toContain("features/孤儿功能");
    expect(badOv).toContain("features/跨页流");

    const badMetaDocs = [
      ...docs,
      parseMarkdownDoc(
        "pages/违规页.md",
        `---\nkind: panel\ntrigger: [x]\ndismiss: x\n${PROV}\n---\n# 违规页\n## Reference Screenshots\n![[screenshots/main.png]]\n## UI Layout\n<div>v</div>\n## Capabilities\n- v\n## Navigation\n- 无\n`,
      ),
      parseMarkdownDoc(
        "features/坏字段.md",
        `---\nkind: flow\ntrigger: ""\ndismiss: [a]\n${PROV}\n---\n# 坏字段\n坏字段。\n`,
      ),
      parseMarkdownDoc(
        "pages/缺溯源页.md",
        "# 缺溯源页\n## Reference Screenshots\n![[screenshots/main.png]]\n## UI Layout\n<div>m</div>\n## Capabilities\n- v\n## Navigation\n- 无\n",
      ),
      parseMarkdownDoc(
        "pages/坏日期页.md",
        "---\nupdated_at: 2026-02-30\nsource_run: runs/bad\n---\n# 坏日期页\n## Reference Screenshots\n![[screenshots/main.png]]\n## UI Layout\n<div>b</div>\n## Capabilities\n- v\n## Navigation\n- 无\n",
      ),
    ];
    const badMetaGraph = ProjectGraph.build("示例应用-android", badMetaDocs, fsCtx);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("kind field is only allowed in features/"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("trigger field is only allowed in features/"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("dismiss field is only allowed in features/"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("unsupported feature kind"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("trigger cannot be an empty string"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("dismiss must be a scalar string"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("missing required field updated_at"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("missing required field source_run"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("is not a valid calendar date"))).toBe(true);
    expect(badMetaGraph.audit.errors.some((e) => e.includes("invalid source_run `runs/bad`"))).toBe(true);
  });

  it("audits workspace projects, enforces Model 2 tree invariants, and decodes file URIs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-map-test-"));
    try {
      const proj = path.join(tmp, "projects/demo-android");
      fs.mkdirSync(path.join(proj, "pages/主页/subPages"), { recursive: true });
      fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
      fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
      fs.writeFileSync(
        path.join(proj, "index.md"),
        "---\nname: Demo\napp_id: com.demo\n---\n# Demo\n- [[pages/主页]]\n",
      );
      fs.writeFileSync(
        path.join(proj, "pages/主页.md"),
        `---\n${PROV}\n---\n# 主页\n## Reference Screenshots\n![[screenshots/home.png]]\n## UI Layout\n<div>h</div>\n## Capabilities\n- f\n## Navigation\n- 无\n`,
      );
      fs.writeFileSync(path.join(proj, "pages/主页/subPages/Tab.md"), "# Tab\n");

      const scan = scanProjectTree(proj);
      expect(scan.fsCtx.structureErrors.some((e) => e.includes("subPages"))).toBe(true);

      const cache = new MapCache();
      const badOv = handleMapOverview(cache, { workspaceRoot: tmp, includeAudit: true }, {});
      expect(Number(badOv.audit_errors)).toBeGreaterThan(0);
      expect(String(badOv.report)).toContain("subPages");

      // Remove invalid subPages/ and verify clean audit
      fs.rmSync(path.join(proj, "pages/主页/subPages"), { recursive: true, force: true });
      const cleanOv = handleMapOverview(cache, { workspaceRoot: tmp, includeAudit: true }, {});
      expect(cleanOv.audit_errors).toBe(0);

      // Verify handler data for tea.map.overview, tea.map.inspect, and tea.map.route
      const emptyDir = path.join(tmp, "empty-ws");
      fs.mkdirSync(emptyDir, { recursive: true });
      const uninitOv = handleMapOverview(cache, { workspaceRoot: emptyDir }, {});
      expect(uninitOv).toMatchObject({ initialized: false });

      const initOv = handleMapOverview(cache, { workspaceRoot: tmp, includeAudit: true }, {});
      expect(initOv).toMatchObject({
        initialized: true,
        project: "Demo",
        project_dir: "projects/demo-android",
        app_id: "com.demo",
        page_count: 1,
        audit_errors: 0,
        audit_warnings: 2,
      });
      expect(String(initOv.report)).toContain("project: Demo (com.demo) [projects/demo-android]");
      expect(String(initOv.report)).toContain("- dead_end_pages (1):\n  * pages/主页");

      const inspected = handleMapInspect(cache, { workspaceRoot: tmp, node: "pages/主页" }, {});
      expect(inspected).toMatchObject({
        project: "Demo",
        app_id: "com.demo",
      });

      const routed = handleMapRoute(
        cache,
        { workspaceRoot: tmp, from: "pages/主页", to: "pages/主页" },
        {},
      );
      expect(routed).toMatchObject({
        project: "Demo",
        from: "pages/主页",
        to: "pages/主页",
        found: true,
        already_at: true,
        routes: [],
      });

      // Test decodeFileUri and workspace priority
      const spaceDir = path.join(tmp, "dir 一切");
      fs.mkdirSync(spaceDir, { recursive: true });
      const encoded = `file://${encodeURI(spaceDir)}`;
      expect(decodeFileUri(encoded)).toBe(spaceDir);
      expect(resolveWorkspaceRoot(null, spaceDir, tmp)).toBe(fs.realpathSync(spaceDir));

      // Error and report messages must use camelCase option names (never snake_case leaks)
      expect(() => resolveWorkspaceRoot(null, null, null)).toThrow(/workspaceRoot/);
      expect(() => resolveWorkspaceRoot(null, null, null)).not.toThrow(/workspace_root/);
      expect(() => resolveWorkspaceRoot(path.join(tmp, "nonexistent-dir"), null, null)).toThrow(/workspaceRoot/);
      expect(() => resolveWorkspaceRoot(path.join(tmp, "nonexistent-dir"), null, null)).not.toThrow(/workspace_root/);

      const { docs, fsCtx } = sampleDocs();
      const filteredDocs = [...docs];
      filteredDocs.push(
        parseMarkdownDoc("notes/general.md", "# 旧笔记\n旧内容\n"),
        parseMarkdownDoc("domain/extra.md", "# 非法额外领域文件\n"),
        parseMarkdownDoc("domain/glossary.md", "---\nback_action: 返回\n---\n# 示例应用\n"),
      );
      // Replace original domain/glossary.md to test back_action error without duplicate id
      const dedupDocs = filteredDocs.filter(
        (d, idx) =>
          !(d.relPath === "domain/glossary.md" && idx < filteredDocs.length - 1),
      );
      fsCtx.existingImages.add("screenshots/orphan.jpg");
      const auditGraph = ProjectGraph.build("示例应用-android", dedupDocs, fsCtx);
      const ovText = auditGraph.renderOverview(null, 3, true);
      expect(ovText).toContain("deprecated notes/ directory");
      expect(ovText).toContain("domain/ only allows glossary.md and rules.md");
      expect(ovText).toContain("back_action field is forbidden in domain/ documents");
      expect(ovText).toContain("runs/<run_id>/shots/");

      const noRoute = auditGraph.routeResult("pages/外链页", "pages/主页/发现/推荐", 2, 1, []);
      expect(noRoute.found).toBe(false);
      expect(noRoute.report).toContain("maxHops=2");
      expect(noRoute.report).not.toContain("max_hops");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces parity for feature links in jumps, inline/fenced code, YAML edge cases, self-links, and query '#'", () => {
    // 1. D9c & D5: aliases scalar+list error, unquoted apostrophes, and '' escapes
    const scalarList = parseFrontmatter(
      ["---", "aliases: scalar", "  - item", "---", "# Bad"],
      "pages/bad.md",
    );
    expect(scalarList.frontmatter.errors.some((e) => e.includes("has both a scalar value and list items"))).toBe(true);

    const nullThenList = parseFrontmatter(
      ["---", "aliases: null", "  - item", "---", "# BadNull"],
      "pages/bad_null.md",
    );
    expect(nullThenList.frontmatter.errors.length).toBeGreaterThan(0);

    const apostropheFm = parseFrontmatter(
      [
        "---",
        "aliases: [What's New, User's Profile, 'it''s, ok', \"a, \\\"b\\\"\"] # comment",
        "back_action: Tap What's New # trailing",
        "status: 'verified' # it's fine",
        "---",
        "# Page",
      ],
      "pages/apo.md",
    );
    expect(apostropheFm.frontmatter.errors).toEqual([]);
    expect(apostropheFm.frontmatter.aliases).toEqual([
      "What's New",
      "User's Profile",
      "it's, ok",
      'a, "b"',
    ]);
    expect(apostropheFm.frontmatter.backAction.value).toBe("Tap What's New");
    expect(apostropheFm.frontmatter.status.value).toBe("verified");

    // 2. D2: line-start inline triple backticks, exact backtick matching, and empty ```html
    const trickyDoc = parseMarkdownDoc(
      "pages/解析.md",
      `---\n${PROV}\n---\n# 解析\n` +
        "## Reference Screenshots\n![[screenshots/main.png]]\n" +
        "## UI Layout\n<div>ok</div>\n" +
        "```html\n```\n" +
        "## Capabilities\n" +
        "```[[pages/不存在1]]``` 行首三反引号不应吞掉下文\n" +
        "- `foo `` bar` 与 ``unclosed `[[pages/不存在2]]`\n" +
        "- 真实特征：[[features/筛选面板]]\n" +
        "## Navigation\n" +
        "- [[pages/主页]]：真实跳转。\n",
    );
    expect(trickyDoc.fencedHtmlLines).toEqual([10]);
    const linkedTargets = trickyDoc.links.map((l) => l.rawTarget);
    expect(linkedTargets).toContain("features/筛选面板");
    expect(linkedTargets).toContain("pages/主页");
    expect(linkedTargets).not.toContain("pages/不存在1");
    expect(linkedTargets).not.toContain("pages/不存在2");

    // 3. D1, D3, D8: feature link in ## Navigation, self-link orphan/dead-end, [[index]] in jumps, query '#'
    const { docs, fsCtx } = sampleDocs();
    const extraDocs = [
      ...docs.filter((d) => d.id !== "pages/主页/发现"),
      parseMarkdownDoc(
        "pages/主页/发现.md",
        `---\nroute: layout\ntags: [feed]\n${PROV}\n---\n# 发现\n## Reference Screenshots\n![[screenshots/discover.png]]\n## UI Layout\n<div>discover</div>\n## Capabilities\n- 无功能挂载\n## Navigation\n- [[pages/主页/发现/推荐]]：切推荐。\n- [[pages/主页/发现/关注]]：切关注。\n- [[features/筛选面板]]：错误放进页面跳转。\n`,
      ),
      parseMarkdownDoc(
        "pages/自环页.md",
        `---\n${PROV}\n---\n# 自环页\n## Reference Screenshots\n![[screenshots/main.png]]\n## UI Layout\n<div>self</div>\n## Capabilities\n- 自刷新\n## Navigation\n- [[pages/自环页]]：刷新本页。\n- [[index]]：返回入口说明。\n`,
      ),
      parseMarkdownDoc(
        "pages/单入口含自环.md",
        `---\n${PROV}\n---\n# 单入口含自环\n## Reference Screenshots\n![[screenshots/main.png]]\n## UI Layout\n<div>single</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/单入口含自环]]：自环。\n- [[pages/主页]]：去主页。\n`,
      ),
    ];
    // Add one real incoming nav edge to pages/单入口含自环 from pages/主页/我的
    const patchedDocs = extraDocs.map((d) =>
      d.id === "pages/主页/我的"
        ? parseMarkdownDoc(
            "pages/主页/我的.md",
            `---\nroute: branch\naliases: [个人中心]\n${PROV}\n---\n# 我的\n## Reference Screenshots\n![[screenshots/me.png]]\n## UI Layout\n<div>me</div>\n## Capabilities\n- 换头像见 [[features/换头像]]。\n## Navigation\n- [[pages/主页/我的/设置]]：点击设置。\n- [[pages/单入口含自环]]：进入单入口。\n`,
          )
        : d,
    );
    const parityGraph = ProjectGraph.build("示例应用-android", patchedDocs, fsCtx);

    // D1: error reported, feature edge still emitted so features/筛选面板 is NOT an orphan
    expect(
      parityGraph.audit.errors.some((e) =>
        e.includes("`## Navigation` is strictly for Page -> Page transitions; do not link feature doc"),
      ),
    ).toBe(true);
    expect(parityGraph.audit.orphanFeatures).not.toContain("features/筛选面板");

    // D3: self-link + [[index]] does not clear orphan/dead-end, nor create nav edge to index, nor count in multi_entry
    expect(parityGraph.audit.orphanPages).toContain("pages/自环页");
    expect(parityGraph.audit.deadEndPages).toContain("pages/自环页");
    const indexIdx = parityGraph.byId.get("index");
    expect(
      parityGraph.edges.some((e) => e.kind === "nav" && e.to === indexIdx),
    ).toBe(false);
    const ov = parityGraph.renderOverview(null, 5, false);
    expect(ov).toContain("- pages/单入口含自环 [2026-11-30]");
    expect(ov).not.toContain("pages/单入口含自环 (multi_entry");

    // D8: query '#' / '###  ' returns 0 matches instead of matching everything; '# feed' still works
    expect(parityGraph.renderInspect(null, "#", null, 1)).toBe("query: #\nmatches: 0");
    expect(parityGraph.renderInspect(null, "###  ", null, 1)).toBe("query: ###\nmatches: 0");
    expect(parityGraph.renderInspect(null, "# feed", null, 1)).toContain("pages/主页/发现");
  });

  it("handles 10-branch layout clique routing and multi-alternative routes sharing intermediate nodes", () => {
    const cliqueFiles: Array<[string, string]> = [
      ["index.md", "---\nname: Clique\napp_id: com.clique\n---\n# Clique\n- [[pages/root]]\n"],
      [
        "pages/root.md",
        `---\nroute: layout\n${PROV}\n---\n# Root\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>r</div>\n## Capabilities\n- tabs\n## Navigation\n` +
          Array.from({ length: 10 }, (_, i) => `- [[pages/root/b${i}]]：切 Tab ${i}。`).join("\n") +
          "\n",
      ],
    ];
    for (let i = 0; i < 10; i += 1) {
      const jump = i === 9 ? "- [[pages/tail1]]：去 tail1。" : "- 无";
      cliqueFiles.push([
        `pages/root/b${i}.md`,
        `---\nroute: branch\n${PROV}\n---\n# B${i}\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>b${i}</div>\n## Capabilities\n- tab\n## Navigation\n${jump}\n`,
      ]);
    }
    cliqueFiles.push(
      [
        "pages/tail1.md",
        `---\n${PROV}\n---\n# Tail1\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>t1</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/tail2]]：t2\n`,
      ],
      [
        "pages/tail2.md",
        `---\n${PROV}\n---\n# Tail2\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>t2</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/tail3]]：t3\n`,
      ],
      [
        "pages/tail3.md",
        `---\n${PROV}\n---\n# Tail3\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>t3</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/root/b0]]：回 b0\n`,
      ],
    );
    const cliqueGraph = ProjectGraph.build(
      "Clique-android",
      cliqueFiles.map(([p, c]) => parseMarkdownDoc(p, c)),
      { structureErrors: [], structureWarnings: [], existingImages: new Set(["screenshots/s.png"]) },
    );
    const cliqueRoute = cliqueGraph.routeResult("pages/root/b0", "pages/tail3", 6, 1, []);
    expect(cliqueRoute.found).toBe(true);
    expect(cliqueRoute.routes).toHaveLength(1);
    expect(cliqueRoute.routes[0]!.nodes).toEqual([
      "pages/root/b0",
      "pages/root/b9",
      "pages/tail1",
      "pages/tail2",
      "pages/tail3",
    ]);

    // Shared intermediate node X across 3 distinct routes + duplicate edge A -> X
    const altFiles: Array<[string, string]> = [
      ["index.md", "---\nname: Alt\napp_id: com.alt\n---\n# Alt\n- [[pages/A]]\n"],
      [
        "pages/A.md",
        `---\n${PROV}\n---\n# A\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>a</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/X]]：直达 X1\n- [[pages/X]]：重复边 X2\n- [[pages/B]]：经 B\n- [[pages/C]]：经 C\n`,
      ],
      [
        "pages/B.md",
        `---\n${PROV}\n---\n# B\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>b</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/X]]：到 X\n`,
      ],
      [
        "pages/C.md",
        `---\n${PROV}\n---\n# C\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>c</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/X]]：到 X\n`,
      ],
      [
        "pages/X.md",
        `---\n${PROV}\n---\n# X\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>x</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/Z]]：到 Z\n`,
      ],
      [
        "pages/Z.md",
        `---\n${PROV}\n---\n# Z\n## Reference Screenshots\n![[screenshots/s.png]]\n## UI Layout\n<div>z</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/A]]：回 A\n`,
      ],
    ];
    const altGraph = ProjectGraph.build(
      "Alt-android",
      altFiles.map(([p, c]) => parseMarkdownDoc(p, c)),
      { structureErrors: [], structureWarnings: [], existingImages: new Set(["screenshots/s.png"]) },
    );
    const two = altGraph.routeResult("pages/A", "pages/Z", 6, 2, []);
    expect(two.found).toBe(true);
    expect(two.routes).toHaveLength(2);
    expect(two.routes.map((r) => r.nodes)).toEqual([
      ["pages/A", "pages/X", "pages/Z"],
      ["pages/A", "pages/B", "pages/X", "pages/Z"],
    ]);

    const three = altGraph.routeResult("pages/A", "pages/Z", 6, 3, []);
    expect(three.found).toBe(true);
    expect(three.routes).toHaveLength(3);
    expect(three.routes.map((r) => r.nodes)).toEqual([
      ["pages/A", "pages/X", "pages/Z"],
      ["pages/A", "pages/B", "pages/X", "pages/Z"],
      ["pages/A", "pages/C", "pages/X", "pages/Z"],
    ]);
  });

  it("invalidates MapCache on rapid equal-length edits and normalizes Unicode NFC keys", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-cache-nfc-"));
    try {
      const proj = path.join(tmp, "projects/demo-android");
      fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
      fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });

      const nfdCafe = "Cafe\u0301";
      const nfcCafe = "Caf\u00e9";
      fs.writeFileSync(path.join(proj, `screenshots/${nfdCafe}.png`), "png");
      fs.writeFileSync(
        path.join(proj, "index.md"),
        `---\nname: Demo\napp_id: com.demo\n---\n# Demo\n- [[pages/home]]\n- [[pages/${nfcCafe}]]\n`,
      );
      const makeHome = (title: string) =>
        `---\n${PROV}\n---\n# ${title}\n## Reference Screenshots\n![[screenshots/${nfcCafe}.png]]\n## UI Layout\n<div>h</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/${nfcCafe}]]：go\n`;
      const homePath = path.join(proj, "pages/home.md");
      fs.writeFileSync(homePath, makeHome("Title-A"));
      fs.writeFileSync(
        path.join(proj, `pages/${nfdCafe}.md`),
        `---\n${PROV}\n---\n# ${nfcCafe}\n## Reference Screenshots\n![[screenshots/${nfcCafe}.png]]\n## UI Layout\n<div>c</div>\n## Capabilities\n- f\n## Navigation\n- [[pages/home]]：back\n`,
      );

      const cache = new MapCache();
      const g1 = cache.loadProject(tmp, "demo-android");
      expect(g1.auditCounts()).toEqual({ errors: 0, warnings: 0 });
      expect(g1.resolveNode(`pages/${nfcCafe}`).kind).toBe("unique");
      expect(g1.nodes[g1.byId.get("pages/home")!]!.title).toBe("Title-A");

      // Rapid equal-length atomic-rename replacement (same byte length, new inode / ctimeNs)
      const tmpSwap = path.join(proj, "pages/.home.swap");
      const contentB = makeHome("Title-B");
      expect(Buffer.byteLength(contentB)).toBe(Buffer.byteLength(makeHome("Title-A")));
      fs.writeFileSync(tmpSwap, contentB);
      fs.renameSync(tmpSwap, homePath);

      const g2 = cache.loadProject(tmp, "demo-android");
      expect(g2.nodes[g2.byId.get("pages/home")!]!.title).toBe("Title-B");

      // Rapid equal-length in-place overwrite (same inode, same byte length, updated mtimeNs/ctimeNs)
      const contentC = makeHome("Title-C");
      expect(Buffer.byteLength(contentC)).toBe(Buffer.byteLength(contentB));
      fs.writeFileSync(homePath, contentC);

      const g3 = cache.loadProject(tmp, "demo-android");
      expect(g3.nodes[g3.byId.get("pages/home")!]!.title).toBe("Title-C");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("lists available projects cleanly in handleMapOverview when multiple projects exist without disambiguation", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-map-multi-"));
    try {
      const alphaDir = path.join(tmp, "projects/alpha-android");
      const betaDir = path.join(tmp, "projects/beta-android");
      const bareDir = path.join(tmp, "projects/gamma-android");
      fs.mkdirSync(path.join(alphaDir, "pages"), { recursive: true });
      fs.mkdirSync(path.join(betaDir, "pages"), { recursive: true });
      fs.mkdirSync(bareDir, { recursive: true });

      fs.writeFileSync(
        path.join(alphaDir, "index.md"),
        "---\nname: Alpha\napp_id: com.alpha\n---\n# Alpha\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(alphaDir, "pages/home.md"),
        `---\n${PROV}\n---\n# Home\n## UI Layout\n<div>a</div>\n## Capabilities\n- a\n## Navigation\n- 无\n`,
      );
      fs.writeFileSync(
        path.join(betaDir, "index.md"),
        "---\nname: Beta\napp_id: com.beta\n---\n# Beta\n- [[pages/main]]\n",
      );
      fs.writeFileSync(
        path.join(betaDir, "pages/main.md"),
        `---\n${PROV}\n---\n# Main\n## UI Layout\n<div>b</div>\n## Capabilities\n- b\n## Navigation\n- 无\n`,
      );

      const cache = new MapCache();

      // 1. Multiple projects, no project arg, no matching currentForeground -> returns project list instead of throwing
      const multiOv = handleMapOverview(cache, { workspaceRoot: tmp }, {});
      expect(multiOv).toMatchObject({
        initialized: true,
        multiple: true,
        projects: [
          { project: "alpha-android", project_dir: "projects/alpha-android", app_id: "com.alpha" },
          { project: "beta-android", project_dir: "projects/beta-android", app_id: "com.beta" },
          { project: "gamma-android", project_dir: "projects/gamma-android" },
        ],
      });
      expect(String(multiOv.report)).toContain("alpha-android (com.alpha) [projects/alpha-android]");
      expect(String(multiOv.report)).toContain("beta-android (com.beta) [projects/beta-android]");
      expect(String(multiOv.report)).toContain("gamma-android [projects/gamma-android]");

      // 2. Active session currentForeground matching one project's app_id still auto-selects it
      const matchedOv = handleMapOverview(
        cache,
        { workspaceRoot: tmp },
        { currentForeground: "com.alpha/.HomeActivity" },
      );
      expect(matchedOv.multiple).toBeUndefined();
      expect(matchedOv.project).toBe("Alpha");
      expect(matchedOv.app_id).toBe("com.alpha");

      // 3. Explicit project selects normally
      const explicitOv = handleMapOverview(cache, { workspaceRoot: tmp, project: "beta-android" }, {});
      expect(explicitOv.multiple).toBeUndefined();
      expect(explicitOv.project).toBe("Beta");

      // 4. map.inspect without project still requires disambiguation
      expect(() => handleMapInspect(cache, { workspaceRoot: tmp, query: "Home" }, {})).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("disambiguates -android and -ios projects sharing the same app_id via activePlatform", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-map-platform-"));
    try {
      const androidDir = path.join(tmp, "projects/shop-android");
      const iosDir = path.join(tmp, "projects/shop-ios");
      fs.mkdirSync(path.join(androidDir, "pages"), { recursive: true });
      fs.mkdirSync(path.join(iosDir, "pages"), { recursive: true });

      fs.writeFileSync(
        path.join(androidDir, "index.md"),
        "---\nname: Shop Android\napp_id: com.example.shop\n---\n# Shop Android\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(androidDir, "pages/home.md"),
        `---\n${PROV}\n---\n# Android Home\n## UI Layout\n<div>a</div>\n## Capabilities\n- a\n## Navigation\n- 无\n`,
      );
      fs.writeFileSync(
        path.join(iosDir, "index.md"),
        "---\nname: Shop iOS\napp_id: com.example.shop\n---\n# Shop iOS\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(iosDir, "pages/home.md"),
        `---\n${PROV}\n---\n# iOS Home\n## UI Layout\n<div>i</div>\n## Capabilities\n- i\n## Navigation\n- 无\n`,
      );

      const cache = new MapCache();

      for (const iosVariant of ["ios-simulator", "ios-device"] as const) {
        const iosOv = handleMapOverview(
          cache,
          { workspaceRoot: tmp },
          { activePlatform: iosVariant, currentForeground: "com.example.shop" },
        );
        expect(iosOv.multiple).toBeUndefined();
        expect(iosOv.project).toBe("Shop iOS");
        expect(iosOv.project_dir).toBe("projects/shop-ios");
      }

      const androidOv = handleMapOverview(
        cache,
        { workspaceRoot: tmp },
        { activePlatform: "android", currentForeground: "com.example.shop/.MainActivity" },
      );
      expect(androidOv.multiple).toBeUndefined();
      expect(androidOv.project).toBe("Shop Android");
      expect(androidOv.project_dir).toBe("projects/shop-android");

      // Without activePlatform, shared app_id still reports multiple projects cleanly
      const ambOv = handleMapOverview(
        cache,
        { workspaceRoot: tmp },
        { currentForeground: "com.example.shop/.MainActivity" },
      );
      expect(ambOv.multiple).toBe(true);

      // Single -android project matching app_id must NOT auto-select into an active iOS session when other projects exist
      fs.rmSync(iosDir, { recursive: true, force: true });
      const otherDir = path.join(tmp, "projects/other-ios");
      fs.mkdirSync(path.join(otherDir, "pages"), { recursive: true });
      fs.writeFileSync(
        path.join(otherDir, "index.md"),
        "---\nname: Other iOS\napp_id: com.example.other\n---\n# Other iOS\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(otherDir, "pages/home.md"),
        `---\n${PROV}\n---\n# Other Home\n## UI Layout\n<div>o</div>\n## Capabilities\n- o\n## Navigation\n- 无\n`,
      );
      for (const iosVariant of ["ios-simulator", "ios-device"] as const) {
        const mismatchOv = handleMapOverview(
          cache,
          { workspaceRoot: tmp },
          { activePlatform: iosVariant, currentForeground: "com.example.shop" },
        );
        expect(mismatchOv.multiple).toBe(true);
        expect(mismatchOv.project).toBeUndefined();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces -android / -ios project directory suffix parity with check_archive.py", () => {
    expect(isValidProjectDirName("demo-android")).toBe(true);
    expect(isValidProjectDirName("demo-ios")).toBe(true);
    expect(isValidProjectDirName("示例应用-android")).toBe(true);
    expect(isValidProjectDirName("示例应用-ios")).toBe(true);

    expect(isValidProjectDirName("demo")).toBe(false);
    expect(isValidProjectDirName("")).toBe(false);
    expect(isValidProjectDirName("-android")).toBe(false);
    expect(isValidProjectDirName("   -android")).toBe(false);
    expect(isValidProjectDirName("-ios")).toBe(false);
    expect(isValidProjectDirName("  -ios")).toBe(false);
    expect(isValidProjectDirName("demo-ANDROID")).toBe(false);
    expect(isValidProjectDirName("demo-IOS")).toBe(false);
    expect(isValidProjectDirName("demo-ios-simulator")).toBe(false);
    expect(isValidProjectDirName("demo-ios-device")).toBe(false);

    const { docs, fsCtx } = sampleDocs();

    // Missing platform suffix emits audit Error without the iOS runtime-variant hint
    const missingSuffixGraph = ProjectGraph.build("demo", docs, fsCtx);
    expect(missingSuffixGraph.auditCounts()).toEqual({ errors: 1, warnings: 0 });
    expect(missingSuffixGraph.audit.errors).toEqual([projectDirNameError("demo")]);
    expect(missingSuffixGraph.audit.errors[0]).toContain("project directory name must end with -android or -ios");
    expect(missingSuffixGraph.audit.errors[0]).toContain("got: demo");
    expect(missingSuffixGraph.audit.errors[0]).not.toContain("OS family");

    // Empty project prefix before valid suffix is rejected
    const emptyPrefixGraph = ProjectGraph.build("-android", docs, fsCtx);
    expect(emptyPrefixGraph.auditCounts()).toEqual({ errors: 1, warnings: 0 });
    expect(emptyPrefixGraph.audit.errors).toEqual([projectDirNameError("-android")]);

    // -ios-simulator and -ios-device emit the OS-family consolidation hint matching check_archive.py 1:1
    for (const badName of ["demo-ios-simulator", "demo-ios-device"] as const) {
      const badVariantGraph = ProjectGraph.build(badName, docs, fsCtx);
      expect(badVariantGraph.auditCounts()).toEqual({ errors: 1, warnings: 0 });
      expect(badVariantGraph.audit.errors).toEqual([projectDirNameError(badName)]);
      expect(badVariantGraph.audit.errors[0]).toContain("project directory name must end with -android or -ios");
      expect(badVariantGraph.audit.errors[0]).toContain(`got: ${badName}`);
      expect(badVariantGraph.audit.errors[0]).toContain(
        "(archive directories use OS family -ios; ios-simulator and ios-device share projects/<project>-ios)",
      );
    }

    // End-to-end via MapCache + handleMapOverview(include_audit: true)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-map-suffix-"));
    try {
      const writeMinimalProject = (dirName: string) => {
        const proj = path.join(tmp, "projects", dirName);
        fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
        fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
        fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
        fs.writeFileSync(
          path.join(proj, "index.md"),
          "---\nname: Demo\napp_id: com.demo\n---\n# Demo\n- [[pages/home]]\n",
        );
        fs.writeFileSync(
          path.join(proj, "pages/home.md"),
          `---\nroute: external\n${PROV}\n---\n# Home\n`,
        );
      };

      writeMinimalProject("demo");
      writeMinimalProject("demo-ios-simulator");
      writeMinimalProject("demo-ios-device");

      const cache = new MapCache();

      const missingOv = handleMapOverview(
        cache,
        { workspaceRoot: tmp, project: "demo", includeAudit: true },
        {},
      );
      expect(missingOv.audit_errors).toBe(1);
      expect(String(missingOv.report)).toContain(projectDirNameError("demo"));
      expect(String(missingOv.report)).not.toContain("OS family");

      for (const badName of ["demo-ios-simulator", "demo-ios-device"] as const) {
        const variantOv = handleMapOverview(
          cache,
          { workspaceRoot: tmp, project: badName, includeAudit: true },
          {},
        );
        expect(variantOv.audit_errors).toBe(1);
        expect(String(variantOv.report)).toContain(projectDirNameError(badName));
        expect(String(variantOv.report)).toContain("OS family");
        expect(String(variantOv.report)).toContain("projects/<project>-ios");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores stray platform: keys in index.md and infers platform strictly from directory suffix", () => {
    const parsed = parseFrontmatter(
      ["---", "name: Shop", "app_id: com.example.shop", "platform: ios", "---", "# Shop"],
      "index.md",
    );
    expect(parsed.frontmatter.errors).toEqual([]);
    expect("platform" in parsed.frontmatter).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-map-stray-platform-"));
    try {
      // 1. Contradicting stray platform: in index.md must NOT override -android / -ios directory suffixes
      const androidDir = path.join(tmp, "projects/shop-android");
      const iosDir = path.join(tmp, "projects/shop-ios");
      fs.mkdirSync(path.join(androidDir, "pages"), { recursive: true });
      fs.mkdirSync(path.join(iosDir, "pages"), { recursive: true });

      fs.writeFileSync(
        path.join(androidDir, "index.md"),
        "---\nname: Shop Android\napp_id: com.example.shop\nplatform: ios\n---\n# Shop Android\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(androidDir, "pages/home.md"),
        `---\n${PROV}\n---\n# Android Home\n## UI Layout\n<div>a</div>\n## Capabilities\n- a\n## Navigation\n- 无\n`,
      );
      fs.writeFileSync(
        path.join(iosDir, "index.md"),
        "---\nname: Shop iOS\napp_id: com.example.shop\nplatform: android\n---\n# Shop iOS\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(iosDir, "pages/home.md"),
        `---\n${PROV}\n---\n# iOS Home\n## UI Layout\n<div>i</div>\n## Capabilities\n- i\n## Navigation\n- 无\n`,
      );

      const cache = new MapCache();

      const androidOv = handleMapOverview(
        cache,
        { workspaceRoot: tmp },
        { activePlatform: "android", currentForeground: "com.example.shop/.MainActivity" },
      );
      expect(androidOv.multiple).toBeUndefined();
      expect(androidOv.project).toBe("Shop Android");
      expect(androidOv.project_dir).toBe("projects/shop-android");

      for (const iosVariant of ["ios-simulator", "ios-device"] as const) {
        const iosOv = handleMapOverview(
          cache,
          { workspaceRoot: tmp },
          { activePlatform: iosVariant, currentForeground: "com.example.shop" },
        );
        expect(iosOv.multiple).toBeUndefined();
        expect(iosOv.project).toBe("Shop iOS");
        expect(iosOv.project_dir).toBe("projects/shop-ios");
      }

      // 2. Stray platform: in suffixless directories must NOT synthesize a platform for disambiguation
      const wsNoSuffix = path.join(tmp, "no-suffix");
      const dirA = path.join(wsNoSuffix, "projects/shop-a");
      const dirB = path.join(wsNoSuffix, "projects/shop-b");
      fs.mkdirSync(path.join(dirA, "pages"), { recursive: true });
      fs.mkdirSync(path.join(dirB, "pages"), { recursive: true });
      fs.writeFileSync(
        path.join(dirA, "index.md"),
        "---\nname: Shop A\napp_id: com.example.shop\nplatform: android\n---\n# Shop A\n- [[pages/home]]\n",
      );
      fs.writeFileSync(
        path.join(dirB, "index.md"),
        "---\nname: Shop B\napp_id: com.example.shop\nplatform: ios\n---\n# Shop B\n- [[pages/home]]\n",
      );

      const ambOv = handleMapOverview(
        cache,
        { workspaceRoot: wsNoSuffix },
        { activePlatform: "ios-simulator", currentForeground: "com.example.shop" },
      );
      expect(ambOv.multiple).toBe(true);
      expect(ambOv.project).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("warns on unexpected archive files/directories without polluting domain_count or causing errors", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-map-unexpected-"));
    try {
      const proj = path.join(tmp, "projects/demo-ios");
      fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
      fs.mkdirSync(path.join(proj, "features"), { recursive: true });
      fs.mkdirSync(path.join(proj, "domain"), { recursive: true });
      fs.mkdirSync(path.join(proj, "screenshots/sub"), { recursive: true });
      fs.mkdirSync(path.join(proj, "tmp_dir"), { recursive: true });
      fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
      fs.writeFileSync(path.join(proj, "index.md"), "---\nname: Demo\napp_id: com.demo\n---\n# Demo\n- [[pages/home]]\n");
      fs.writeFileSync(
        path.join(proj, "pages/home.md"),
        `---\nroute: external\n${PROV}\n---\n# Home\n`,
      );
      // Unexpected entries of various types (files, stray .md, folders)
      fs.writeFileSync(path.join(proj, "draft.md"), "# Stray Markdown\n");
      fs.writeFileSync(path.join(proj, "scratch.txt"), "junk");
      fs.writeFileSync(path.join(proj, "tmp_dir/broken.md"), "---\n\tbad\n---\n");
      fs.writeFileSync(path.join(proj, "pages/raw.png"), "png");
      fs.writeFileSync(path.join(proj, "features/blob.json"), "{}");
      fs.writeFileSync(path.join(proj, "domain/stray.txt"), "x");
      fs.writeFileSync(path.join(proj, "screenshots/readme.txt"), "x");
      fs.writeFileSync(path.join(proj, ".DS_Store"), "hidden");

      const cache = new MapCache();
      const ov = handleMapOverview(cache, { workspaceRoot: tmp, includeAudit: true }, {});
      expect(ov.audit_errors).toBe(0);
      expect(ov.domain_count).toBe(0);
      expect(String(ov.report)).toContain("draft.md unexpected file in project archive (suspected misplaced artifact");
      expect(String(ov.report)).toContain("scratch.txt unexpected file in project archive");
      expect(String(ov.report)).toContain("tmp_dir/ unexpected directory in project archive");
      expect(String(ov.report)).toContain("pages/raw.png unexpected non-markdown file in pages/");
      expect(String(ov.report)).toContain("features/blob.json unexpected non-markdown file in features/");
      expect(String(ov.report)).toContain("domain/stray.txt unexpected non-markdown file in domain/");
      expect(String(ov.report)).toContain("screenshots/sub/ unexpected subdirectory in screenshots/");
      expect(String(ov.report)).toContain("screenshots/readme.txt unexpected non-image file in screenshots/");
      expect(String(ov.report)).not.toContain(".DS_Store");

      // Direct ProjectGraph.build also guards against stray .md outside standard dirs
      const { docs, fsCtx } = sampleDocs();
      const withStray = [
        ...docs,
        parseMarkdownDoc("stray.md", "# Stray Root Doc\n"),
        parseMarkdownDoc("misc/extra.md", "# Stray Subdir Doc\n"),
      ];
      const g = ProjectGraph.build("示例应用-android", withStray, fsCtx);
      expect(g.auditCounts().errors).toBe(0);
      expect(g.byId.has("stray")).toBe(false);
      expect(g.byId.has("misc/extra")).toBe(false);
      expect(g.audit.warnings.some((w) => w.includes("stray.md unexpected markdown file"))).toBe(true);
      expect(g.audit.warnings.some((w) => w.includes("misc/extra.md unexpected markdown file"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
