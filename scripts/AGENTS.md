# 脚本使用

这里包含安装脚本、真实飞书探针和人工 smoke。多数脚本会加载生产配置与 XDG 状态；`Session` 按群保存的选择启动后端。

| 脚本 | 副作用 |
| --- | --- |
| `tpm-diagnose/build.ts /绝对路径/lodestar-tpm.mjs` | 构建自包含的离线探针。在故障机器上用服务账号运行 `node ./lodestar-tpm.mjs`。只读历史、群绑定、配置中的历史目录、公开价格缓存和近七天日志尾部的固定 tps 事件。用私有临时副本分开测旧快照读取和新值计算，包含断点续读、线程复用、超时后的实际完成和连续刷新。`--full` 另测旧版和空缓存。只写脱敏 JSON 和临时副本，不查在线账号、不发消息、不控制 daemon。群取最近登记和绑定最多的两个样本，单聊用有效绑定模拟会话集合。详情见同目录 README |
| `codex-reset-monitor/monitor.py` | 独立定时读取公开重置公告、调用已配置 GLM 分类并通过本机 `/notify` 推送；`--dry-run` 仅读取和比较，不写状态、不调用模型、不通知，`--check-source` 只读来源；服务配置和迁移基线均留在本机，详见同目录 README |
| `smoke.ts`、`test-all.ts` | 在真实群发送文本、卡片、reaction 和文件，自行创建 Session |
| `test-inject.ts` | 向 debug context 指定的群发送可见消息，再注入正在运行的 daemon |
| `test-mid-turn-rotation.ts` | 通过 debug socket 发送 `kill` 和长任务，读取日志 |
| `cardkit-probe.ts` | 发多张测试卡，直调 Card Kit API |
| `test-codex-account-cards.ts --unsent` | 当前应用下创建一个未发送的 Card Kit 对象，验收账号卡片各状态，关闭流式状态；不发群消息 |
| `test-codex-multi-account.ts` | 私有默认/额外账号目录与 localhost 模型，验证三种 SQLite 配置下原生跨账号 resume；不使用真实凭据 |
| `test-codex-plugin-upgrade.ts --tarball /abs/package.tgz` | 在私有 npm prefix 实际安装新 tarball、执行 postinstall 并再次 rebuild，模拟三个假账号从共享插件目录自动迁为独立缓存；分别按不同假清单删包和写包，核对互不影响、重复安装幂等以及假凭据/配置/历史字节保留，不读取真实凭据或连接 Agent/daemon；`--keep` 保留验收目录 |
| `test-codex-quota-recovery.ts` | 私有目录、模拟额度与 localhost 模型，真实 Codex 执行一次文件追加后连续两次额度耗尽，验证自动换号、同 thread 续跑和操作不重复；不接触真实账号或 daemon |
| `seed-debug-ctx.ts` | 查询群成员，将指定成员写入本机 debug context |
| `test-openrouter.ts` | 使用明确提供的私有 Key 和 `--agent-runtimes` 目录做付费 API/SDK Read 实测；不连接飞书或 daemon，支持请求参数核验与原生 resume 序列 |
| `test-agent-input-boundary.ts` | 指定已安装运行时与新建私有输出目录，通过隔离项目 API → AgentService → 原生 Claude SDK 捕获实际 tools/system/messages，在直接声明、延迟工具名单和 ToolSearch 结果三处核对提问与计划工具，强制注入这些调用并检查原生拒绝、会话记录和五种新建/续跑/归属切换；仅用本地模拟模型，不调用真实模型、不读取生产凭据、不连接飞书或 live daemon |
| `test-agent-steering.ts` | 指定已安装运行时与新建私有输出目录，用本地模拟模型验证原生 Claude 在工具间追加、回合边界续接和 stop 取消追加队列；检查模型实际收到的消息、工具结果与输入回执，不调用真实模型、不连接飞书或 live daemon |
| `test-claude-shared-cleanup.ts` | 指定已安装运行时与新建私有目录，仅删除假默认/备注账号内的共享目标或链接，验证环境解析、租约及启动准备自动补建；用 localhost 模拟模型实际启动原生 Claude 并通过工具读写四个共享历史目录，核对账号代次与假凭据不变，不读取真实凭据、不调用真实模型、不连接飞书或 daemon |
| `test-codex-steering.ts` | 指定已安装运行时与新建私有目录，用本地 Responses 模型验证原生 Codex 的“提交回执 → 旧输出 → 消息消费事件 → 新输出”顺序和消息 ID 对应；`--input-count 9` 验证九条独立消费事件在下一次 Agent 输出前构成同一批次，不连接飞书或 live daemon |
| `test-codex-input-boundary.ts` | 用同样的隔离入口捕获 Codex 实际工具声明、延迟工具检索结果、当前指令和原生 thread/read 返回路径上的会话记录，注入同步/异步提问并实际执行文件读取；`--model`/`--effort`/`--code-mode` 检查代码模式（所选模型须仍声明异步消息工具，否则测不到目录裁剪），`--fresh-only` 只测外部新建与主 Agent 委派对照，省略时增加续跑和旧 Plan 恢复。只用本地 Responses 模拟端点，不使用真实凭据；验收失败退出非零并在报告明确标记 |
| `test-dsh-glm.ts` | 使用已配置 GLM Coding Plan 做 DSH Read 与原生 resume 实测，只操作私有临时目录；不连接飞书或控制 daemon |
| `test-external-temp-group.ts --chat-id oc_xxx [--owner ou_xxx] [--create]` | 在开启「对外共享」的应用上实测：初始成员只有本企业成员时，建群带 `external: true` 能否建出外部群（本企业成员在外部群里发 btw/fk/wt 依赖这一点，不成立就不要发版）。不加 `--create` 只读来源群并打印计划；加上后建一个「Lodestar 外部群实测（可解散）…」群，群主取来源群群主或 `--owner`，成员只有群主和机器人。建成外部群时机器人不能解散，须群主手动解散；建成内部群时尝试删除；建群后读不回群类型时判 INCONCLUSIVE 并保留群供核对，不判 FAIL、不删群。输出遮挡 ID（飞书拒绝原文经 `redactMemberIds`），不连接 daemon |
| `test-model-panel-live.ts` | 使用现有 daemon，在明确目标群验证分组、隐藏/显示、补录/删除、无效补录拒绝及真实回复；等待最终 footer 后检查模型/effort 与余额/额度，恢复原设置。`--routes-only` 可单测指定模型路由；不自行创建 Session 或控制 daemon |
| `postinstall.cjs` | 安装/更新时将 Codex 额外账号旧的共享插件链接迁为独立副本，并清理旧 `lodestar-files` 的三处受管副本；不读凭据或启动 Agent/daemon，迁移或清理失败退出非零。结束时打印下一步与从 0.24 及更早升级的迁移提示（再运行一次 `lodestar update --agents-only`、服务里的 `lodestar-daemon` 改为 `lodestar start`、旧命令对照），文本由导出的 `installMessage()` 生成，`require` 该脚本不执行迁移 |
| `test-generated-image-card.ts` | 向明确的测试群发送一张图片折叠测试卡，使用指定的已有图片；检查提示词、卡内图片及预览。不会调用生图模型、单发图片或启动 Session |
| `sync-security-deps.ts` | 同步普通安全依赖的发布版本声明，随后需用 Bun 同步锁文件；不锁定 Agent 版本 |
| `obfuscate-dist.mjs` | `bun run build` 的最后一步，原地改写 `dist/` 中 build 脚本声明的打包产物（字符串数组 + 标识符重命名，种子取包版本，同版本可复现）；`dist/` 里有其他 `.js` 或产物已混淆过时报错退出，不处理随包的 `.cjs`；不联网 |
| `check-installed-package.ts` | 在明确的 npm prefix 验收 tarball、自动安装的最新 Agent、命令链接及原生目录，使用私有临时目录，不连接飞书或模型 API。每次发布按 `agent-audit.ts` 和 `docs/release.md` 逐条复查 `AGENT_AUDIT_EXCEPTIONS`，只放行仍无可用修复的已批准公告，核对并清理不再需要的豁免 |
| `publish-verified-package.mjs` | 发布工作流专用：核对已验收 tarball 的完整性后发布到明确指定的 npm/GitHub Packages；等待 npm 平台异步校验，同版本续发只核对完全相同的远端包，不重复上传已接收的版本 |

