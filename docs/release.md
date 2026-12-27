# 发布

发布包由 GitHub Actions 的 `发布版本` 工作流（`.github/workflows/release.yml`）发布。本机没有仓库令牌，`secrets.NPM_TOKEN` 与 `secrets.GH_PACKAGES_TOKEN` 只存在于仓库 Secrets，因此**不要在本机执行 `npm publish`**，也不要为此改发布脚本。

## 步骤

1. 升版本：只改 `package.json` 的 `version`（未指定 minor/major 时只升 patch），例如 `0.21.31`。
2. 本地检查：`bun run typecheck`、`bun test`、`bun run build`、`bun scripts/sync-security-deps.ts --check`。
3. 提交并推送 `main`（远端名为 `github`）：`git push github main`。
4. 打并推送标签：`git tag v0.21.31 && git push github v0.21.31`。标签必须与 `version` 一致，且指向要发布的提交（工作流会校验）。
5. 触发工作流：`gh workflow run release.yml -f tag=v0.21.31`。
6. 等待结果：`gh run watch`，或 `gh run list --workflow=release.yml --limit 1`。
   三个作业同时开始：两遍测试（默认顺序、固定乱序）各用一台机器；「验收发布包」依次校验标签/版本 → 探测两个仓库身份 → 安装锁定依赖并检查安全依赖声明 → 生产依赖审计、类型检查、构建 → `npm pack` → tarball 验收（`test-codex-plugin-upgrade`、`npm audit --omit=dev`、`check-installed-package`）→ 上传制品。三个都通过后，「发布两个包仓库」下载同一份制品，按验收清单核对哈希，再发布 npm 与 GitHub Packages。npm 接受上传后常要几分钟才能查到，作业会一直等到远端哈希一致。
7. 发布成功后建 GitHub Release（中文撰写，简洁直接）：

   ```bash
   gh release create v0.21.31 --title "v0.21.31 <中文摘要>" --notes-file /tmp/notes.md
   ```

   标题与正文使用中文（群命令、配置键与模型名保留原文），没有整段英文。正文保持早期简洁风格：普通版本 2～4 条、百余字即可，只面向用户写可感知的功能、修复与必要的升级注意（触发 Agent 审计临时豁免时一并注明）；首行不重复标题，不写内部函数名、源文件路径、常量或状态文件名，不写背景铺垫长句，不写验证结果、测试数量、单测列表、代码审查或 CI 流水。没有 `gh` 时使用 GitHub REST，临时认证文件用后删除。

同一版本必须同时发布 npm 与 GitHub Packages，并推送 `main` 与 tag。

## 依赖与审计

- `mathjax-full` 随包附带修复后的传递依赖。发布前实际安装 tarball 并运行 `npm audit --omit=dev`，不能只检查源码目录的 overrides 和 Bun 锁文件。Agent 运行目录审计只允许经用户同意、带到期日、上游确无修复版本的单条临时豁免（`scripts/agent-audit.ts`，规则见「常见坑」），不得放宽为整类或整个 Agent 跳过审计。
- Agent 包仅为开发和类型测试依赖，发布运行时由自动更新器安装。DSH 根据每次获取的 latest 递归解析同版本包族，安装快照中的精确版本用于避免包族混装，不构成兼容限制。普通安全依赖用 `bun scripts/sync-security-deps.ts` 同步，Agent 运行目录也应用这些安全修复。tarball 验收实际安装 Agent 并查询原生目录，不断言其版本等于 Lodestar 构建时版本。

## 常见坑

- 打标签前先推送 `main` 并等 `CI` 工作流通过。它在 Linux 上跑全量测试、在 Windows 上跑更新流程、主机信息等用例，本机（macOS）全绿不代表这两处通过：Linux 会立刻复用刚删除目录的 inode，Windows 的文件时间与改名语义也不同。标签指向的提交若在 CI 才暴露问题，就得再发一个版本。
- `Production dependency audit` 或发布工作流的 `npm audit` 报出新公告时，先升级 `overrides` 中对应的安全依赖，运行 `bun scripts/sync-security-deps.ts` 并用 Bun 同步 `bun.lock`，`bun audit --production` 无告警后再发布；新公告与本次改动无关也会拦住发布。
- 自动安装的 Agent 运行目录由 `scripts/check-installed-package.ts` 按 `scripts/agent-audit.ts` 审计。公告的包在上游还没有可用修复版本、无法用 `overrides` / `agentRuntimeOverrides` 修掉时，只有经用户同意，才能在 `AGENT_AUDIT_EXCEPTIONS` 按 Agent、公告编号和包名临时豁免并写明原因与到期日。“可用修复”按运行目录里依赖该包的各个包所声明的版本范围判定：任一声明范围内的最高版本已不在公告的受影响范围（npm 把同一公告拆成多个受影响区间时逐段判定，任一段已有修复即拦截），或过了到期日，豁免自动失效、重新拦截，届时用 `agentRuntimeOverrides` 覆盖到修复版本并删除豁免；修复只出现在依赖方声明范围之外的新大版本（如重写后接口不兼容、覆盖过去会把依赖方弄坏）时豁免继续有效。找不到依赖方声明时退回按 npm latest 判定。豁免期间验收日志打印 `⚠️ … 暂时豁免`，发版说明须写明；Lodestar 自身依赖的审计没有豁免。

- 本机 npm 是 12.x，`npm pack` 会因 `bundleDependencies`（`mathjax-full`）与 `overrides`（含 `@xmldom/xmldom`）冲突报 `EBUNDLEOVERRIDE`。发布包由工作流的 Node 22 环境生成；需要本地验收制品时才用 `npx npm@11.6.2 pack --json`，不要改 `package.json` 去绕开；其余验收步骤（`test-codex-plugin-upgrade.ts`、`check-installed-package.ts`）可直接用 npm 12 运行。
- 本机没有 `NODE_AUTH_TOKEN`，`gh` 的 OAuth 令牌也没有 `write:packages` 权限；本地 `npm publish` 和 `npm view --registry=https://npm.pkg.github.com` 都会 401，这不代表发布流程有问题。
- 只有「发布两个包仓库」失败时，`gh run rerun <run-id> --failed` 会用同一份制品重发，不重跑测试和打包。发布脚本本身要改时，改好推送 `main`，再用 `续发已验收版本`（`resume-release.yml`）传 `tag`、`run_id`、`attempt` 复用已验收制品；它按作业名和步骤名核对原运行的验收证据，改 `release.yml` 里的名字要一起改。同一版本续发只核对远端完整性。
- `src/pid-guard.test.ts` 的 Linux 专用用例曾因进程刚 exec 时 `/proc/<pid>/cmdline` 短暂为空而偶发失败（报「命令行为空」）。守卫现在会重读空命令行，并把僵尸进程与内核线程视为不存在。若仍遇到这一条失败，确认日志只有它后 `gh run rerun <run-id> --failed` 重跑即可，不要为此改版本或移动已推送的 tag。
- `scripts/publish-verified-package.mjs` 只接受 `npm pack --json` 生成的清单（含 `name`、`version`、`filename`、`integrity`），并在 `NODE_AUTH_TOKEN` 缺失时直接拒绝发布。
