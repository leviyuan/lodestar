# 发布

发布包由 GitHub Actions 的 `发布版本` 工作流（`.github/workflows/release.yml`）发布。本机没有仓库令牌，`secrets.NPM_TOKEN` 与 `secrets.GH_PACKAGES_TOKEN` 只存在于仓库 Secrets，因此**不要在本机执行 `npm publish`**，也不要为此改发布脚本。

## 步骤

1. 升版本：只改 `package.json` 的 `version`（未指定 minor/major 时只升 patch），例如 `0.21.31`。
2. 本地检查：`bun run typecheck`、`bun test`、`bun run build`、`bun scripts/sync-security-deps.ts --check`。
3. 提交并推送 `main`（远端名为 `github`）：`git push github main`。
4. 打并推送标签：`git tag v0.21.31 && git push github v0.21.31`。标签必须与 `version` 一致，且指向要发布的提交（工作流会校验）。
5. 触发工作流：`gh workflow run release.yml -f tag=v0.21.31`。
6. 等待结果：`gh run watch`，或 `gh run list --workflow=release.yml --limit 1`。
   工作流依次做：校验标签/版本 → 探测两个仓库身份 → 安装锁定依赖并检查安全依赖声明 → `bun run ci` → `npm pack` → tarball 验收（`test-codex-plugin-upgrade`、`npm audit --omit=dev`、`check-installed-package`）→ 上传制品 → 发布 npm → 发布 GitHub Packages。
7. 发布成功后建 GitHub Release（中文撰写，简洁直接）：

   ```bash
   gh release create v0.21.31 --title "v0.21.31 <中文摘要>" --notes-file /tmp/notes.md
   ```

   正文只面向用户写可感知的功能变化、问题修复与升级注意事项（触发 Agent 审计临时豁免时一并注明）：普通版本控制在 2～4 条短句，开头不重复标题，不写内部函数名、源文件路径或常量名，不附验证命令、测试数量、代码审查或 CI 过程。

同一版本必须同时发布 npm 与 GitHub Packages，并推送 `main` 与 tag。

## 常见坑

- 打标签前先推送 `main` 并等 `CI` 工作流通过。它在 Linux 上跑全量测试、在 Windows 上跑更新流程用例，本机（macOS）全绿不代表这两处通过：Linux 会立刻复用刚删除目录的 inode，Windows 的文件时间与改名语义也不同。标签指向的提交若在 CI 才暴露问题，就得再发一个版本。
- `Production dependency audit` 或发布工作流的 `npm audit` 报出新公告时，先升级 `overrides` 中对应的安全依赖，运行 `bun scripts/sync-security-deps.ts` 并用 Bun 同步 `bun.lock`，`bun audit --production` 无告警后再发布；新公告与本次改动无关也会拦住发布。
- 自动安装的 Agent 运行目录由 `scripts/check-installed-package.ts` 按 `scripts/agent-audit.ts` 审计。公告的包在上游还没有可用修复版本、无法用 `overrides` / `agentRuntimeOverrides` 修掉时，只有经用户同意，才能在 `AGENT_AUDIT_EXCEPTIONS` 按 Agent、公告编号和包名临时豁免并写明原因与到期日。“可用修复”按运行目录里依赖该包的各个包所声明的版本范围判定：任一声明范围内的最高版本已不在公告的受影响范围（npm 把同一公告拆成多个受影响区间时逐段判定，任一段已有修复即拦截），或过了到期日，豁免自动失效、重新拦截，届时用 `agentRuntimeOverrides` 覆盖到修复版本并删除豁免；修复只出现在依赖方声明范围之外的新大版本（如重写后接口不兼容、覆盖过去会把依赖方弄坏）时豁免继续有效。找不到依赖方声明时退回按 npm latest 判定。豁免期间验收日志打印 `⚠️ … 暂时豁免`，发版说明须写明；Lodestar 自身依赖的审计没有豁免。

- 本机 npm 是 12.x，`npm pack` 会因 `bundleDependencies`（`mathjax-full`）与 `overrides`（含 `@xmldom/xmldom`）冲突报 `EBUNDLEOVERRIDE`。发布包由工作流的 Node 22 环境生成；需要本地验收制品时才用 `npx npm@11.6.2 pack --json`，不要改 `package.json` 去绕开；其余验收步骤（`test-codex-plugin-upgrade.ts`、`check-installed-package.ts`）可直接用 npm 12 运行。
- 本机没有 `NODE_AUTH_TOKEN`，`gh` 的 OAuth 令牌也没有 `write:packages` 权限；本地 `npm publish` 和 `npm view --registry=https://npm.pkg.github.com` 都会 401，这不代表发布流程有问题。
- 发布中断但制品已验收时，用 `续发已验收版本`（`resume-release.yml`）传 `tag`、`run_id`、`attempt` 复用已验收制品，不重新打包；同一版本续发只核对远端完整性。
- `src/pid-guard.test.ts` 的 Linux 专用用例曾因进程刚 exec 时 `/proc/<pid>/cmdline` 短暂为空而偶发失败（报「命令行为空」）。守卫现在会重读空命令行，并把僵尸进程与内核线程视为不存在。若仍遇到这一条失败，确认日志只有它后 `gh run rerun <run-id> --failed` 重跑即可，不要为此改版本或移动已推送的 tag。
- `scripts/publish-verified-package.mjs` 只接受 `npm pack --json` 生成的清单（含 `name`、`version`、`filename`、`integrity`），并在 `NODE_AUTH_TOKEN` 缺失时直接拒绝发布。
