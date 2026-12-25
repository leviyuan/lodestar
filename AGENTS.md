# Lodestar 项目指引

Lodestar 是 Bun/TypeScript daemon：从飞书 WebSocket 接收消息，每个群对应一个 `Session`，通过 Codex app-server、Claude Agent SDK、DeepSeek Harness 或 Antigravity CLI 执行任务，以 Feishu Card Kit schema 2.0 展示结果。

维护说明以 `AGENTS.md` 为入口。Codex、Claude Code 订阅、reclaude、GLM、DeepSeek、OpenRouter、通用中转站（relay）、DeepSeek Harness 和 Antigravity CLI（`agy`）都是受支持能力；文档清理、缺少本机凭据或维护工具选择不构成删除后端的理由。

## 目录

| 路径 | 职责 | 修改前阅读 |
| --- | --- | --- |
| `cli.ts`、`daemon.ts` | 统一入口（分发在 `src/cli-main.ts`，首次配置与 PID guard 在 `src/daemon-entry.ts`）；WS、Session registry、Card action、本机通知 | 本文件 |
| `src/` | 会话、后端进程、账号、飞书 API、持久化、worktree | `src/AGENTS.md` |
| `src/cards/` | 卡片模板与展示文本 | `src/AGENTS.md`、`src/cards/AGENTS.md` |
| `scripts/` | 安装脚本、真实飞书探针和人工 smoke | `scripts/AGENTS.md` |
| `docs/` | 安装、群内用法、账号模型及后端说明 | `docs/AGENTS.md` |

## 开发规则

