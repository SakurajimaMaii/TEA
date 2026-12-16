---
name: release-checklist
description: 项目级发版前检查清单与发后验收流程。在准备升级版本号、打发布 tag（v*）、发布 npm 包或 GitHub Release、排查发版流水线问题，或用户要求做发版前自查时使用，覆盖基线与 CI 健康度、版本单调与跨产物对齐、签名与打包 dry-run 门禁、发布审批顺序及发后线上实测闭环。
---

# 发版前检查清单（Release Checklist）

在准备修改版本号、打发布 tag 或执行发版前按本清单逐项核查。所有结论必须基于实时命令输出与直接核对，禁止凭记忆跳过。

> **真源分工（不重复抄写）**：
> - 提交级敏感信息与代码审查 → 先执行 `pre-commit-audit`；
> - 版本映射规则、npm 资产组装与 Release 打包实现 → 以 `scripts/release-utils.mjs`、`scripts/stage-release.mjs` 与 `.github/workflows/release.yml` 为唯一真源；
> - 仓库写操作审批边界 → 遵守 `AGENTS.md` 中的 Git 硬性规则。

## 1. 基线、代码与 CI 健康度（P0）

- [ ] **已通过提交前审查**：本轮发版涉及的全部代码、文档、测试与配置均已按 `pre-commit-audit` 核查无敏感信息与本地残留。
- [ ] **源码与发布物严格同源**：任何会影响发布产物、manifest 或 workflow 的改动（哪怕单行修复）都已合入并推送到 `main`，不在本地脏工作树上直接发包或打 tag。
- [ ] **工作区洁净**：`git status` 无未跟踪临时文件，确认无上次演练残留的 staged 资产（如 `mcp_server/apks/`、`mcp_server/README.md`、`mcp_server/LICENSE`）。
- [ ] **目标提交 CI 全绿且 0 警告**：核查远程最新 `CI` workflow 运行状态与 annotations，确认所有检查通过且无已弃用 Actions 运行时等 warning 堆积。
- [ ] **版本号未冲突**：确认目标版本尚未在 npm registry 与 GitHub Releases 中存在，避免重复发版或半成品占位冲突。

## 2. 版本单调性与跨产物对齐（P0）

- [ ] **Semver 单调递增**：`mcp_server/package.json` 为严格 `MAJOR.MINOR.PATCH` 且高于线上最新版本，并与 `package-lock.json`、拟打的 Git tag `v<version>` 一致。
- [ ] **运行时与平台 Helper 版本联动**：确认 MCP 服务动态读取包版本号（非硬编码），并用 `scripts/stage-release.mjs` 校验平台 Helper 版本号（如 Android `versionCode` / `versionName`）单调递增且严格匹配目标版本。
- [ ] **用户文档与配套产物一致**：核查中英文用户 README 的安装命令、版本号引用、外链与配图口径一致；配套 Skills（如 `skills/tea/`、`skills/tea-archive/`）自检通过且不含调试垃圾文件。

## 3. 全量验证与平台 Helper 签名安全（P0）

- [ ] **全量测试与静态检查通过**：执行仓库根验证命令（如 `npm run verify`）以及对应平台 Helper 单元测试全部通过。
- [ ] **正式发布包优化与签名合规**：
  - 确认发布构建开启了代码混淆/压缩与资源裁剪等瘦身配置；
  - 确认使用固定 **Release Keystore** 签名，严禁 Debug 证书（如 `CN=Android Debug`）；本地构建发包时必须用平台验签工具（如 `apksigner verify --print-certs`）实测证书指纹，并核对构建元数据（`output-metadata.json`）版本一致；
  - 确认私钥与密码严格保存在仓库外及 GitHub Secrets，不进入仓库、日志或打包产物。

## 4. 发包清单、Tarball 卫生与 Dry-Run 门禁（P0）

在打 tag 或执行手工发布前，须至少完整验证一次本地打包与干跑（演练结束立即清理临时文件）：

