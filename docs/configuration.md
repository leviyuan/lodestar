# 安装与配置

[返回首页](../README.md) · [模型与账号](models.md)

## 安装与运行

支持 Windows、macOS 和 Linux，需要 Node.js 22.19+（22.x）或 Node 24+。Bun 用于源码开发和构建；发布包由 Node 运行。

git 不是必需的：没装时照常启动和使用，只有 `wt`（[独立工作区](usage.md#独立工作区)）用不了，启动提示和 `hi` 里会有一行提醒。装好 git 后重启 Lodestar 即可使用 `wt`。

DeepSeek Harness 子进程沿用同一 Node 要求（22.19+ 或 24+）；可通过其账号配置的 `bin` 指定 Node 可执行文件。源码用 Bun 运行时 Bun 会自动加载 `.env`/`.env.local`，npm 安装的 Node 入口不会自动加载，请通过 systemd、launchd 或 shell 显式设置环境变量。

```bash
npm i -g @leviyuan/lodestar
lodestar
```

npm 12 起默认不执行依赖包的安装脚本，装完会提示 `@leviyuan/lodestar` 和 `protobufjs` 的脚本被拦截。这不影响使用：Lodestar 的安装脚本只清理旧版残留并打印升级提示，清理在 daemon 启动和使用账号时也会做。想让它执行，安装时加 `--allow-scripts=@leviyuan/lodestar,protobufjs`；`lodestar update` 会自动加上。

向导会配置 Claude Code、可选的 GLM API key、项目目录和飞书应用，并启动 daemon；也可以同时配置 Codex 登录。GLM Key 不是安装必填项，Codex 订阅也不依赖它；跳过 Codex 的话，以后在群里发 `codex-login` 会自动安装并登录。飞书应用在弹出的浏览器页面里确认一次就能建好，见[飞书应用](#飞书应用)。

填写 GLM Key 后，向导先验证凭据和模型目录，通过后才写入配置；失败会显示原因并保留已有配置，可重新输入或直接回车跳过。安装完成后可在群内用 `glm-setup <api_key>` 补配智谱国内站账号；Z.ai 用 `glm-setup https://api.z.ai/api/anthropic <api_key>`。其他账号命令见[模型与账号](models.md#配置-api-key)。

把机器人拉进群，群名设为 `projects_root` 下的目录名。目录不存在时会自动创建。一个项目名同一时间只由一个群使用，同名群的处理见[同名群](usage.md#同名群)。首次消息默认使用 Claude 侧已配置的账号；发 `model` 可切换到其他账号。

安装后提供以下命令：

| 命令 | 作用 |
| --- | --- |
| `lodestar` / `lodestar start` | 启动 daemon；首次运行且没有配置时进入配置向导 |
| `lodestar setup` | 配置向导；已有配置时可以只核对飞书应用，缺的权限和事件在浏览器里确认一次就能补上 |
| `lodestar stop` | 停止 daemon |
| `lodestar update [--agents-only]` | 升级 Lodestar，再更新 Codex、Claude Code/SDK、DSH；`--agents-only` 只立即更新 Agent，详见 [Agent 更新](#agent-更新) |
| `lodestar version [--verbose] [--json]` | 查看 Lodestar 与实际 Agent 版本；`--verbose` 显示运行目录和运行时信息 |
| `lodestar agent <command>` | 调用已配置模型执行任务；不支持 Claude 订阅，遵守 Claude 用户协议，中转站等第三方 Claude 模型仍可调用 |
| `lodestar claude <备注> [-- <原生参数>...]` | 用户终端入口，使用 Lodestar 管理的当前 Claude 安装和对应账号目录；例如 `lodestar claude 工作号 auth login`，不自动收录账号或清理历史 |

所有命令都支持 `-h` / `--help`（只打印帮助，不读配置、不读写数据目录、不启动进程）：紧跟 `lodestar` 显示总览，紧跟子命令显示该命令的帮助（`lodestar claude <备注> --help` 交给原生 Claude Code）；`lodestar -V` / `lodestar --version` 只输出 Lodestar 版本号，只用于顶层，子命令后请用 `lodestar version`。`--no-color` 与 `NO_COLOR` 关闭 ANSI 颜色：`--no-color` 写在子命令前（`lodestar --no-color update`）对所有命令生效，`start`、`setup`、`stop`、`update`、`version` 也可写在子命令后；`agent`、`claude` 之后的参数归子命令（`claude` 原样交给原生 Claude Code）。退出码为 0 成功、1 运行失败、2 用法错误、130 中断；`lodestar help <命令>` 查看单条命令帮助。旧版分散的 `lodestar-*` 命令已移除，对应用 `lodestar <子命令>`，升级注意事项见[从 0.24 及更早版本升级](#从-024-及更早版本升级)。

启动和停止命令会核对 PID 对应的实际入口，读取进程信息失败时明确报错；经符号链接启动或运行时文件名带版本号（如 `node-22`）时，按入口文件的真实路径比较。无法识别的运行时选项、macOS 无法区分边界的含空格入口、Windows 相对入口也会拒绝操作，请通过对应服务管理器处理。旧式单行 PID 文件缺少入口标识，`lodestar stop` 会拒绝发送信号；请先核对该 PID 的完整命令行，再通过服务管理器或精确 PID 停止。停止命令以进程退出为准，删除 PID 文件不会被当作停止成功；daemon 停机最多用 15 秒收尾，`lodestar stop` 最多等待 20 秒。

daemon 启动时会在 `~/.local/bin`（Windows 为 `%LOCALAPPDATA%\Lodestar\bin`）放一个 `lodestar` 小脚本并把该目录加到 Agent 的 `PATH` 前面，方便 Agent 调用 `lodestar agent`。那里已有不是 Lodestar 生成的同名文件（自己的脚本，或指向其他程序的链接）时保持原样、只在日志记一行，移走后重启 daemon 即由 Lodestar 管理；npm 全局安装的 `lodestar` 链接本身就能用，也不会被替换。

长期运行可交给 Linux `systemd --user`、macOS `launchd` 或 Windows 任务计划程序。daemon 重启后会恢复上次活跃的会话。

### 部署为系统服务后的更新

正确顺序是**先装新版本，再重启服务，然后等待服务重新上线**，不要在服务仍在运行时反复启停或接管进程：

```bash
npm i -g @leviyuan/lodestar                           # 1. 只替换磁盘上的文件
systemctl --user restart <your-unit>                  # 2a. systemd --user
launchctl kickstart -k gui/$(id -u)/<your-label>      # 2b. macOS launchd
schtasks /End /TN <task> && schtasks /Run /TN <task>  # 2c. Windows 任务计划
lodestar version                                      # 3. 确认新版本已生效
```

`lodestar update` 只安装新包并更新 Agent 运行时，不会重启服务；重启前服务继续运行旧代码。前台手动运行时使用 `lodestar stop && lodestar start`。这几个步骤与 `lodestar --help` 中「更新」一节一致。

### 从 0.24 及更早版本升级

0.25 起只保留一个 `lodestar` 命令，旧的分散命令已移除：

| 旧命令 | 新命令 |
| --- | --- |
| `lodestar-daemon` | `lodestar start`（或 `lodestar`） |
| `lodestar-setup` | `lodestar setup` |
| `lodestar-stop` | `lodestar stop` |
| `lodestar-update` | `lodestar update` |
| `lodestar-version` | `lodestar version` |
| `lodestar-agent` | `lodestar agent` |
| `lodestar-claude` | `lodestar claude` |

- 用旧版 `lodestar-update` 升级时，新包会装好，但随后的 Agent 更新必然失败：旧版装完后要重新执行它自己的旧入口，新包里已经没有了。装好后再运行一次 `lodestar update --agents-only` 即可。
- 按旧文档配置的系统服务（systemd unit、launchd plist、Windows 任务计划）如果仍执行 `lodestar-daemon`，升级后服务起不来：把命令改成 `lodestar start`（npm 全局 bin 目录下的 `lodestar`），再按上一节由服务管理器重启。
- npm 安装完成时会打印同样的提示（npm 12 拦截了安装脚本时不打印）。

## Agent 更新

`lodestar update` 先用 npm 全局安装最新的 Lodestar，再以子进程运行**新装版本**的 `lodestar update --agents-only` 更新 Agent，因此新版本对安装逻辑的修改在这次更新中就会生效；`lodestar update --agents-only` 直接在当前进程内更新。命令不会重启 daemon：检测到 daemon 仍在运行时会提示用对应服务管理器重启，旧进程重启前继续运行旧版 Lodestar。

daemon 启动时不检查 Agent 版本，也不安装或更新 Agent。自动更新默认关闭；首次安装缺少运行文件或需要更新时，运行 `lodestar update --agents-only`；只缺 Codex 时在群里发 `codex-login` 也行，会先安装再登录。手动更新和显式开启的自动更新都选择上游 `latest`，独立于 Lodestar 发版，不设置兼容版本白名单。

Codex、Claude、DSH 在 `[runtime.agent_auto_update]` 下分别设置 `codex`、`claude`、`dsh` 开关，未设置的项均为 `false`。设为 `true` 的 Agent 在 daemon 运行满 6 小时后首次检查，之后每 6 小时独立检查，启动阶段仍不检查；一个 Agent 更新较慢或失败不阻塞其他 Agent。daemon 停止时在停机时限内等待进行中的自动更新结束。旧版布尔总开关按原值兼容映射为三项并提示迁移，不可与新配置表混用。

运行文件放在 Lodestar 数据目录的 `agent-runtimes/` 下，每个版本使用独立目录；更新只切换新进程所用的目录，保留正在运行任务的程序和 SDK。更新成功后保留最近 3 个版本目录（当前选中版本始终保留），更旧的目录在没有运行中进程使用时删除。Windows 下也不覆盖、重命名或删除正在使用的旧版 EXE/DLL。取消安装时按安装器 PID 终止其进程树，并等待退出；若无法确认终止，保留可能被占用的临时目录并报告错误。

npm 12 起默认不执行依赖的安装脚本。Claude Code 和 DSH 需要的几个已由 Lodestar 在安装清单里放行，不用另外设置；上游新增了没放行的，更新结果会用 `⚠️` 列出包名，更新本身照常完成。你自己在 npm 里设置了 `ignore-scripts=true` 时照样不执行，`lodestar claude` 改用安装包自带的原生程序，仍可使用。0.25.36 及更早版本在 npm 12 下装出的 Claude Code，运行 `lodestar claude` 会报 `claude native binary not installed`，升级 Lodestar 后恢复。

中断或取消的安装留下的临时目录（`.install-*`）和失效的更新锁，由该 Agent 下一次成功更新时一并清理，仍被运行中进程使用的目录保留；记录了安装进程的临时目录只在该进程确认退出后删除（无法确认就一直保留），没有安装记录的（安装器启动前就中断，或旧版遗留）满 24 小时后删除；无法读取进程列表的平台跳过清理。清理失败只在更新输出中提示，不影响更新结果。更新程序在创建锁后、写入 PID 前退出时，该锁 30 秒后可被回收，不会阻塞之后的更新。

后台更新失败只记日志，继续使用当前安装；已开启自动更新的 Agent 会在下一个 6 小时检查周期再试。启动和 `lodestar version` 不提示历史更新错误，版本查询只显示当前安装。手动更新命令仍如实返回本次更新结果。尚未安装或本地安装损坏时无法启动。旧版若已因失败清除了安装选择记录，需要一次成功的 `lodestar update --agents-only` 恢复记录，不会自动猜测目录中的版本。文件占用只做有限重试，最终失败仍显示。显式配置的 `[claude].bin` 按该路径执行。

## 飞书应用

### 自动配置

向导的最后一步会弹出浏览器，打开飞书的确认页。在页面里新建机器人或选择已有应用，确认后，机器人能力、需要的权限、事件和回调一次配好并提交发布，App ID 和 App Secret 自动写入配置。向导随后查询哪些已经生效，没生效的会列出来。

- 浏览器没弹出来时，按 Enter 再打开一次。想用手机确认时输入 `s`，用飞书或 Lark 扫终端里的二维码；窗口放不下时会提示，放大窗口后自动显示。旧版 Windows 控制台显示不了二维码。
- 通过 SSH 登录、机器没有图形界面，或者浏览器打不开时，向导直接显示链接和二维码。
- 每台设备用一个单独的机器人。两台设备共用一个时，飞书把每条消息只发给其中一台，选已有应用前先确认它没在别处使用。
- 企业要求审核时，管理员通过后自动生效，不用重新配置。
- 新建的机器人默认只对确认的人可见。要给同事用，在开放平台的「版本管理与发布」里改可用范围再发布。
- 想手动建应用时输入 `n`，按提示操作，再填写 App ID 和 App Secret。私有化部署（`domain` 填 https 源站）只能手动配置。

已经装好的，运行 `lodestar setup` 选 `1` 核对当前应用。缺权限、事件或回调时，用应用所有者或管理员的账号在弹出的页面里确认，就能补上并发布，`config.toml` 不变。

### 手动配置

创建自建应用并添加机器人能力后，在飞书开放平台的“权限管理 → 批量导入/导出权限”中，导入完整的 [应用身份权限 JSON](feishu-permissions.json)。安装向导会显示同一份清单，消息、卡片和文件交付权限可一次开齐。使用应用身份，不需要用户授权登录，也不依赖飞书 CLI。

云空间交付需要同时包含以下权限：

| 应用身份权限 | 用途 |
| --- | --- |
| `drive:drive` | 上传与查看文件、创建文件夹、授予协作者权限，以及关闭并核对文件链接分享 |
| `drive:file:upload` | 文件夹标题更新接口单独要求的权限，用于保持文件夹名与群名一致 |
| `im:chat` | 读取实际群名和群信息 |

清单还包括原生附件的 `im:resource`、机器人发消息的 `im:message:send_as_bot`、Card Kit 权限，以及核对事件和回调是否生效的 `application:application:self_manage`。需要审批的权限应完成审批，再创建并发布飞书应用版本。取得应用访问凭据不代表业务权限已生效。

在开放平台的「事件与回调」中，把事件和回调的订阅方式都设为长连接，添加消息事件 `im.message.receive_v1`、卡片回调 `card.action.trigger` 和以下两个群事件，已有应用补订后需发布应用版本。

- **群解散**（`im.chat.disbanded_v1`）。Lodestar 停止该群会话，清理对应的会话映射、租约和活跃时间。群已解散，服务不再向群里写卡片或发提示。同名的另一个群不受影响，项目目录和云空间文件保留。服务启动后还会在后台核对已绑定群的解散状态。
- **用户出群**（`im.chat.member.user.deleted_v1`）。Lodestar 会立即复查自己创建的临时群。群还在、群信息和成员列表都确认无人时，服务停止 Agent，保留群和会话历史。服务在自动恢复临时会话前也会检查，并每 5 分钟复查运行中或等待恢复的临时群，覆盖漏收事件和旧应用未订阅的情况。查询失败或结果不完整时不会据此停机。

升级已有应用时也应补齐清单并发布应用版本，可以用上面的核对一次完成。文件按大小自动交付：不超过 30 MB 发聊天附件，超过 30 MB 传云空间，无需切换命令。大文件交付缺少云空间权限时会明确报错。文件夹权限与实际文件的分享入口会分别处理，具体行为见[文件与生图](usage.md#文件与生图)。

## 本机配置

默认配置文件是 `~/.config/lodestar/config.toml`，可通过 `LODESTAR_CONFIG` 指定文件；配置文件可以是符号链接（如由 dotfiles 管理），群内设置会写入链接指向的文件，链接本身保持不变。日志和会话状态位于 `~/.local/share/lodestar/`；Windows 使用相应的应用数据目录。完整路径定义见 [src/paths.ts](../src/paths.ts)。数据目录和 PID 目录由 Lodestar 新建时权限为 `0700`，已存在的目录不修改权限。

运行日志按日保存，保留近 7 天。正常流程仅记录关键状态；不记录协议大包、工具输出、代码 diff、请求/响应正文或内部阶段流水。日志省略用户、群、项目和账号名称、路径、聊天/消息/会话/任务标识，以及人数和群数，不生成可关联的匿名编号。故障记录保留固定操作说明、错误类别、错误码和 HTTP 状态，模型目录与额度刷新失败另写来源类型（如 `source=glm-coding-plan`，中转站只写协议与 Agent，不写站点名）；相同摘要在 10 分钟内合并，不显示重复次数。用户收到的错误详情不因此省略。会话历史、任务结果和恢复绑定是功能状态，仍由相应模块保存；其中 Agent 任务（`lodestar agent`）的提示词与输出正文保留 30 天，之后在启动时或每日清理中删除正文、保留任务状态与归属，查询时正文显示「已清理」。

群里收到的图片和文件下载到系统临时目录下 Lodestar 自己的私有目录（仅本人可读写，不在数据目录里），以绝对路径交给 Agent。daemon 停止或重启不删除这些附件，重启续接后会话里引用的文件仍可读取；超过 7 天的附件在 daemon 启动时清理，运行中每天再清理一次（系统临时目录自身的清理策略可能更早删除）。

```toml
[feishu]
app_id = "cli_..."
app_secret = "..."
# domain = "lark"            # 缺省为飞书；Lark 国际版填 "lark"，私有化填 https 源站

[runtime]
projects_root = "/abs/projects"
live_elapsed = "bucket"      # bucket 按档位刷新耗时；second 按秒刷新

[runtime.agent_auto_update] # 三项独立，默认关闭；启动时不检查
codex = false
claude = false
dsh = false

[projects.calculator]
cwd = "/abs/projects/calculator"  # 对所有后端均生效
setting_sources = "project"       # Claude 后端；仅未绑定 Token Source 时使用
strict_mcp = "true"               # Claude 主会话
load_project_mcp = "true"         # Claude / DSH 主会话
tools = "Read,Write,Edit,Bash,Glob,Grep"  # Claude / DSH 主会话

[claude]
bin = "/abs/path/to/claude-wrapper"  # 可选的 Claude 可执行文件
```

`[feishu].domain` 选择开放平台区域：省略或 `"feishu"` 使用 `open.feishu.cn`（默认，与旧版本完全一致），`"lark"` 使用 `open.larksuite.com`，也可以填一个 https 源站用于私有化部署。两套云的应用互不通用，凭据校验失败时错误信息会提示域名不匹配；安装向导自动配置时按确认人的账号识别；手动填写时先按所选版本探测，失败后再尝试另一侧。修改后重启 daemon 生效。

项目名用于定位工作目录；工具、MCP 等启动配置按实际目录匹配。同目录的 BTW/FK 与项目别名共享配置，别名配置冲突时明确报错。WT 的目录独立，不自动套用主目录的启动配置；需要配置某个 WT 时，可新增一个项目配置项，将 `cwd` 指向该 WT 的实际路径。工作目录内的 Agent 原生配置仍由相应后端读取。

Claude 后端启用项目 MCP 时，缺少 `.mcp.json` 表示未配置；文件存在但无法读取、JSON 损坏或缺少有效的 `mcpServers` 对象会阻止会话启动，并显示具体错误。修正配置后再启动会话。

账号配置、OpenRouter 默认模型、通用中转站、DSH 和 Antigravity CLI 接入见[模型与账号](models.md)。手动修改配置后需重启 daemon；群内设置自行保存。

### reclaude 配置

[reclaude](models.md#reclaude) 无需配置：本机 `PATH` 或 `~/.local/bin` 中有 `reclaude` 命令即自动启用。需要调整时添加 `[token_source.reclaude]`，所有键均可省略，没有凭据字段：

```toml
[token_source.reclaude]
# enabled = false              # 关闭该来源；省略或 true 时按是否找到命令自动启用
# bin = "/abs/path/to/reclaude" # 命令不在 PATH 或 ~/.local/bin 时指定，路径须存在
# org = "<组织 ID>"            # 固定组织；省略时跟随 reclaude org use 选定的组织
# display = "reclaude"          # md、hi 中的显示名
# model = "<模型 ID>"          # 默认模型，须在目录中或已补录；省略时选目录中的 Claude Opus
# effort = "high"               # 默认模型的默认档位，须为该模型支持的档位
# hidden_models = ""            # 逗号分隔：从目录中隐藏的模型
# shown_models = ""             # 逗号分隔：显式显示的目录模型
# custom_models = ""            # 逗号分隔：补录的目录外模型
```

`hidden_models`、`shown_models`、`custom_models` 一般通过 `md` 面板的「隐 / 显」与补录维护，不必手写。

### Antigravity CLI 配置

[Antigravity CLI](models.md#antigravity-cli) 无需配置：本机 `PATH` 或官方安装器的默认目录（macOS/Linux `~/.local/bin/agy`，Windows `%LOCALAPPDATA%\agy\bin\agy.exe`）中有 `agy` 命令即自动启用。需要调整时添加 `[token_source.agy]`，所有键均可省略，没有凭据字段：

```toml
[token_source.agy]
# enabled = false              # 关闭该来源；省略或 true 时按是否找到命令自动启用
# bin = "/abs/path/to/agy"     # 命令不在 PATH 或默认目录时指定，路径须存在
# display = "Antigravity"      # md、hi 中的显示名
# model = "gemini-4-neon"      # 默认模型（档位后缀已合并的模型 ID），须在 agy models 目录中或已补录；省略时用目录第一个模型
# effort = "high"              # 默认档位（low、medium、high、xhigh、max），在模型支持时生效；配置了 model 时须为该模型支持的档位
# hidden_models = ""           # 逗号分隔：从目录中隐藏的模型
# custom_models = ""           # 逗号分隔：补录的目录外模型，原样作为模型 ID 传给 agy
```

登录与凭据由 agy 自己管理，Lodestar 不读取、不写入、不注入：在运行 Lodestar 的本机执行一次 `agy` 完成登录（OAuth），或在 agy 设置中改用 API Key 模式。按 agy 文档，API Key 模式从 `GEMINI_API_KEY` 读取密钥，这个变量必须出现在 Lodestar 服务进程的环境里（例如写进 launchd / systemd 服务的环境配置）；Lodestar 清洗宿主变量后把其余环境原样传给 agy，但不管理这个变量。Lodestar 不安装、不更新 agy，自动更新开关不包含它。

## HTTP 代理

OpenRouter 的模型目录与余额查询，以及 Lodestar 自己发出的其他 HTTP 请求，共用相同的代理选择。无需开启 TUN，也不需要给每个 Token Source 单独配置代理。

对每个目标地址，优先使用对应的 `HTTP_PROXY` / `HTTPS_PROXY`，未设置时使用 `ALL_PROXY`，都未设置时读取当前运行用户的系统代理。小写变量优先于大写，空值视为未设置。支持 HTTP 和 HTTPS 代理及 URL 中的用户名、密码；不要把凭据写入仓库。

系统设置支持 Windows 当前用户的手动代理、macOS 网络代理，以及 Linux 的 GNOME/KDE 手动代理；最多缓存 30 秒。Linux 没有对应桌面设置时使用环境变量。PAC、自动发现、SOCKS 和 KDE 反向例外列表尚不支持，遇到这些配置会明确报错；只有 Windows 默认打开的「自动检测设置」例外：没有另外设代理时直接联网。公司网络要靠自动检测才能上网的，请手动设置代理。系统设置读取失败或代理连接失败也不会自动直连。可用明确的 HTTP(S) 代理环境变量覆盖系统设置。

`NO_PROXY` 支持逗号、空白或分号分隔的域名、子域名、端口、IPv4/IPv6 CIDR 和 `*`。回环地址始终直连，内部通知与 Agent capability 请求还会拒绝跳转到外网。外部请求重定向后重新判断代理，并在跨 origin 时清除认证信息。

服务进程读取它自己的环境及运行用户的设置。在终端里 `export HTTPS_PROXY=...` 不会修改已经运行的 systemd/launchd/Windows 服务；应在对应服务的环境中设置。代理设置只作用于 Lodestar 自有 HTTP：Codex、Claude、DSH 与 npm 的网络继续遵循各自应用配置，飞书 SDK 的 HTTP/WebSocket 也保留其原生配置方式。`[claude.env]`、`[codex.env]` 不是 daemon 的全局代理设置。

## 源码开发

安装 Bun，在仓库根目录运行：

```bash
bun install
bun run typecheck
bun test
bun run build
```

完成配置后用 `bun run start` 从源码启动。维护规则见[项目指引](../AGENTS.md)；真实飞书探针会操作目标群，使用前阅读[脚本说明](../scripts/AGENTS.md)。