- 源码运行使用 `bun daemon.ts` 或 `bun run start`；`bun run build` 生成 Node.js 22.19+（22.x）或 24+ 的发布入口，最后由 `scripts/obfuscate-dist.mjs` 对这些打包产物做轻度混淆（同版本结果可复现）；发布包由 Node 运行，Bun 自动加载的 `.env` 行为不适用于 npm 入口。
- `config.ts` 在 import 时同步读取配置，缺失时报错。首次安装的延迟导入只放在 `src/daemon-entry.ts`（先判断配置再导入 daemon）与 `src/cli-main.ts`（各子命令按需导入），`cli.ts` 只调用分发器；安装向导在配置出现之前运行，它和它静态导入的模块都不得导入 `config.ts`，只有核对已有应用时在确认配置存在后动态导入；`--help`/`--version` 不读写配置与数据目录（`src/log.ts` 首次真正写日志时才建数据目录、迁移旧日志）。配置项校验失败抛 `ConfigError`（`src/config-error.ts`），其消息只含配置键和非敏感取值，不含路径与凭据；启动入口把该消息原样写到 stderr，其余启动失败仍只输出安全摘要。`[notify].bind` 只能是回环地址（`127.0.0.1`、`::1`、`localhost`），不支持远程访问。`[notify]` 端口（/notify 与 Agent API）在启动预热之前绑定：监听失败（端口被别的进程占用等）同样以 `ConfigError` 报出（只含绑定地址、端口与系统错误码），daemon 非零退出、由服务管理器重试；监听成功之前不恢复会话、不启动 Agent、不开放 WS 与调试入口，已连上的请求等路由接好再处理。
- 配置默认位于 `~/.config/lodestar/config.toml`，状态位于 `~/.local/share/lodestar/`。新增持久状态通过 `src/paths.ts` 定义，遵循 XDG 和 Windows 路径约定。数据目录与 PID 目录创建时使用 0700（只作用于新建目录，不改已有目录权限）；状态文件经 `state-store.ts` 原子写入（0600），`debug-context.json` 同样如此。
- 凭据、本机配置、聊天成员、debug context 和 `~/.codex`、`~/.claude` 内容不得写入跟踪文件。
- 运行日志只保留关键状态和故障摘要，禁止正常协议 payload、命令输出、代码 diff、请求/响应正文及逐步调试流水。日志不能包含用户、群、项目名称、账号备注、路径、可关联的聊天/消息/会话/任务 ID、人数或群数；不使用哈希或匿名编号替代身份。事件说明使用固定字面量，错误通过 `logError` 提取安全类别、错误码及 HTTP 状态，重复诊断通过 `logDiagnostic` 合并且不输出次数；不得直接记录上游 message/stack/stderr。用户侧错误反馈和恢复所需持久状态保留原始信息，不属于普通日志。
- 后端 Agent 边界：各后端（含 Antigravity CLI）spawn 前必须经 `src/agent-env.ts` 清洗环境，删除 `LODESTAR_CONFIG*`、`LODESTAR_DATA_DIR`、`LODESTAR_RESTART_CONTINUE_CHAT_ID`、`FEISHU_*` 等宿主专有变量；`LODESTAR_` 前缀的变量只放行 `LODESTAR_AGENT_*`、`LODESTAR_DSH_*`、`LODESTAR_RELAY_*` 三类，`PATH`、`HOME` 等其他环境变量照常传给 Agent（Windows 环境变量名不区分大小写，规则按不区分大小写匹配，`feishu_app_secret` 同样删除；其他平台精确匹配）；不得注入 `LODESTAR_AGENT_SESSION`（受管上下文由 `LODESTAR_AGENT_ROLE/URL/CAPABILITY` 判定），清洗器对该键显式丢弃；宿主环境遗留的 `DSH_LODESTAR_AGENT_CONTEXT`（例如 daemon 从受管 DSH shell 启动）属于先前的任务，同样丢弃，DSH 的委派上下文只由 `dsh-runtime.ts` 按本次启动的 `LODESTAR_AGENT_URL/CAPABILITY` 注入。收件附件落 `src/attachments.ts` 的临时私有目录（0700），不得写入或指向状态目录；停机不删除（重启续接后会话历史仍引用这些路径），按年龄保留 7 天：启动时与每日清理，超期未变动的旧目录整体删除，本进程正在用的目录只删过期文件。已知限制：Agent 进程环境仍含指向数据目录的 `DSH_HOME`（`DATA_DIR/dsh`，`dsh-runtime.ts`）与备注 Codex 账号的 `CODEX_HOME`（`DATA_DIR/codex-accounts/<id>`，`codex-accounts.ts`），搬迁会破坏已有 DSH 会话与 Codex 登录，所以不搬；同 UID 的进程本就能读取数据目录与配置，环境清洗只避免主动泄露，不构成文件系统隔离。本机调试注入只在 `LODESTAR_DEBUG_SOCKET=1` 且 Bun 下启用，`debug-context.json` 不随普通运行写盘并在停机删除。
- 本机通知响应与回调不回传 `chat_id`/操作者 `open_id`（只保留 `notify_id`、`message_id`、`project` 与按钮/回复），`feishu-notify` Skill 不写数据目录路径或状态文件名；Agent 侧错误回显（`/notify` 的 502/500 响应、卡片已发出但图片上传失败时 200 响应的 `image_errors`、结果查询里的 `reply.error`/`unknown_reason`）先经 `redactMemberIds`，再按 `/agents` 诊断同一口径（`src/agent-visible-text.ts`）脱敏，卡片上给点击人看的原文不变；`formatFeishuError` 只输出 code/message/log_id 等诊断字段。
- Agent 可见的 `/agents` 诊断（含 `/agents/relays/*` 返回的 `sources[].error`）只保留脱敏文本（邮箱、IM ID、绝对路径以及 URL 中的账号密码（`scheme://user:pass@` → `<credentials>@`，`tokenSourceErrorMessage` 同样去掉）替换为占位符；绝对路径按通用形式识别——POSIX、盘符 `C:\`/`C:/`、UNC、`file://`、`~/`——不误伤 `https://` 等 URL；一般的 `/` 紧跟在任何文字（含中文）的字母或数字后不算路径起点（`作者/模型`），常见根目录（`/Users/`、`/home/`、`/tmp/`、`/var/`、`/data/` 等）与 `~/` 只排除前面紧贴的 ASCII 字母数字、点与斜杠，紧贴中文的 `无法读取/Users/…` 仍脱敏；路径可含空格、括号与冒号，占位一直吞到换行或引号路径的右引号，遇到右括号（左括号不在路径里时）、ASCII `(`/`[` 或“冒号+空白”时，只有后面不再出现 `/`、`\` 才截止，宁可多删也不留路径片段；接口路径片段如 `（/v1/models …）` 同样按路径处理；飞书诊断在 ` log_id=` 处切开，log_id 保留）；`serializeRun` 不返回会话名。
- Codex 项目信任通过启动参数 `-c projects={ "<path>" = { trust_level = "trusted" } }` 逐次下发（`codexProjectTrustArgs`：Codex 按 `.` 切分 `-c` 键且不识别引号，路径只能作为内联表的 TOML 基本字符串键，正确转义反斜杠、引号与控制字符；Codex 把 `-c` 与 `config.toml` 深合并，用户自建的其他 projects 项照常生效），不得写入共享 `~/.codex/config.toml`；启动时只清理当前会话绑定对应的直接子目录 trust 项（`src/codex-config.ts`），保留用户自建的其他信任。永久删除群后清理会话映射/租约/活跃时间；`agent-runs` 正文保留 30 天（启动与每日清理），已清理 run 先记入 `pruned-artifacts.json` 再删正文并显示「已清理」（daemon 不重启时，每日清理后内存里的同一 run 也按「已清理」返回），快照保留；清理失败只记日志、下一轮重试，不阻断启动；清单只有不存在才视为空，读不出或格式不符时本轮跳过、不覆盖原清单。启动加载时过期 run 的正文缺失按已清理显示，其他正文读不出来的 run 照常登记、`status` 再报读取错误；快照文件本身损坏或格式不符仍报错。`lodestar version` 默认不输出运行目录，`--verbose` 才输出；出错信息同样如此（路径替换为 `<运行目录>`）。
- API、模型目录、额度、上传和进程启动失败必须记录并向调用方显示；缺失数据用 `MISS`，不能伪造成功或偷偷更换来源。仅允许对已知瞬态错误有限重试。Codex 自动选号成功时，其他账号的缓存过期、模型不支持、查询或认证失败等诊断仅保留在日志和主动查询面板，不单独推送警告；无法启动或继续任务的失败仍须明确提示。
- 保留已有改动。依赖变化用 Bun 同步 `bun.lock`，不手改锁文件。
- 禁止在 daemon 启动时检查、安装或更新 Agent，自动更新默认关闭。Antigravity CLI 由用户自行安装，agy 自己管理更新，Lodestar 不安装、不更新它。手动或显式开启的定期更新选择上游 `latest`，不等待 Lodestar 发版，不设置兼容版本白名单或旧版本上限。用户接受新版可能不兼容；发生不兼容时明确报错，由后续 Lodestar 更新适配，不能为规避适配而锁旧、降级、回退或恢复“先兼容验收才更新”的门槛。开发锁文件只记录测试依赖快照，不限制生产 Agent 更新。
- 工具卡片中的 shell 命令首行写 `# desc: <中文摘要>`，供 `src/cards/shell-command.ts` 提取标题。
- Card action `kind`、共享 `element_id`、群命令、持久化格式和 Token Source id 是协议。改名时同步分发、迁移与测试。

## 模块边界

