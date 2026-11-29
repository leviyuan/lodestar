# 文档维护

README 保留项目哲学、项目介绍、最短快速开始、常用指令表、附加能力的一句话说明及文档链接。精简时保留项目哲学原文；指令表分列完整指令与缩写/别名，每个指令独立一行，不把不同功能合并。附加能力逐项链接到具体用法。

项目介绍以“项目特色”为标题，用列表描述使用场景与体验，配上具体能力说明。首页指令只列 `hi`、`model`（`md`）、`kill`（`kl`），其余指令放在 `usage.md`。

详细内容按主题维护，事实以源码和测试为准。文件大小限制、生图展示规则、更新机制、配置与开发步骤放在对应文档，不堆进首页。

- `configuration.md`：安装、CLI、运行目录、配置、Agent 更新与源码开发。
- `usage.md`：群内命令、会话、worktree、文件与生图、本机通知。
- `models.md`：账号、模型与 effort、额度、reclaude、OpenRouter 默认列表、通用中转站、DSH 与 GLM 接入、Antigravity CLI。
- `claude-agent-backend.md`：后端实现、模型路由和会话行为。
- `release.md`：发版步骤、工作流入口、凭据位置和常见坑（本机不 publish）。

- 保留 Codex、Claude Code 订阅、reclaude、GLM、DeepSeek、OpenRouter、通用中转站、DeepSeek Harness 和 Antigravity CLI 的支持说明。
- 只写已实现的行为。删除失效接口、历史方案、重复规则和无法复现的验证结论；不另建产品规范或计划。
- 不记录凭据、真实 session id、群成员或本机配置。临时测试报告、排障流水和某次测试通过数不作为长期文档；维护文档保留可复现的验证方法及适用边界。
- 文字变更检查引用的路径、方法和命令；伴随实现变化时按对应目录指引运行测试。
