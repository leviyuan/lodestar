# 核心实现

`Session` 管理生命周期，`AgentProcess` 定义共享后端事件，具体进程类转换协议，`cardkit.ts` 串行写卡。

本文件只放 `src/` 共用的约束和验证命令。各模块的约束在 `guides/`，哪份管什么见根目录 `AGENTS.md` 的「主题索引」，动手前先读对应那份。

## 共用约束

- 修改 `AgentProcess` 时检查 Codex、Claude、Session 消费方和卡片。单端能力用明确分支或 capability 表达。
- 保留 Claude 的原生 resume/fork、提问、project profile、MCP/Skill、主动压缩和 SDK 后台任务；保留 Codex 的权限、提问、plan/goal、compaction、usage 和 collab 事件。共享接口须表达后端差异。
- 状态文件在、却读不出来（没有权限、内容损坏、格式不符）时按空白继续，但必须先调用 `keepUnreadableState` 登记：下一次 `writeJsonStateAtomic` 会先把原件改名为 `<文件>.unreadable-<时间>` 再写，改名失败就不写，由调用方报告保存失败。影响用户的文件给出内容名，由收到的下一条群消息带出一次说明；只影响内部缓存的只留底。新增的状态文件同样处理，只有“文件不存在”才算空。
- Windows 上调用 PowerShell 一律用 `powershell.ts` 的 `powershellArgs`，带 `windowsHide: true`，失败原因用 `powershellFailure`。输出固定为 UTF-8：中文系统默认的 936 代码页会让中文路径对不上。脚本里只能用 .NET 类型和内置命令：`New-Object`、`Get-Process`、`Get-CimInstance`、`ConvertTo-Json`、`Write-Host` 等都要先逐个分析已安装的模块才找得到，分析缓存缺失或失效（新账号、装过模块、改过时区）时每次都从头来，模块多的机器实测约 20 秒，会超过所有时限。模块查找已经关掉，误用会当场报错；确实需要 `Add-Type` 时先加 `IMPORT_UTILITY_MODULE`。
- `config.ts` 的 import-time 错误（配置项错误为 `config-error.ts` 的 `ConfigError`）、`paths.ts` 的跨平台路径和 `feishu.ts` 的持久 map 是公共契约。测试隔离真实配置，使用子进程或统一 mock。

## 验证

- 双后端与账号切换：`bun test src/codex-process.test.ts src/claude-agent-process.test.ts src/session.test.ts src/token-source-glm.test.ts`。
- 中转站与 reclaude：`bun test src/token-source-relay.test.ts src/relay-usage-script.test.ts src/relay-config.test.ts src/token-source-reclaude.test.ts src/reclaude.test.ts src/claude-launcher.test.ts src/agent-identities.test.ts`。
- 公式与卡片事务：`bun test src/math-render.test.ts src/cardkit.test.ts src/session.test.ts src/cards/elements.test.ts`。
- 单聊面板：`bun test src/p2p-panel.test.ts src/feishu-p2p.test.ts src/cards/p2p.test.ts`。
- 其他改动运行对应测试；共享路径最终运行全量 `bun test`。SDK/native 依赖、动态加载和 Node/Bun 兼容性变化再运行 `bun run build`。
- DSH 的 `bun test src/dsh-process.test.ts` 使用真实 Node runtime 和本地模拟模型/MCP；不需要付费 API key，也不接触飞书。
- Antigravity CLI：`bun test src/agy-process.test.ts src/token-source-agy.test.ts src/agy-usage.test.ts src/session-agy-usage.test.ts` 用假 agy 可执行文件（`agy-test-fake.ts` 的 ACP 服务：握手、prompt、追加、取消、提问、压缩、MCP 参数记录、prompt 结束后的回合外推送（`after`，模拟常驻命令结束后 agy 自行唤醒）；`agy models`；额度测试自带 `-p /usage`、`-p /credits` 的假命令）回放协议，不需要安装 agy 或登录；`rs`/`cm`/追加的群内流程另跑 `src/session.test.ts`（「Session with Antigravity CLI」）与 `src/session-temp.test.ts`。协议以真实 agy 为准：新版行为变化时先用真实 agy（`gemini-3.8-flash` 低档、极短提示）实测再调整解析。
- CI 的 Windows 任务（`.github/workflows/ci.yml` 中列出的测试文件）里，不要用 `expect(promise).rejects` / `.resolves` 去等一个已经挂在定时器上的 promise：Windows 上 Bun 会在其中满 CPU 空转、定时器不再触发，测试进程卡到任务超时，也不会报单个用例超时。先 `await promise.then(() => undefined, error => error)` 取结果再断言。