- 一个群只有一个 Session 和一个当前主进程。Codex 使用 app-server JSON-RPC，Claude Code 及其第三方来源使用 Agent SDK streaming input，DSH 使用独立 Node 子进程和 Cordis stdio 桥接，Antigravity CLI 使用本机 `agy acp` 子进程（官方 ACP 服务，stdin/stdout 换行分隔的 JSON-RPC 2.0，一次输入一个 `session/prompt`）；不引入 tmux、JSONL 队列或旁路进程控制。
- 单聊（p2p）不对应项目：不建 Session、不写状态、不启动任何东西，任何消息只回只读面板（`p2p-panel.ts`），操作都留在群里；面板唯一的按钮是结尾的「刷新」，只按点击人重读这张面板，结果只用飞书 toast 提示、不写在卡上：约 2.5 秒内读完就随点击的回调应答换卡并弹「刷新完成」（卡片与提示一起出现），读得慢先弹「面板读取较慢，读完后自动更新」、读完后原地更新；原卡更新不了（消息太旧、已撤回等）就立即发一张新的；面板生成失败时原卡不动、原因弹错误提示（应答已发出时改发文字），整张超时原卡不动、另发文字说明（个别额度或主机读不到照常更新，该项为 MISS）。跨项目总览（读者看得到的全部活跃项目、全部账号额度、主机）只在单聊面板，群里的 `hi` 只显示本项目的状态、模型、实际账号及其额度。细节见 `src/AGENTS.md`。
- 启动、重启与恢复类状态卡/通知（`🚀 启动`、`🔁 重启`、`🔁 恢复上一会话`、`✅ 已就绪 / 已恢复` 等）在模型行后标注本次账号分配结果：`· 账号 Claude·默认`、`· 账号 Codex·备注`、`· 账号 GLM`、`· 账号 <中转站名>`；订阅池尚未选出时写 `账号 Claude·选号中` / `账号 Codex·选号中`，显式 `hi 备注`、`rs 备注` 在启动前就写该账号。冷启动第 1 个 turn 从 `Waiting...(0s)` 起同样标注，且「📥 收到 (N) 🚀」标题在 🚀 后写同一个账号（开卡时写计划中的分配，进程就绪后用实际分配的账号原地重绘该面板）；开始回答后及后续 turn 的 footer 仍固定为 `agent · 模型名/effort`。
- DSH 的 `deepseek-harness` 与 Claude 兼容的 `deepseek` 共用 DeepSeek 凭据和平台地址；`dsh-glm` 与 `glm` 共用 GLM Coding Plan 账号，前者通过原生 pi-ai 适配器接入。共享凭据只存一份，模型、effort 和可见性按 Agent 保留；旧配置冲突必须明确报错，任一 setup 入口均更新共享账号。运行时经更新器选择 latest，子进程需要 Node 22.19+（22.x）或 24+；`src/dsh-bridge.ts` 仅在该子进程加载。启动补丁按实际安装的 profile 判断是否已自带 ask-user 工具，避免重复注册；模型接入链需要的 credentials 服务保持启用，凭据仍只由环境变量注入。
- Agent 运行时更新（`agent-updates.ts`）：
  - 按 `[runtime.agent_auto_update]` 的 `codex`、`claude`、`dsh` 三个独立开关每 6 小时更新对应 Agent，首次检查也在 6 小时后；三项默认关闭，各自防止重叠执行，失败互不阻塞。旧布尔总开关按原值兼容转换并提示迁移，不与新表混用。
  - `lodestar update --agents-only` 在当前进程立即安装/更新。不带参数的 `lodestar update`（`update-run.ts`）先安装新版 Lodestar 包，再以子进程运行新装入口的 `--agents-only`，让新版自带的安装逻辑执行本次 Agent 更新。顶层 `lodestar --agents-only`（`src/cli-main.ts` 分发到 update）是跨版本协议：已发布的旧版 update 会这样调用新装入口，不能删除或改名；0.24 及更早的旧版调用的是自己已移除的入口，必然失败，靠 postinstall 与 `docs/configuration.md` 的迁移提示让用户再运行一次 `lodestar update --agents-only`。
  - 实际程序和 SDK 从独立版本目录加载；安装成功直接启用，新进程使用新版，已有进程保留其运行目录。更新成功后只保留当前与最近两个版本目录，并清理中断或取消安装遗留的 `.install-*` 临时目录与过期锁目录；仍被运行中进程使用的目录不删除，无法核对进程的平台跳过清理，清理问题不使更新失败。遗留临时目录须同时满足没有进程引用、安装时记录的安装器 PID 已确认退出才删除，没有 PID 记录的满 24 小时才删除。
  - npm 12 起默认不执行依赖的安装脚本。生成的安装清单用 `allowScripts` 写明放行的包（`agent-updates.ts` 的 `INSTALL_SCRIPTS`：只写包名、不锁版本，旧版 npm 忽略该字段），放行名单计入安装指纹；上游新增的未放行脚本由更新输出 `⚠️ … npm 跳过了…` 列出，不使更新失败，后续版本再补进名单。安装进程去掉环境里的 `npm_config_allow_scripts`（项目内安装见到它会直接报错）。`claude` 命令仍是占位脚本时（用户设置了 `ignore-scripts`，或旧版 Lodestar 在 npm 12 下装的目录），`agentBin` 改用平台包里的原生程序，不代用户执行被禁的脚本。`lodestar update` 的全局安装只在 npm 12 及以上加 `--allow-scripts`。
  - 锁目录以 `holder-<PID>-<令牌>` 文件标明持有者，连同持有者自己的进程启动标识在私有目录写好后一次改名发布，不会出现没有持有者的新锁；持有者已退出，或有正面证据表明其 PID 已被复用（该 PID 当前的启动标识与记录不同，标识与墙钟无关）才失效，证据不足或查询失败一律继续等待并退避重查；回收只把该持有者文件原子改名为自己的（改名前先写好自己的启动标识，接管后持有者文件与标识同时可见），同一把失效锁只有一个等待者成功，不挪走、不改回别人的锁；释放时先改名移出锁路径再删除；旧版留下的无持有者锁目录超过 30 秒才回收，且只删空目录。`.stale-lock-*` 不经进程核对直接清扫。
  - Windows 不覆盖或删除使用中的 EXE/DLL；安装取消按精确 PID 终止安装器进程树，未确认退出不得清理其临时目录。文件占用有限重试，最终错误必须显示。
  - 安装或查询失败只记录更新日志并向手动更新调用方返回失败，不修改当前安装记录，不影响已有安装的启动和 `lodestar version`；已开启自动更新的 Agent 在下一个 6 小时周期再试。旧状态中的更新错误不参与启动判断或版本展示。首次未安装、安装损坏或旧版已清掉选择记录时按实际安装状态报错，不扫描目录猜测版本。
  - 自动更新 Agent 不重启 daemon；daemon 停机在 15 秒期限内等待进行中的更新结算。