`smoke-session.ts` 共用账号、持久状态加载和完成检查；`debug-client.ts` 共用注入请求。它们不作为独立命令运行。

- 真实 smoke 需要明确账号、目标群和副作用。自行创建 Session 的脚本要求目标群的 live daemon 已停止；停止 daemon 仍需当前消息单独授权。
- 探针必须显式指定目标，不使用硬编码群或 `test1` 默认值。凭据、成员和 debug context 不写进仓库。
- 复用 `src/feishu.ts`、`src/session.ts` 和 `src/paths.ts`，不复制生产 API、账号路由和状态路径。覆盖说明与实际 provider 一致。
- 模型回调探针走 debug socket 的 `/model-state` 与 `/model-action`（daemon 需显式设置 `LODESTAR_DEBUG_SOCKET=1`，默认不创建 socket）；显式 `chat_id` 必须匹配 debug context，动作还要绑定本应用的真实卡片和当前面板。它复用正常回调处理，不代表真实客户端手势已验证。测试记录写私有临时目录。
- npm lifecycle 不启动交互向导；首次向导由统一入口（`daemon-entry.ts`，即 `lodestar` / `lodestar start`）在 TTY 中触发。native binary 不可用时由启动路径明确报错。
- Agent 更新跟随 latest，不以构建时版本或预先通过兼容测试作为用户更新的门槛；测试发现不兼容时修复适配，不能改回旧版本策略。
- 修改后先运行相关单元测试。npm lifecycle、native 依赖、构建引用或跨平台入口有变动时运行 `bun run build`。真实 smoke 完成后报告发送内容和本地状态变化。
