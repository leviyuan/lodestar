# Agent 环境与脱敏

运行日志能写什么见根 `AGENTS.md`；本文件管传给 Agent 的环境，以及 Agent 看得到的文本。

## 环境与附件目录

- 后端 Agent 边界：各后端（含 Antigravity CLI）spawn 前必须经 `src/agent-env.ts` 清洗环境，删除 `LODESTAR_CONFIG*`、`LODESTAR_DATA_DIR`、`LODESTAR_RESTART_CONTINUE_CHAT_ID`、`FEISHU_*` 等宿主专有变量；`LODESTAR_` 前缀的变量只放行 `LODESTAR_AGENT_*`、`LODESTAR_DSH_*`、`LODESTAR_RELAY_*` 三类，`PATH`、`HOME` 等其他环境变量照常传给 Agent（Windows 环境变量名不区分大小写，规则按不区分大小写匹配，`feishu_app_secret` 同样删除；其他平台精确匹配）；不得注入 `LODESTAR_AGENT_SESSION`（受管上下文由 `LODESTAR_AGENT_ROLE/URL/CAPABILITY` 判定），清洗器对该键显式丢弃；宿主环境遗留的 `DSH_LODESTAR_AGENT_CONTEXT`（例如 daemon 从受管 DSH shell 启动）属于先前的任务，同样丢弃，DSH 的委派上下文只由 `dsh-runtime.ts` 按本次启动的 `LODESTAR_AGENT_URL/CAPABILITY` 注入。收件附件落 `src/attachments.ts` 的临时私有目录（0700），不得写入或指向状态目录；停机不删除（重启续接后会话历史仍引用这些路径），按年龄保留 7 天：启动时与每日清理，超期未变动的旧目录整体删除，本进程正在用的目录只删过期文件。已知限制：Agent 进程环境仍含指向数据目录的 `DSH_HOME`（`DATA_DIR/dsh`，`dsh-runtime.ts`）与备注 Codex 账号的 `CODEX_HOME`（`DATA_DIR/codex-accounts/<id>`，`codex-accounts.ts`），搬迁会破坏已有 DSH 会话与 Codex 登录，所以不搬；同 UID 的进程本就能读取数据目录与配置，环境清洗只避免主动泄露，不构成文件系统隔离。本机调试注入只在 `LODESTAR_DEBUG_SOCKET=1` 且 Bun 下启用，`debug-context.json` 不随普通运行写盘并在停机删除。

## 脱敏

- 本机通知响应与回调不回传 `chat_id`/操作者 `open_id`（只保留 `notify_id`、`message_id`、`project` 与按钮/回复），`feishu-notify` Skill 不写数据目录路径或状态文件名；Agent 侧错误回显（`/notify` 的 502/500 响应、卡片已发出但图片上传失败时 200 响应的 `image_errors`、结果查询里的 `reply.error`/`unknown_reason`）先经 `redactMemberIds`，再按 `/agents` 诊断同一口径（`src/agent-visible-text.ts`）脱敏，卡片上给点击人看的原文不变；`formatFeishuError` 只输出 code/message/log_id 等诊断字段。
- Agent 可见的 `/agents` 诊断（含 `/agents/relays/*` 返回的 `sources[].error`）只保留脱敏文本（邮箱、IM ID、绝对路径以及 URL 中的账号密码（`scheme://user:pass@` → `<credentials>@`，`tokenSourceErrorMessage` 同样去掉）替换为占位符；绝对路径按通用形式识别——POSIX、盘符 `C:\`/`C:/`、UNC、`file://`、`~/`——不误伤 `https://` 等 URL；一般的 `/` 紧跟在任何文字（含中文）的字母或数字后不算路径起点（`作者/模型`），常见根目录（`/Users/`、`/home/`、`/tmp/`、`/var/`、`/data/` 等）与 `~/` 只排除前面紧贴的 ASCII 字母数字、点与斜杠，紧贴中文的 `无法读取/Users/…` 仍脱敏；路径可含空格、括号与冒号，占位一直吞到换行或引号路径的右引号，遇到右括号（左括号不在路径里时）、ASCII `(`/`[` 或“冒号+空白”时，只有后面不再出现 `/`、`\` 才截止，宁可多删也不留路径片段；接口路径片段如 `（/v1/models …）` 同样按路径处理；飞书诊断在 ` log_id=` 处切开，log_id 保留）；`serializeRun` 不返回会话名。