- 飞书与 Lark 是两套独立的开放平台云。`[feishu].domain` 缺省为飞书（`open.feishu.cn`，与历史行为逐字节一致），`lark` 切换 `open.larksuite.com`，也可填 https 源站；REST 基址、Card Kit、云空间、SDK `Client` 和 `WSClient` 全部经 `feishu-endpoint.ts` 与 `feishu.sdkDomain()` 解析，不得再硬编码 `open.feishu.cn`。安装向导扫码时由确认人的账号决定区域；手动填写时先探测所选区域，失败后才尝试另一侧，保证可用的飞书应用不会被切走。
- 飞书应用由安装向导扫码建好或补齐（`feishu-app-setup.ts`）。需要的权限、事件和回调以 `FEISHU_APP_NEEDS` 为唯一清单，新增时同步手动步骤，并在用户文档说明已有应用运行 `lodestar setup` 补齐。拿到凭据不等于配置已经生效：扫码后必须查询已上线的权限、事件和回调，没生效的如实列出。实现约束见 `src/AGENTS.md`。
- Token Source 统一管理账号、凭据、模型目录、启动环境和额度。内置来源通过 factory 注册（`token-source-builtins.ts`）；模型与 Agent 身份动态读取来源目录，沿用目录声明的 effort；来源禁用或刷新失败显示 `MISS`。
  - Claude Code 订阅（`claude-sub`）独立复用本机原生登录态，可与第三方来源共存。
  - reclaude（来源 id 与类型均为 `reclaude`，Agent 为 Claude Code）是第三方 Claude Code 启动器：登录态、组织绑定和网络路由归 reclaude 管理，Lodestar 只经它启动 Claude Code，不读取、不保存其凭据。PATH 或 `~/.local/bin` 中找到 `reclaude` 命令（或 `[token_source.reclaude].bin` 指定）即自动启用，`enabled = false` 关闭；`org` 固定组织，省略时跟随 `reclaude org use` 的当前组织。进程以 `reclaude --org <组织 ID> cli <Claude Code 参数>` 启动。reclaude 的会话记录保存在各组织自己的绑定目录，与其他 Claude 来源共用的原生目录相互独立：`rs` 只列当前来源的目录，跨目录续接明确报错，不交给原生报找不到会话。细节见 `src/AGENTS.md`。
  - Antigravity CLI（来源 id、类型与 Agent 均为 `agy`）：Lodestar 只调用本机安装的 agy，登录（OAuth）或 API Key 由用户在 agy 里自行配置，Lodestar 不读取、不写入、不注入其凭据或设置。`[token_source.agy].bin` 指定、PATH 或官方默认安装目录（`~/.local/bin/agy`，Windows `%LOCALAPPDATA%\agy\bin\agy.exe`）找到命令即自动启用，`enabled = false` 关闭；模型目录来自 `agy models`；额度来自只读的 `agy -p /usage --output-format json`（按模型组给出 5h 与周窗口，不启动回合、不耗额度）与 `agy -p /credits`（G1 积分，免费账号没有、不显示）。细节见 `src/AGENTS.md`。
  - 通用中转站按 `[relay.<site_id>]` 配置，由 `token-source-relay.ts` 生成来源（id `relay:<site_id>:<agent>`）：`anthropic` 类型只提供 Claude Code，`openai` 类型同时生成 Codex 与 DeepSeek Harness 两个来源。站点只保存 API Key、地址、协议类型和可选余额脚本，不绑定具体厂商。旧 `packy`、`packy-secondary`、`packy-codex` 来源与其配置已移除，残留在配置里的这些节不再读取，也不阻断启动。
- MD 首页与模型目录：
  - 首页按 Claude Code、Codex、DeepSeek Harness、Antigravity CLI 分组，底层 Agent id 仍为 `claude`、`codex`、`dsh`、`agy`；reclaude 列在 Claude Code 组；各组的中转站站点收在一行「中转站」下，点开后再选站点。两个 DeepSeek 来源都显示为 DeepSeek。
  - 模型行右侧窄按钮用单字（选、显、隐、删），补录模型、显示模型、返回和翻页等宽按钮保留完整文案；模型行之间加分隔线，文字和按钮垂直居中。只有一个 effort 档位（含原生 default）时直接应用，多个档位才进入选择。
  - OpenRouter 默认从账号目录按腾讯 Hy、Gemini Flash、Meta Muse Spark、MiMo Pro、字节 Seed Turbo、美团 LongCat 六个家族筛选最新数字版本；Hy 沿用 preview 候选，同版本优先正式版；其他家族不自动纳入 preview，均排除 free、thinking、Flash Lite、ultraspeed 等变体。不猜测目录外 ID；默认精选随每 5 分钟目录刷新，显隐增量保存为 `shown_models` 与 `hidden_models`，自动精选项隐藏同时记录 `family:` 家族键与当前 ID，显式旧版仍按 ID 管理；已有 `models` 固定列表（含空串）、`model` 和 `custom_models` 保持显式配置，不自动切换运行模型。
  - 中转站模型目录读取站点 `/v1/models`，并追加配置中 `models`、`custom_models` 列出的 ID；不做厂商精选，MD 不提供显隐与补录。其他来源默认展示接口列表。
  - 接口项用隐藏/显示，列表外记录用补录/删除；除中转站外所有来源支持 `custom_models`，补录后可选请求档位并直接使用，不能因目录未收录而清空 effort 或禁止选择。隐藏不改运行模型，删除补录项须保护正在选用的会话并清理悬空配置。
  - Codex API 来源（中转站的 Codex 视图）不参与订阅登录、自动选号或订阅额度查询。