- [ ] **干净构建与资产组装**：执行清空重编（确保无历史 `dist/` 残留文件），通过 `scripts/stage-release.mjs` 组装待发布资产。
- [ ] **Dry-Run 零警告**：在发包目录执行 `npm publish --dry-run --access public`，确认 **0 `npm warn publish` / manifest 自动改写警告**。
- [ ] **Tarball 内容实查**（基于 `npm pack` 实包解包检查）：
  - **必含项齐备**：编译入口（含可执行权限与 shebang）、内嵌 Release Helper 及版本元数据、已重写外链的 `README.md`（确保在 npm 页面无相对路径裂图）、`LICENSE`；
  - **Manifest 准确**：`package/package.json` 中的 `bin` 为规范相对路径（不带前导 `./`），`main`、`files`、`engines`、`license`、`repository` 均有效；
  - **禁用项清零**：不含 `src/`、`test/`、密钥文件（`*.jks` / `*.keystore` / `*.p12`）、`.env`、`__pycache__`、`.DS_Store` 等；
  - **体积合理**：核对打包前后总文件数与体积，确认无意外混入大文件或未瘦身产物。
- [ ] **临时文件即时清理**：本地 dry-run 或手工发布结束后立即删除 staged 临时目录/文件并复查 `git status`（注意 shell 通配符在无匹配时勿中断清理）。

## 5. 发布通道与审批执行顺序

- [ ] **起草并完整预览中英双语 Release 文案（上英下中，必先给用户过目）**：基于上个发布 tag 至当前 `main` 的变更（`git log <prev_tag>..HEAD`），提炼本版本用户可感知的主要更新要点——条数按版本实际内容多少自然决定，不设固定条数，每条精炼说清重点，不照搬 commit 流水账；存在破坏性变更时置顶标出并附上**简明可执行的迁移方案**（涉及 Skills 或档案格式变更时，提示先更新 Skills 并提供可直接复制发给 Agent 的迁移提示词）；改动维度多时按实际类别轻分组（如 Breaking Changes / Features / Improvements / Fixes，只列实际涉及的类别），少时直接分点。格式固定为**上英下中**（英文 `## What's New` 在上、`---` 分隔、中文 `## 主要更新` 在下，双语条目一一对应）。**在执行任何 `git tag` 或发版动作前，必须先把这份完整的 GitHub Release 文案预览原样展示给用户审阅，待用户确认或修改定稿后再打 tag。**
- [ ] **逐项汇报并获取当轮确认**：向用户一次性呈报以上核查结果、关键实测证据、完整的双语 Release 文案预览及拟执行动作，获得明确同意后再执行任何 `git tag`、`git push` 或 `npm publish`。
- [ ] **优先走自动化受信任发布通道**：常规版本（已绑定 npm OIDC Trusted Publishing）遵循「发布准备提交合入 `main` → 远程 CI 全绿 → 将审定后的双语 Release 文案写入 annotated tag（务必加 `--cleanup=verbatim` 防止 Git 剥离 Markdown `#` 标题：`git tag -a v<version> --cleanup=verbatim -F <notes_file>`，随后清理临时文件）并推送 → GitHub Actions 自动完成验证、构建、带 provenance 发 npm 并创建带双语文案的 GitHub Release」。
- [ ] **手工发包兜底注意事项**（仅首次建包或应急场景）：npm 发布强制要求账号正式 2FA（邮箱验证码仅用于登录），应在交互终端由维护者完成 2FA 授权后发布，发布后立即清理临时文件并补推对应 `v<version>` tag 生成 GitHub Release。

## 6. 发后线上实测验收（闭环前必做）

**严禁仅凭本地 CLI 输出或 workflow 启动就宣称发版成功**，必须完成线上实测后再结案：

- [ ] **npm 线上元数据生效**：实查 registry 确认 `dist-tags.latest` 已指向目标版本（排除 `0.0.0-stage` 等临时占位或旧版缓存），且 `bin`、文件数与体积符合预期。
- [ ] **脱离仓库的真实安装与启动冒烟**：在仓库外的干净临时目录直接从线上 npm 安装目标版本，实查内嵌 Release Helper 与元数据文件完整落盘，并经 `npx` 完成真实 stdio MCP 握手（`initialize` → `notifications/initialized` → `tools/list`），核验 `serverInfo.version` 与对外工具列表。
- [ ] **GitHub Release 闭环核验**：确认 `Release` workflow 成功且无异常警告，`v<version>` Release 页已正确展示上英下中双语更新要点、全部预期附件与 `SHA256SUMS.txt` 校验文件，且 npm 页面 README 引用的对应 tag 静态资源可正常访问。