- 缓存与刷新节奏：
  - footer 固定为 `agent · 模型名/effort`。`md` 首页、额度与身份面板等普通交互只读缓存；用户手动点开账号模型列表可立即按需刷新，翻页与显隐重绘复用快照。
  - Codex 订阅模型目录和额度的主动轮询均为每 2 小时，主动失败重试不早于该间隔。同账号存在运行中的原生 Codex 进程时，额度优先复用其连接，每分钟兜底并在额度通知及回合结束时及时回读；同账号并发合并，原生通知仅作刷新信号，不直接写额度；运行连接失败不隐式退回冷启动。手动目录查询和常驻 Codex 自身刷新属于允许额外消耗的被动刷新，不受主动周期限制。
  - 其他来源按模型目录每 5 分钟、额度每 60 秒刷新，启动首次预热可等待。reclaude 例外：额度随每次目录刷新（每 5 分钟及手动刷新模型列表）与目录一并读取，不按 60 秒单独查询。Antigravity CLI 例外：每次读额度都要起一个 agy 进程（实测约 7 秒、200 MB），后台每 5 分钟读一次（失败重试同样不早于 5 分钟），另在 agy 回复 footer 生成时补读一次（60 秒内至多一次，不等结果，footer 只读缓存）。
  - 用户任务首次启动或真实耗尽换号在没有可选缓存时允许一次按需额度回读，已观测的真实重置时间到达时可按账号和时间去重确认一次（重置时间只有秒级精度，确认放在到点后 5 秒），这次确认遇瞬态网络失败（认证失败、真实限频不算）时按 1、2、4、5 分钟冷却再确认，成功一次即止、同一重置时间最多再读 4 次；每分钟等待只读缓存，不能以兜底唤醒时间触发冷查询。额度按账号和平台共享缓存及并发请求。
  - Codex 额度查询的瞬态连接错误先在同一共享请求内最多尝试 3 次（间隔 1s、4s），真实限频与认证失败不立即重试；主动查询最终失败后不早于对应正常间隔重试；运行连接的被动额度刷新沿用共享失败冷却，两者均遵守上游更长 Retry-After。所有来源的 Retry-After（含中转站余额脚本的 `retryAfterMs`）最长按 1 天计：超过 2^31−1 ms 的定时器在 Node 与 Bun 上 1 ms 就触发。
  - 回复 footer 最终刷新失败可按原格式直接展示同账号成功缓存，不加缓存或刷新失败标注，无缓存或认证失败仍 MISS；主动额度面板同样只读缓存，诊断保留在后台日志和账号状态。
- 额度展示与 Codex 选号：
  - 窗口额度保留原紧凑倒计时格式 `4.1h·7%·[6.9d·17%]`，reclaude 与 Claude 订阅窗口格式相同；Antigravity 同组模型共用额度，footer 只取当前模型所在模型组的 5h 与周窗口（认不出所在组为 MISS，不拿别组充数），有 G1 积分时追加 `积分 N`；Codex 有消费积分时追加 `积分 62.5k`，积分未知显示 MISS、确认没有则省略；订阅窗口耗尽且没有积分才判定额度用光。余额显示 `余额 $…` / `余额 ¥…`。
  - Codex 只展示接口实际返回的窗口，成功响应未返回短窗时不补造 5h、满额或重置时间；查询失败和已返回窗口缺值仍保留错误或 MISS。
  - 仅剩积分的账号排在有订阅余量的账号后，按积分余额降序。Plus 未返回短窗时按实际周额度评分，可参与 Ultra 自动选择，无需消费积分；返回短窗的 Plus 仍需本计量桶可用积分才能参与 Ultra，无积分排除、积分未知显示 MISS。有积分的 Pro 不受 Ultra 的 0.5 份周余量门槛限制。
  - 不据积分绕过模型权限或强制计费来源；`ordinaryUsageAllowed=false` 与 `rate_limit_reached` 仅表示套餐内额度不可用，有本计量桶积分时仍可选；工作区积分/用量限制、消费限制和真实请求耗尽仍有效。
  - OpenRouter 用 `/credits` 查账户余额，以实际响应判断权限。中转站余额只来自可选 `balance_script`，同一站点的各 Agent 视图合并为一个余额账号（单聊面板只列一次）；未配置脚本时不适用，脚本失败显示 MISS。
- Lodestar Agent 不支持调用 Claude 订阅，遵守 Claude 用户协议；中转站等第三方来源的 Claude 模型仍可调用。reclaude 运行在订阅登录上，与 Claude 订阅一样排除。身份目录与新建/续跑入口仅按来源 ID 与类型排除 Claude 订阅与 reclaude，不按模型名称或显示名限制。此限制只作用于 Lodestar Agent，不影响主会话的 Claude 订阅/reclaude 能力或原生委派工具。
- `AgentService` 的委派进程与主会话共用启动入口。主 Agent、委派 Agent 和原生子 Agent 均可继续派工，不设置 Lodestar 委派层数上限，保留原生委派工具；独立服务/软件的项目调用不提供提问或回答接口，新建和续跑均须自主执行、验证直至完整完成目标，不能以索取输入、计划或部分工作结束；真实阻断和故障须如实报告；后续委派继承项目、对话 ID（`chat_id`）和交互约定，并纳入父任务的取消树。会话委派与 `--project` 项目调用都只返回结果和本地文件路径，由调用方处理交付；不注入主会话交付提示词，不执行结果中的交付标记，新建与续跑一致。具体生命周期约束见 `src/AGENTS.md`。
- Agent 执行任务中的调用必须绑定会话，不得通过 `--project`、清除环境或借用项目凭据脱离会话；独立服务/软件调用必须显式 `--project`。项目调用默认不建卡（结果只回调用方），需要群内可见时由调用方显式请求：CLI `--card`、HTTP `display: "card"`；会话委派始终使用自己的卡片，`display: "silent"` 对会话调用报错。对话 ID（`chat_id`）标识调用绑定对象；原生 `session_id` 是后端会话唯一 ID，与对话 ID 不同，`run_id` 仅标识一次调用。恢复限同一项目、同一对话 ID，允许会话/项目两种绑定之间续跑；未知归属、跨项目和跨对话 ID 均报错。会话委派与项目调用均不设置本地并发或任务数量上限，上游限制与启动失败按实际错误报告。
- `managed-skills.ts` 同源生成 Codex/Claude standalone Skill 和 Claude 本地插件。GLM/DeepSeek 通过插件加载 Skill，不为此重新引入 user settings 和凭据。Antigravity CLI 读取 `~/.gemini/config/skills/<name>/SKILL.md`（实测不读 `~/.claude/skills`），只在 agy 已建立 `~/.gemini/config` 时同步，不为没装 agy 的用户建目录；不写跨工具共用的 `~/.agents/skills`（Codex 等会读到重复的 Skill）。
- 同 provider/source 调用 `setModelSettings`；Claude 后续 turn 生效，Codex 持久设置在重启后生效，Antigravity 经 ACP `session/set_model` 生效（空闲时立即下发；执行中选 `agy models` 目录里的模型立即保存、下一轮之前下发，补录模型在本轮结束后下发、agy 确认后才保存选择；不换进程）。跨 provider/source 只在空闲时换进程，resume id 按 provider 隔离。
- 保留 Claude 的原生 resume/fork、提问、project profile、MCP/Skill、主动压缩和 SDK 后台任务；保留 Codex 的权限、提问、plan/goal、compaction、usage 和 collab 事件。Antigravity CLI 经 ACP 支持回合中追加（再发一个 `session/prompt` 即 steer）、交互提问（`elicitation/create` 转为 AskUserQuestion 卡）、图片输入、上下文占用（`usage_update`）、`session/cancel` 打断与项目 `.mcp.json`；步骤清单（`update_steps`）转成与 Codex 计划相同的实时计划面板（另有跳过、失败两种状态）；转入后台的命令作为任务卡的后台进程（⏳）跟踪并计入 `hi`/`bl`，定时任务（`schedule`）登记后收尾，子 Agent 显示为 🤖；常驻命令结束或常驻 cron 触发后 agy 自行唤醒的输出另开唤醒卡承载（没有原生结束信号，按静默期结束）；agy 自有工具（定时、后台任务、子 Agent 管理、发消息、工作流、产物等）按中文展示；它本身没有分叉/回退（无头模式拒绝 `/fork`、`/rewind`，ACP 没有 fork 能力）：`fk`/`bk` 说明这一原因后不执行；`rs` 经 `agy acp` 列出同目录会话后在本群就地续接，拒绝别的群正在使用的会话；`cm` 在同一 ACP 会话里发送 `/compact`。共享接口须表达后端差异。
- Claude 原生安全分类器拦截（SDK `model_refusal_fallback` / `model_refusal_no_fallback`）必须在群里另发独立提醒卡，写明原模型、降级模型与类别，不能当未知事件丢弃；会话级降级后 footer 显示实际在答的模型，`md` 重选原模型必须真正切回。实现约束见 `src/AGENTS.md`。
- `cardkit.ts` 独占生产卡的队列、sequence、TTL 重开、元素计数和写入失败状态。正文按完整 block 插入静态元素，footer 用 replace；模板和 Session 不直调 Card Kit HTTP。
- 飞书群解散事件 `im.chat.disbanded_v1` 必须注册（处理在 `chat-disband.ts`，daemon 只接线）：收到后停止该群的 Session（`announce: false`；群已不存在，走 `chatGone`：不收尾卡片、不发文字提示、不等在途的卡片写入，只做本地清理，免得每次输出失败都等满一分钟恢复窗口）、`dispose`、从 registry 删除并刷新 alive marker；群名绑定确实指向该群时才 `clearSessionConversationState(sessionName, chatId)`（它按群名无条件清理，所以 stop 结束后才挑名字、每个名字清理前再核对一次，stop 期间同名群改走的绑定不清），否则只清该群自己的活跃时间、租约和群名缓存（`forgetChatState`），同名的另一个群不受影响；项目目录和云空间文件不删除。应用需在开放平台订阅该事件。
- 群名绑定（`bindSessionToChat`）不跟着最近发言的群走（`chat-binding.ts`，daemon 只接线）：群消息在建 Session、记活跃时间和执行任何命令之前经 `chatBinding.admit`。消息所在群与已保存的绑定群不同时，别的群有该会话名的运行中会话即视为原群仍活，否则实时 `feishu.readBoundChat`（`im.chat.get` 加一条 `chatMembers.get` 确认机器人在群里，单聊面板同款查询窗口）；原群仍在、规范化群名相同、机器人仍在群里就不改绑、不执行本条、不建 Session，在本群说明冲突与处理办法；232006/232009/232011、解散状态、已改名或还没有绑定才改绑，读取失败同样拒绝；只在绑定将要改变时读，提交前核对绑定没被别的群改走。群命令 `bind` 显式接管：别的群仍有该会话名的运行中会话时拒绝（先在那里 `kill`），btw/fk 为别的群登记的临时群名不能接管；在原群的 actor 里提交并退役原群已停止的 Session，给原群留一句说明。提示不带 chat_id 或成员 ID，WT 与临时群按各自的会话名同样适用。
- `workspace.ts` 统一按实际工作目录（含软链接归一化）解析目录配置；BTW/FK 与来源共享目录，WT 是独立目录。项目工具/MCP 配置按目录共享。模型/账号仅创建临时会话时继承快照，后续各会话独立。配置别名冲突必须报错。
- 自动 BTW（群命令 `btw on` / `btw off`）按群保存，默认关闭。打开后群里的每条普通消息各开一个 BTW 群处理，需求原文是新群的第一条消息；命令和对 Agent 提问的回答仍在本群。群名备注由本群来源里最便宜的模型以最低推理强度生成，最多 5 个字；不得写死某个模型，也不得换来源，来源里认不出便宜的模型才用本群当前模型。起不出备注时用时间后缀开群并说明原因。
- `worktree.ts` 管理 `work/*` 分支和同级 `<project>[name]` 工作区。
- 文件交付（`[[send: /abs/path]]`）：
  - 按每个文件的实际大小自动选择交付方式：不超过 30 MB（30 × 1024 × 1024 字节）走聊天附件（其中图片不超过 10 MB 走飞书图片接口 `/im/v1/images`，超过 10 MB、不超过 30 MB 改走文件接口 `/im/v1/files`，避免超出图片接口 10 MB 限制），超过 30 MB 则上传云空间，同轮可混合。没有 `files` 命令或工作目录开关。不按轮次或进程固定交付模式，不追加提示词或重启进程。
  - 不交付 Lodestar 配置文件（`CONFIG_FILE`，含 `LODESTAR_CONFIG` 指定的文件）：按目标文件比较（软链接按指向的文件，硬链接、大小写不同的写法也算），群里提示 `❌ 不交付 Lodestar 配置文件（含飞书与中转站密钥）`。只防误发、不是安全边界（Agent 有 shell，本就能读取并打印配置），数据目录、daemon 日志等其他路径照常交付。
  - 主 Agent 使用统一的飞书通道插件提示词，保留附件读取、文件交付标记、提问、手机通知标签、shell 摘要和无需额外处理飞书事务六项约定；提问约定（需要澄清时用提问工具向用户提问）按后端写明各自的工具名（Claude Code `AskUserQuestion`、Codex `request_user_input`、DSH `ask_user_question`、Antigravity CLI `ask_question`），其余五项各后端及两种交付方式共用同一份中文原文（Antigravity CLI 经 ACP 的 `_meta.antigravity.systemPrompt.append` 追加到系统提示，新建与续接会话都带上）。执行中追加的消息送给 Agent 时，末尾另附一句提示（是提问就先回答并输出通知标签，不留到最后总结），各后端共用同一句，斜杠命令不附。大小分流由交付层执行，不注入提示词；文件交付不提供独立 Skill。
  - `group-file-delivery.ts` 按项目主群 chat_id 持久绑定唯一云空间目录，首次交付大文件时创建，目录名与主群实时群名一致，跨轮次和重启复用；WT 群与 BTW/FK 临时群一律进主群目录，临时群自己不建目录，解析不到主群时明确报错。不同主群之间不能混用目录，失效绑定不得自动重建空目录。忽略旧 v1/v2 的群和工作目录开关，保留已有文件夹绑定、管理者及远端文件。
  - 云空间卡只列本轮云空间文件，管理按钮打开本群全部历史云空间交付文件的原生飞书目录；交付发起人获 full_access、群获 view，不转移所有权或开放公网分享。超过 20 MB 经原生分片上传为单文件。仅在飞书明确返回单文件过大（1061043）且整文件尚未创建时改为分包。目标 900 MB，原件不大于该值或第一包仍超限且未创建任何包时使用 20 MB。普通单卷 ZIP 尽量无损拆成独立压缩包，其余按 `.001` / `.002` 分卷。分卷或超出云盘预览范围的视频另用 FFmpeg 生成手机预览，原件保留。每份文件均关闭链接分享，失败不切换通道。回复原交付卡发 `合并分卷 [序号]` 可按本群回执在本机还原并重新上传，不删除原卷、不增授权限。
  - 聊天附件与云空间文件、生图一样归本轮：收尾等在途的上传与发送落定，footer 的 📎 只计实际发到群里的；`stop`、`kill`、`restart`、daemon 停机和群解散经会话交付集合取消在途上传，取消信号一路传进上传请求、`withFeishuRetry`/`FeishuRecoveryWindow` 的重试等待与发送环节，已发出的不撤回。取消了聊天附件时群里说一次 `🛑 已取消未完成的文件上传，已上传文件保留（未发出：…）`，云空间文件另见交付卡；`stop` 在没有进行中 turn 时的兜底提示与它共用同一次，不重复。收尾等待沿用上传自身的超时与重试窗口，不另设上限。
  - 原附件/图片通道保留，旧聊天附件不删除、不自动迁移。记录由 `paths.ts` 定义，远端文件不自动清理，模板不读取文件。
- Codex 生图超过 30 MB 时自动转云空间交付；超过 10 MB、不超过 30 MB 时改走文件消息单独发送；不超过 10 MB 的图片与提示词默认放在同一个折叠面板，提示词包含完成事件补回的内容，不在折叠标题中展开。图片成功嵌入后不再单发；无法嵌入时按用户要求单独发图。关闭或换卡前等待所属图片上传和写入完成。
- 单聊面板的账号额度展示全部已配置账号，一账号一块（首行账号名，每个窗口一行，如 `5h　▰▰▱▱▱▱ 34%　4.1h`；总周额度 `周` 固定排在最后，模型专属周额度只写模型名 `Fable`、`Opus`，不再重复「周」字）；DeepSeek、GLM 不按 Agent 重复展示；Antigravity 每个模型组的每个窗口各占一行（`Gemini 周`、`Claude/GPT 5h`、`Claude/GPT 周`，组按接口顺序、组内 5h 在前；已用百分比取 100 减 agy 自己显示的剩余百分比，两边相加恰为 100%；还没开始计时的窗口（agy 报告满额且重置时间为 1970-01-01）显示「未开始」，不估算重置时间——实测窗口在首次使用时才开始计时，重置为首次使用加 5 小时/7 天）。群里 `hi` 只显示本项目进程实际使用的那一个账号的额度。Codex 只显示主额度，不显示 Spark/gpt-reserve；Codex 账号可用的重置卡次数来自 `account/rateLimits/read` 的 `rateLimitResetCredits.availableCount`，写作 `重置卡 N`，这不是飞书换卡计数，也不加入回复 footer。GLM 月工具只显示百分比，无底部说明。
- Claude 订阅账号的额度明细显示到登录最早可能结束的剩余时间（`凭据剩余 23.2d`；单聊面板跟在账号名后，群里 `hi` 为额度面板首行），只来自原生 `claude auth status --json` 的 `loginExpiresAt`，不读取钥匙串、凭据文件或令牌，也不改用其他来源；按原生口径取最晚到期前 3 天为最早结束，倒计时格式同距重置，显示不超过 7.0d 橙色，显示为小时或分钟（`凭据剩余 21.6h`）或已过最早结束（`凭据可能已到期`）红色；缺失或原生输出无法识别为 `凭据 MISS`，额度查询失败时不显示，不加入回复 footer。实现约束见 `src/AGENTS.md`。
- 群里 `hi` 的状态行与 `bl` 在会话状态后追加仍在运行的子 Agent 与后台进程数，单聊面板的活跃项目把它写在项目名下面的单独一行并接着写运行时长，实际账号与当前模型写在同一行；写法同运行任务卡预览：子 Agent 用 🤖、后台进程用 ⏳，紧接数量（`🤖2·⏳1`，0 省略），使主线程空闲但后台仍在工作的会话不再只显示「空闲」；后台进程优先取后端实时集合（Claude SDK 电平、Codex 后台终端），读取失败显示 `⏳MISS`，不当作 0。实现约束见 `src/AGENTS.md`。
- 单聊面板的活跃项目按主项目归并：`名*…` 临时群与 `名[…]` WT 群的会话不单独算项目，各在项目下占一行，账号、模型与项目自己的会话相同时省略。标题写 `N 个项目 · M 个 Agent 运行中`，M 为每个会话一个加上正在运行的子 Agent。主机区写工作目录所在磁盘的 `占用 80% · 剩余 15G`，服务列表默认折叠。布局见 `src/cards/AGENTS.md`。
- `codex-reset [备注]` 显式使用一次账号重置卡；省略备注只取当前运行账号，账号未知时要求指定。调用原生 `account/rateLimitResetCredit/consume`，同一消息及其网络重试复用幂等标识；按四种原生 outcome 展示结果，之后重新读额度，不能推算卡数或掩盖已扣卡后的刷新/关闭失败。

## 运行中的 daemon

- 启动的第一次 await（绑定 `[notify]` 端口）前加载恢复名单；开放 WS/调试入口前，按群把恢复任务排入消息与卡片共用的 actor。停机先关闭入口并排空已接收命令，再冻结恢复名单；停止进程时的生命周期回调不得覆盖该名单。停机开头的同步步骤各自隔离失败（`daemon.shutdown.step_failed`），不能经未捕获异常处理器重入停机。恢复失败保留恢复意图和错误，普通消息不得隐式新建会话。恢复不算失败的例外：续接原会话的 Codex 进程在等全部账号额度时，普通消息如实提示“正在等待 Codex 额度恢复”并交给该进程排队，额度恢复、原会话续接后处理；自动续接仍要等恢复完成且空闲，此时不发续接也不报失败，群里提示“重启后未自动续接”、额度恢复后在本群发消息即可继续。
- 接收时已晚到超过 30 秒的消息应丢弃，避免用户重发后重复执行；排队耗时不参与该判断。这是明确的产品规则。
- WebSocket 恢复必须彻底关闭旧 client 并创建新的 `WSClient`，该方式已在实际环境反复验证；不能仅凭 SDK 显示 connected 就取消完整重建。SDK 的 `close()` 取消不了进行中的建连，因此被替换的 client 由 `ws-retire.ts` 退役：立即关闭，约 10 分钟内每 30 秒再关一次，其自身生命周期回调触发时也立即再关。退役 client 不驱动重建或自愈；它仍送达的事件照常处理（消息处理已去重），不丢弃，但只有当前 client 送达的事件才算“事件通道存活”的证据。`onError`、状态看门狗直接重建时若顶替了已排期的重建，继承它欠下的“重建后无事件则再重建”校验。
- 修改代码不授权 stop、restart、reload、切换服务或接管。只有当前用户消息明确要求对应操作时才能执行；授权不跨消息、中断恢复或上下文压缩继承。
- “测试”“预览”“发张卡看看”不授权停止、重启、shadow、并行启动 daemon 或改 service 指向。不能无扰验证时说明影响，等待明确许可。
- 重启前只读确认实际 unit，比较 `systemctl --user show <unit> -p ActiveEnterTimestamp` 与源码 mtime。运行代码不落后则不重启，不用 commit 时间代替启动时间。
- 终止进程前列出 PID 和完整命令，只操作精确 PID 或 unit；禁止 `pkill -f`、`killall` 和宽泛 systemd、Docker、tmux 目标。
- restart 会终止当前对话宿主。命令只执行一次重启，不在同一命令中 sleep 后验证；恢复后用新 PID、启动时间和 journal 核实。同一用户消息最多重启一次。
- 常驻进程交给 user systemd；不使用裸 `&`、`nohup` 或临时工具 session 代替服务管理。

## 验证与发布

- Agent 功能的真实调用、续跑和 smoke 测试默认选 GLM Flash；每次先查询实时身份目录，选择 `ready` 项并沿用目录默认 effort。用户明确指定其他模型时按该次要求；GLM Flash 不可用时报告问题，不自动换模型。
- 源码变更运行 `bun run typecheck` 和 `bun test`。构建入口、CLI、依赖或发布路径变更再运行 `bun run build`。
- 共享 Session、Card Kit、飞书协议和持久状态变更最终跑全量测试。双后端接口变更覆盖 Codex、Claude、provider/source 切换和共享卡片。
- CI 的 Windows 任务（`.github/workflows/ci.yml` 中列出的测试文件）里，不要用 `expect(promise).rejects` / `.resolves` 去等一个已经挂在定时器上的 promise：Windows 上 Bun 会在其中满 CPU 空转、定时器不再触发，测试进程卡到任务超时，也不会报单个用例超时。先 `await promise.then(() => undefined, error => error)` 取结果再断言。
- 真实飞书、Agent 登录、Card action、建群/解散和 worktree smoke 需要明确目标群、账号及副作用；涉及 live daemon 仍按上节授权。
- 发布前通过 `bun test` 与 `bun run build`。未指定 minor/major 时只升 patch；同一版本发布 npm 和 GitHub Packages，推送 `main` 和 tag，创建 GitHub Release。发布只经 GitHub Actions 的 `发布版本` 工作流（本机无仓库令牌，不要本地 `npm publish`），完整步骤与常见坑见 `docs/release.md`。
- `mathjax-full` 随包附带修复后的传递依赖。发布前实际安装 tarball 并运行 `npm audit --omit=dev`，不能只检查源码目录的 overrides 和 Bun 锁文件。Agent 运行目录审计只允许经用户同意、带到期日、上游确无修复版本的单条临时豁免（`scripts/agent-audit.ts`，规则见 `docs/release.md`），不得放宽为整类或整个 Agent 跳过审计。
- Agent 包仅为开发和类型测试依赖，发布运行时由自动更新器安装。DSH 根据每次获取的 latest 递归解析同版本包族，安装快照中的精确版本用于避免包族混装，不构成兼容限制。普通安全依赖用 `bun scripts/sync-security-deps.ts` 同步，Agent 运行目录也应用这些安全修复。tarball 验收实际安装 Agent 并查询原生目录，不断言其版本等于 Lodestar 构建时版本。
- 没有 `gh` 时使用 GitHub REST，临时认证文件用后删除。GitHub Release 标题与正文使用中文（群命令、配置键与模型名保留原文），没有整段英文；正文保持早期简洁风格（普通版本 2～4 条、百余字即可），只面向用户写可感知的功能、修复与必要的升级注意（及安全审计临时豁免），正文首行不重复标题，不写内部函数名/源文件路径/常量/状态文件名，不写背景铺垫长句，不写验证结果、测试数量、单测列表、代码审查或 CI 流水。
