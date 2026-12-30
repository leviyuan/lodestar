# 账号、模型与 effort

[返回首页](../README.md) · [安装与配置](configuration.md) · [群内用法](usage.md)

账号配置使用 `[token_source.glm]`、`[token_source.deepseek]` 等节，通用中转站使用 `[relay.<site_id>]`。GLM、DeepSeek 和 OpenRouter 也可以从本机 Claude settings 中识别；识别后由对应 Token Source 注入凭据，避免不同账号的环境变量串用。项目的工具限制只作用于主会话，委派 Agent 使用完整工具集。

## 配置 API Key

GLM Key 可在首次安装时跳过，之后用群命令添加或更换。以下命令先返回回执，后台向对应平台校验凭据，通过后才保存；认证、网络或响应错误均保留原配置并给出原因。校验无需调用付费模型，也不要求先安装对应 Agent。

| 账号 | 群命令 |
| --- | --- |
| 智谱 GLM（两个 Agent 共用） | `glm-setup <api_key>` |
| Z.ai GLM（两个 Agent 共用） | `glm-setup https://api.z.ai/api/anthropic <api_key>` |
| DeepSeek（两个 Agent 共用） | `deepseek-setup [base_url] <api_key>` |
| OpenRouter | `openrouter-setup [base_url] <api_key>` |
| 通用中转站 | `relay-setup <site_id> <anthropic|openai> <base_url> <api_key>` |
| 中转站余额脚本 | `relay-balance-setup <site_id> <script_path>` |
| DeepSeek 旧命令，同样更新共享账号 | `deepseek-harness-setup [base_url] <api_key>` |
| GLM 旧命令，同样更新共享账号 | `dsh-glm-setup [base_url] <api_key>` |

`[base_url]` 表示可选参数，命令中不输入方括号；API Key 只填原值，不加 `Bearer`。`glm-setup <base_url> <api_key>` 的原有格式仍可使用，GLM 的 Key 与平台地址必须对应。保存后发送 `md` 选择模型。账号配置由本机所有群共用，更新 Key 保留已有模型、档位和可见性设置。

凭据校验通过后会明确返回“配置已保存”，模型目录和额度随后在后台加载；若 Agent 未安装或目录刷新失败，`md` 显示具体错误。处理后等待后台刷新即可。认证失败会提示核对 Key，网络失败会提示检查连接和代理，不会将错误正文误报为“缺少 data 数组”。

## 选择与管理模型

发送 `model`（`md`），在 Claude Code、Codex、DeepSeek Harness、Antigravity CLI 分组下选择账号，再选择模型。首页直接使用缓存；手动点开账号模型列表时立即发起目录查询，卡片显示刷新状态，完成后呈现目录。有多个推理档位（effort）时继续选择档位，只有一个档位时直接应用。

Codex 订阅的模型目录和额度主动轮询均为每 2 小时；[reclaude](#reclaude) 的额度随模型目录一起读取，均为每 5 分钟；[Antigravity](#antigravity-cli) 的模型目录与额度均为每 5 分钟（额度另在每次回复结束后补查一次）；其他来源为模型目录每 5 分钟、额度每 60 秒。daemon 启动时完成首次预热。Codex 订阅还没登录或登录已失效时，发送 `codex-login`（见[Codex 设备码登录与多账号](usage.md#codex-设备码登录与多账号)）；在 `md` 里点它的「启」按钮会当场重新检查，不用等下一次轮询。`md` 首页、`hi`、账号列表、Agent 身份目录、自动选号和回复页脚都直接读取已提交缓存。手动进入账号模型列表会额外查询，但不会占住其他交互；翻页和显隐后的列表重绘复用快照。Codex 邮箱复用后台原生账号查询的结果。

这些周期和主动查询流量预算仅约束 Lodestar 的定时轮询。常驻 Codex 自身刷新、用户手动拉取模型列表属于允许额外消耗的被动刷新，不受主动周期限制。同账号有运行中的 Codex 进程时，额度复用已有连接，每分钟兜底刷新，并在额度通知和回合结束时及时回读。无运行进程、也没有用户按需操作时，其他地方的消费变化可能到下次主动查询才显示。

同一来源和账号的并发刷新会合并，刷新完成后一次更新缓存。网络或限流失败保留成功快照，错误写入日志，目录刷新错误也会显示在模型面板；Codex 订阅失败后至少等待对应正常刷新间隔；其他来源按 1、2、4、5 分钟退避，均遵守平台更长的限流冷却。没有缓存或认证已失效时立即显示加载中或 `MISS`。修改凭据会隔离并清除受影响账号的缓存，旧请求结果不能覆盖新配置；其他账号继续可用。

| 操作 | 作用 |
| --- | --- |
| 选 | 使用该模型，按需继续选择推理档位 |
| 隐 / 显 | 隐藏或显示接口目录中的模型，不改变当前运行模型 |
| 补录模型 | 添加接口目录外的模型，可选择推理档位并使用 |
| 删 | 删除补录记录；仍有会话选用时（含暂未运行、只保存了选择的会话）需先切换模型，提示只写本群与其他会话的数量 |

OpenRouter 保持自己的精选和模型管理规则。通用中转站按站点协议读取 `/v1/models`，不绑定具体厂商；`anthropic` 站点提供 Claude Code，`openai` 站点同时提供 Codex 和 DeepSeek Harness。模型选择为“中转站 → 站点 → 模型 → effort”。

同账号切换 Claude、DSH 或 Antigravity 模型从后续回复生效（Antigravity 在原进程内切换、不换进程：空闲时立即生效；执行中选 `agy models` 目录里的模型立即保存，从下一轮生效；执行中选补录模型要等本轮结束后由 agy 确认，确认前按下文的“确认中”处理，从下一轮生效）；Codex 的持久设置需重启会话生效。跨账号或后端切换只允许在空闲时进行。来源禁用或目录获取失败显示 `MISS`。

Codex 订阅的 GPT‑6.3 Astra 多一个 `persistent`（持续模式）档位。它和 `ultra` 是同一个设置，只能选一个：`ultra` 会主动拆给子 Agent 并行做；`persistent` 交出结果后不结束这一轮，觉得还能改进就接着做，没事做时休眠，到点自己醒来检查。适合有明确标准、可以反复试的难题，以及盯 CI、盯部署这类要等结果的任务；用量会明显增加，日常任务不建议用。Lodestar 里的 Codex 不逐次请求批准，没人看着时同样有完整权限，所以消息里要写清楚检查什么、能改什么、什么时候停。休眠时页脚显示 `💤 休眠中 · 14:35 继续`，发消息会立即叫醒它，`stop` 结束这一轮；重启 Lodestar 会中断它，要再发一条消息才继续。中转站、补录的模型和委派 Agent 没有这个档位。

模型设置超过 20 秒仍未收到后端确认时，面板显示“确认中”，最终结果回到原卡；等待期间仍可回答 Agent 提问或用 `stop` 打断任务，取消切换需发 `kill` 或 `restart`。模型和思考档位全部确认后才保存选择。若只有模型切换成功，或后端已应用但保存失败，会分别显示实际结果和错误，未确认的值显示 `MISS`；后续输入暂停，重新发送 `md` 完成选择后再继续。已有排队消息保留，设置确认后再提交。确认之前 `cm` 同样不执行。

点「补录模型」后，群里的下一条普通消息会作为模型名处理；期间发送 `stop`、`kill`、`restart`、`clear`、新的 `md`，或在其他模型面板选账号、选模型，都会放弃这次补录，提示卡改为「已取消」，之后的消息照常发给 Agent。手动刷新模型列表期间会话被停止或重启时，刷新结果不写入面板，卡片改为「模型目录刷新已作废」，重新打开模型列表即可。

## 额度

给机器人发单聊消息，面板的账号额度列出全部已配置账号，每个账号一块：首行是账号名，其后每个额度窗口一行，如 `5h　▰▰▱▱▱▱ 34%　4.1h`；在项目群里发 `hi` 只显示本项目进程实际使用的那个账号的额度。Codex 按备注展示主额度窗口及重置卡次数（`重置卡 2`，为 0 时省略），不展示 Spark、gpt-reserve；Claude 订阅和 reclaude 保留主窗口和模型专属周额度，模型专属周额度只写模型名 `Fable`、`Opus` 等，与总周各占一行、各带自己的重置时间，总周额度 `周` 排在最后（如 `Fable　▰▰▰▱▱▱ 47%　2.2d` 下一行是 `周　▰▰▰▰▰▰ 100%　2.2d`），已取消 5 小时限额的账号只显示周额度；Claude 订阅账号另显示到登录最早可能结束的剩余时间，如 `凭据剩余 23.2d`（见 [Claude Code 订阅](#claude-code-订阅)）；GLM 月工具仅显示已用百分比，DeepSeek、OpenRouter 显示余额；Antigravity 按模型组展示，每组的每个窗口各占一行（如 `Gemini 周`、`Claude/GPT 5h`、`Claude/GPT 周`），有 G1 积分时账号名后显示 `积分 N`（见 [Antigravity CLI](#antigravity-cli)）。DeepSeek、GLM 的两个 Agent 入口各合并为一个账号。

所有群、Agent、`hi`、账号列表、页脚和自动选号共用账号级缓存，刷新周期见[选择与管理模型](#选择与管理模型)。启动首次预热及显式首次收录账号可以等待查询完成。用户任务启动或真实耗尽换号若没有可选缓存，可立即按需回读一次；已知真实重置时间到达时可再确认一次（重置时间只精确到秒，到点后 5 秒再确认）；这次确认遇网络抖动等瞬态失败时，按 1、2、4、5 分钟间隔再确认，成功一次即止，最多再查 4 次，认证失败和真实限频不提前重查；普通等待循环不额外冷查询。Codex 订阅主动查询失败后至少等待 2 小时；运行连接的被动额度刷新使用共享的 1、2、4、5 分钟失败冷却；其他来源失败后冷却 1 分钟，连续失败依次延长为 2、4、5 分钟；Antigravity 每次查询都要启动一次 agy，后台每 5 分钟查询一次（失败后同样至少等 5 分钟），另在每次 agy 回复结束时补查一次（60 秒内至多一次）。上游提供更长的 `Retry-After` 时遵守其等待时间，最长按 1 天计。Codex 额度查询遇到瞬态连接错误时，在同一次共享查询内最多尝试 3 次，间隔 1 秒、4 秒；真实限频、认证失败及无效响应不立即重试，最终失败后进入冷却，冷却期间返回已有错误。重新登录、删除 Codex 账号或显式使用重置卡会使对应缓存失效；使用重置卡后重新查询实际额度。

回复底部显示 `agent · 模型名/effort`，其中 Agent 为 `claude`、`codex`、`dsh` 或 `agy`。窗口额度如 `4.1h·7%·[6.9d·17%]`，分别表示重置倒计时与已用百分比，方括号内为周窗口；Claude 订阅或 reclaude 账号已取消 5 小时限额时省略 5h 段，只显示 `[6.9d·17%]`，不补 `MISS`。Antigravity 只显示当前模型所在模型组的窗口（如 `4.0h·8%·[7.0d·2%]`；组里只有周额度时只显示 `[7.0d·2%]`，还没开始计时的窗口只写百分比，如 `0%·[0%]`），认不出模型所在组时显示 `额度 MISS`，有 G1 积分时追加 `积分 N`；回复底部只读缓存，本轮的消耗在下一轮或 `hi` 中可见。余额显示 `余额 $12.34` 或 `余额 ¥12.34`。Codex 刷新失败或进程已退出时，回复底部按原格式保留同账号上次成功的额度。没有成功缓存、登录认证失败或缓存已被重新登录、删除账号、额度重置操作清除时显示 `MISS`。Codex 的 `hi`、`codex-accounts` 额度区域在网络或限流导致刷新失败时也保留成功缓存，账号列表仍展示本次调度失败原因。

Codex 启动和换号优先使用最近一次成功的额度缓存；能选出账号就直接启动，不等待其他账号刷新；没有可用缓存时明确显示 MISS，后台继续刷新。其他账号未参与选号的诊断保留在日志和 `codex-accounts` 中，不主动发送“部分账号 MISS”警告。只有无法启动或继续任务时，才主动展示相应失败或等待状态。

## Claude Code 订阅

在运行 Lodestar 的本机执行 `lodestar claude default auth login` 登录 Claude 订阅（已经装有 `claude` 命令的，用 `claude auth login` 也一样），然后发送 `md` → Claude Code → **Claude Code 订阅**。来源 id 为 `claude-sub`，可与 GLM、DeepSeek、OpenRouter 同时使用；无需复制登录凭据或填写 API key。

额外账号由用户自行登录，目录固定为 `~/.claude-accounts/备注名`。例如：

```bash
# desc: 手动登录备注为工作号的 Claude 订阅
lodestar claude 工作号 auth login
```

`lodestar claude <备注> [-- <原生参数>...]` 选择对应账号目录并将其余参数传给原生 Claude Code；只有紧跟备注名的 `--` 是 Lodestar 的分隔符，原生参数里的 `--`（如 `mcp add … -- npx …`）原样保留。上例的账号目录与 `CLAUDE_CONFIG_DIR="$HOME/.claude-accounts/工作号" claude auth login` 一致。命令本身不收录账号；首次登录前会准备共享配置，已有目录的非登录内容会替换为全局共享配置。登录后仍需在群内发送 `hi 工作号`。

该入口仅供用户本机终端使用，受管 Agent 上下文中拒绝启动；使用 Lodestar 当前选中的已安装 Claude 运行时，缺失时报错，不自动安装或回退。它保留终端的 `HOME` 和工作目录；`default` 保留终端 `CLAUDE_CONFIG_DIR` 的未设置状态或原始路径，不读取 `[claude.env]`。

在 Claude Code 会话发送 `hi 工作号`，Lodestar 只检查这个备注对应的目录。新增备注账号通过原生订阅身份验证后，卡片显示“已登录，正在完成首次同步”，保留认证进程等待 Skills 和插件云同步完成，再收录并启动；不会扫描其他目录或代办登录。首次同步最长等待 120 秒，期间不查询该账号的模型或额度、不参与自动选号，也不能启动任务或切换到该账号。失败保留账号和原因，按提示稍后再次发送 `hi 工作号` 重试；连续失败的重试间隔依次为 1、2、4、5 分钟，不由后台额度轮询自动重试。`hi default` 指定原生默认账号。指定账号只影响本次启动；同号正在运行时显示状态，忙碌时不能切换其他号，空闲时可用 `hi 另一备注` 切换并恢复原会话。任务进行中要换号时发送 `rs 另一备注`：先核对该账号（首次使用同样先完成收录与首次同步，期间原任务继续），再打断当前任务、放弃它的后台进程，并在该账号下恢复同一会话；发给正在使用的账号时同样重启。恢复后会话处于空闲，发一条消息即可接着做。备注写错或账号未登录时不重启，原任务不受影响。会话运行在 reclaude 上时不执行：它的会话记录与订阅各自独立，订阅账号续接不了。

不指定账号时，启动从默认及已收录账号的模型和额度缓存中选择。总周以及接口实际返回的 5 小时、OAuth 应用周窗口、当前模型专属窗口都必须可用：已用百分比须在 `0%` 到 `100%` 之间（不含 `100%`），重置时间须有效且尚未到期。接口返回 `five_hour: null`（或没有该字段，且聚合 `limits[]` 没有 `session` 桶）表示这个账号已取消 5 小时限额，只按周额度校验，不补 0%、不补窗口和重置时间，也不显示 `MISS`。缺值、无效或已过期的重置时间，以及同模型匹配多个专属周窗口，都按 `MISS` 排除；任一适用窗口耗尽的账号不参与正常选号。若所有通过模型和档位校验的账号都已真实耗尽，自动启动仍从中选一个，不因自动选号失败阻断启动或 `rs` 恢复：恢复已有会话且该会话原来的账号也在耗尽账号中时，沿用原账号；否则选最早恢复的耗尽账号，即全部用光的窗口都已重置的时间最早。用光的窗口缺少重置时间时恢复时间未知，排在最后；时间相同按账号列表顺序，设备默认账号在前。Fable 预留只影响排名，不会使账号判为耗尽（见下文）。未登录的默认账号不算选号失败，目录、认证或额度快照的其他失败仍按原样报错。

所有账号使用同一套调度模型，不区分账号类型：一个完整 5 小时额度算一份，普通完整周窗口、OAuth 及模型专属周窗口算 10 份，Fable 专属周窗口算 5 份（总周的一半）。账号余量取 5h、总周及接口实际返回的 OAuth、当前模型专属窗口中最小的剩余份数；没有 5h 窗口的账号只按周窗口计算。Fable 与其他模型分开分配：Fable 模型同时受总周和专属周约束；其他模型在距总周重置超过 2 天时，总周剩余中相当于 Fable 尚未使用份额的部分只按四分之一计入余量和节奏：这只会降低账号排名，不排除账号、不分档，也不会因此判为耗尽；距重置不超过 2 天释放预留。预留只依据接口实际返回的唯一 Fable 专属周窗口，缺失时不猜测；Fable 模型缺少专属周按 `MISS` 排除，仍在预留期但专属周重复或数值无效时也按 `MISS` 排除，专属周已用完时不再预留。其他模型专属仅兼容接口实际返回的窗口。

选号按各账号可持续的消耗节奏分散任务，不预测单个任务的用量：每个适用窗口的节奏是剩余份数除以距其重置的小时数（不足 1 小时按 1 小时计），账号节奏取最慢的那个窗口，且每次启动最多按每 5 小时一个满窗（每小时 0.2 份）计。存活的 Claude 订阅会话只要仍在执行任务，或最近 30 分钟收到过用户消息，就计为一份负载；等待回答、排队和后台任务也计入，同群不重复计算。会话里仍在运行的原生子 Agent 每个再计一份，结束后不再计入。每次启动前把封顶后的账号节奏除以“活跃负载单位 + 1”，作为该账号的分数，分数高者优先。

封顶是因为会话在窗口或周额度重置后仍留在原账号继续消耗：快作废的额度最多与满窗并列，不会把新任务都吸走。不足 1 小时按 1 小时计是因为请求是突发的：5 小时窗口至少剩 0.2 份才算满窗节奏，已用比例不超过窗口已过时间比例（也不超过 80%）的窗口都与满窗同分，其余按实际节奏降低。有 5 小时窗口的账号逐窗花周额度，周窗口最多按 24 小时折算：周额度须够按满窗节奏撑过一天或撑到周重置，否则拉低分数（距重置一天以上时即剩不到 4.8 份）；窗口有余量、周额度够用时，这类账号一般排在只有周额度的账号之前。没有 5 小时限额的账号按到周重置为止的节奏计算，离重置远或快用完的周额度节奏低。同分时依次取活跃负载少、封顶前节奏高（额度更需要尽快花掉）、到期早（有 5 小时窗口看其重置时间，否则看该模型实际生效的周额度重置时间）、余量大的账号。尚未启动的 5 小时窗口不会作废，被使用时才开始计时：无论额度缓存读取了多久，都按完整 5 小时、从现在起 5 小时到期计，不会因缓存变旧而排到真正在计时、额度会作废的窗口之前。

选择只看真实余量、各窗口的重置时间和当前负载：不按有无 5 小时窗口、重置先后或是否动用 Fable 预留整组排队，不预留未来用量，也不设“预计是否装得下”的门槛。认证失败或 `MISS` 的账号仍不会入选，真实耗尽账号不参与正常选号，全部耗尽时按前述规则回退。选择不改真实额度，只发生在启动时，运行中不会因额度耗尽自动轮换。

首次收录会清理额外账号自己的旧 `projects`、`tasks`、`file-history`、`plans`，并将这四个目录接到默认账号的共享存储；默认历史和配置、各账号登录凭据保留。重复收录只检查历史共享链接，不再次清理历史。账号初始化中断后可在下次 `hi 备注` 重试；未完成的账号不参与自动选择。同项目各账号共用原生历史、任务、文件回退和计划，切换账号后可以恢复或分叉；Lodestar 内同一原生会话禁止同时续写。自行在终端打开同一会话时，也应先结束原进程。

备注账号除登录状态外，统一使用默认配置目录（通常为 `~/.claude`）中的内容。`CLAUDE.md`、规则、Skill、自定义命令、子 Agent、工作流、插件、hooks、记忆、`settings.json`、快捷键及普通缓存都链接到全局；全局现有的其他文件和目录也自动接入。全局内容优先，备注账号原来的非登录内容会被替换，不保留同名覆盖或另做备份。首次收录、后续启动和 `lodestar claude` 首次登录及打开已有账号目录时都会处理；升级前已收录的账号无需重新登录。全局文件修改通过链接直接生效，新增顶层项目在下次启动时补齐。

登录凭据、认证锁、账号/组织策略缓存和含账号身份的备份保持独立。原生 `~/.claude.json`（显式配置目录下为 `.claude.json`）及旧 `.config.json` 同时存登录身份和普通配置，不能整文件共享：启动时保留备注账号自己的认证字段，用全局 MCP、项目设置及其他普通字段覆盖备注配置。这些混合文件仍是各账号的独立文件，其余共享项使用链接。

默认账号保留原生配置目录的“未设置”状态或原始路径；不要把默认登录改成显式 `CLAUDE_CONFIG_DIR=~/.claude` 来代替，macOS 上这可能对应不同的钥匙串登录项。登录和续期由原生 Claude Code 管理，Lodestar 不读取或复制凭据文件。单聊面板按备注显示每个账号的额度，群里 `hi` 显示本项目进程实际使用的账号，回复页脚使用实际执行该轮任务的账号。

发送 `claude-sub` 查看开关和可用状态，`claude-sub on` 启用，`claude-sub off` 禁用。开关对这台 Lodestar 的所有群生效并持久保存，只控制「Claude Code 订阅」来源，保留本机登录态及其他来源。禁用后不查询订阅模型和额度、不接受新任务；尚未送入 Agent 的排队消息会提示重发，已经在执行的任务继续完成。再次启用后仍须有有效订阅登录。

账号和模型目录通过 Claude Code 原生 SDK 查询，模型与 effort 随目录更新；未登录会显示启用引导，查询失败显示 `MISS`。可选配置节为 `[token_source.claude-sub]`，支持 `enabled`、`display`、`model`、`effort`、`hidden_models` 和 `custom_models`。`enabled = false` 禁用，`enabled = true` 或省略时沿用本机登录检测；群命令更新该字段。

订阅额度通过原生 `/usage` 控制接口读取，无需发送模型对话；每次实际查询仍会启动一个独立的 control-only Claude Code 进程，并执行原生启动初始化，查询后关闭。首次同步完成前不会为新增备注账号启动这些短命查询进程。单聊面板和群里 `hi` 的额度明细展示 5 小时、总周额度和接口返回的模型专属周额度，每个窗口一行、各带重置倒计时；已取消 5 小时限额的账号只显示周额度，不显示 5h 的 `MISS`。回复底部同样只显示实际存在的窗口：本轮所选模型有专属周额度时显示该模型的额度，否则显示总周额度，没有 5 小时窗口时省略该段，沿用紧凑格式。后台瞬态查询失败保留成功缓存；没有缓存、认证失效或专属窗口缺数值时显示 `MISS`，不将缺失的专属额度改成总额度。此 SDK 查询接口仍属实验接口，版本不支持或接口变化时明确报错。

每个 Claude 订阅账号的额度明细显示登录凭据剩余时间：单聊面板写在账号名后，群里 `hi` 写在额度面板第一行。数据来自原生 `claude auth status --json` 的 `loginExpiresAt`（需 Claude Code 2.1.325 及以上），以该账号与会话相同的配置目录、进程环境和进程级设置读取，只在本机运行、不联网，也不读取钥匙串、凭据文件或令牌。这个时刻是登录的最晚到期时间，续期不会延后；原生 Claude Code 按实际最多提前 3 天结束来提示，因此只显示到最早可能结束（最晚到期前 3 天）的剩余时间，格式与重置倒计时相同，如 `凭据剩余 23.2d`；显示不超过 7.0d（即距最晚到期 10 天以内，原生开始提醒）时为橙色。剩余时间显示为小时或分钟时（约不到 1 天）登录随时可能结束，标红，如 `凭据剩余 21.6h`；已过最早结束时刻显示红色的 `凭据可能已到期`，此时原生可能已结束登录，需要在本机重新登录。读取随该账号每 60 秒的后台额度刷新进行：距到期超过 10 天时最多每 5 分钟重读一次，更近、已过期或未知时每次都重读，重新登录后很快更新。超时、账号正在收录等临时失败沿用上次结果；原生输出无法识别（如版本不兼容）、没有结果或原生未提供日期时显示 `凭据 MISS`。账号未登录或额度查询失败时只显示 `MISS` 原因，不显示凭据时间；回复底部不显示凭据时间。

订阅进程保留本机和项目的 Claude 设置，并在进程内清除其他来源的 API key、模型映射和中转路由。发送任务前会再次核对实际账号是否为第一方订阅。Claude 订阅统一使用“Claude Code 订阅”来源，`md`、`hi`、单聊面板和回复底部共用该来源的账号与额度。

旧版“Claude”本机配置入口已移除；使用该入口的用户升级后请通过 `md` 选择“Claude Code 订阅”及模型。

## reclaude

reclaude 是第三方的 Claude Code 启动器：登录、组织绑定和网络路由都由 reclaude 自己管理，Lodestar 只经它启动 Claude Code，不读取、不保存 reclaude 的任何凭据，配置里也没有凭据字段。来源 id 为 `reclaude`，在 `md` → Claude Code 下显示为 **reclaude**（可用 `display` 改名），可与 Claude Code 订阅及其他第三方来源同时使用。

**启用**：无需群命令。Lodestar 在 `PATH` 和 `~/.local/bin` 中查找 `reclaude` 命令，找到即启用；装在别处时用 `[token_source.reclaude]` 的 `bin` 指定（路径不存在会报错），`enabled = false` 关闭该来源。配置项见[安装与配置](configuration.md#reclaude-配置)。每次目录刷新都会重新查找，Lodestar 运行后才安装或卸载 reclaude 无需重启，约 5 分钟内自动生效。随后在运行 Lodestar 的本机用 `reclaude login` 登录，并用 reclaude 绑定组织。

**组织**：默认跟随 `reclaude org use <组织 ID>` 选定的当前组织；在配置中写 `org = "<组织 ID>"` 则固定使用该组织，该组织须已用 `reclaude org bind <组织 ID>` 绑定。切换组织在下一次目录刷新时生效：模型和额度改读新组织，绑定旧组织的空闲进程在下一轮开始前停止，按新组织重新启动。

**会话记录**：reclaude 的会话记录保存在各组织自己的配置目录中，与其他 Claude 来源共用的会话目录相互独立。在 reclaude 与其他 Claude 来源之间切换后，原会话无法在新来源续接：续接时会说明原因，发送 `hi` 开始新会话，或用 `md` 切回原来源继续。切换 reclaude 组织后，旧组织的会话同样不能在新组织续接，但来源仍是 reclaude，`md` 切不回去：续接提示会说明记录在另一个组织下，在本机执行 `reclaude org use <原组织 ID>`，或在配置中写 `org = "<原组织 ID>"` 固定原组织，等下一次目录刷新后再继续；也可发送 `hi` 开始新会话。如果此时群里已改用别的来源，提示会说明要先用 `md` 切回 reclaude，再按上面的方法选回原组织。`rs` 只列出当前来源（当前组织）目录下的历史会话。

**状态**：

- `md` 中显示“未配置”：本机找不到 reclaude 命令，或已被 `enabled = false` 关闭；点 **启** 会回复具体原因。
- 模型目录显示 `MISS`：命令已找到，但 reclaude 未登录或登录失效、没有当前组织、`org` 指定的组织未绑定、绑定目录尚未初始化，或 reclaude 暂时无法确认登录状态（本机网络或 reclaude 后台服务异常，恢复后自动重试，无需重新登录）。原因中会给出要执行的命令（`reclaude login`、`reclaude org bind <id>`、`reclaude org use <id>`，或先运行一次 reclaude 完成初始化）。处理后等待下一次目录刷新（约 5 分钟），也可手动打开该来源的模型列表立即刷新。

**模型与额度**：每次目录刷新（每 5 分钟，以及手动打开模型列表时）经 reclaude 启动一个 control-only Claude Code 进程，同时读取原生模型目录和原生 `/usage` 额度，因此 reclaude 的额度每 5 分钟更新一次，而不是每 60 秒。额度格式与 Claude Code 订阅相同：单聊面板和群里 `hi`（本项目正在使用 reclaude 时）显示 5 小时、周额度及模型专属周额度，每个窗口一行，回复底部显示本轮模型适用的窗口。额度读取失败只把额度显示为 `MISS`，模型目录照常可用。未配置 `model` 时默认选目录中的 Claude Opus；配置的 `model` 须在目录中或已补录，`effort` 须为该模型支持的档位，否则目录显示 `MISS` 和原因。

**限制**：reclaude 使用组织的 Claude 订阅登录，与 Claude Code 订阅同样属于订阅使用，因此 Lodestar Agent 不调用 reclaude（遵守 Claude 用户协议），它不出现在 `agents` 身份目录中，也不能用于新建或续跑委派任务。主会话和原生委派工具不受影响。reclaude 只能启动原生 Claude Code 可执行文件，`[claude].bin` 指向脚本入口时该来源拒绝启动。启动方式见[后端说明](claude-agent-backend.md#reclaude-启动器)。

## OpenRouter

OpenRouter 通过 Claude Agent SDK 运行。在群内发送 `openrouter-setup <api_key>`，再通过 `model` 面板选择模型和 effort；自建兼容端点用 `openrouter-setup <base_url> <api_key>`。也可在配置文件中添加：

```toml
[token_source.openrouter]
agent = "claude"
api_key = "填写自己的 OpenRouter API key"
# base_url = "https://openrouter.ai/api" # SDK 自动追加 /v1/messages
# model = "moonshotai/kimi-k3"   # 可选：默认运行模型，须获账号目录确认
# effort = "max"                       # 可选：仅覆盖默认运行模型的档位
# models = "moonshotai/kimi-k3,google/gemini-3.8-flash" # 可选：固定列表，停止自动追新
# shown_models = "moonshotai/kimi-k3" # 可选：在自动精选之外显示指定接口模型
# slots = "haiku=moonshotai/kimi-k3" # 可选：辅助任务模型，须获账号目录确认且使用相同的 effort 参数模式
```

默认从账号目录为以下 **6 个家族**各选最新数字版本，定义见[默认模型配置](../src/openrouter-defaults.ts)。精选随每 5 分钟目录刷新更新，保留接口原始 ID；其他兼容模型仍可从账号目录显示或补录。

| 厂商 | 自动精选家族 | 默认档位 |
| --- | --- | --- |
| Tencent | Hy | high |
| Google | Gemini Flash | high |
| Meta | Muse Spark | xhigh |
| Xiaomi | MiMo Pro | 模型默认 |
| 字节跳动 | Seed Turbo | 模型默认 |
| 美团 | LongCat | 模型默认 |

版本逐段按数字比较，同版本再比较发布日期。腾讯 Hy 沿用 preview 候选，同版本优先正式版；其他家族不自动纳入 preview。Flash Lite、Pro（Gemini）、Flash（MiMo）、ultraspeed、thinking、free 等独立变体不会混入对应精选家族，仍可手动显示。家族默认档位必须在上游声明中受支持，否则保留缺失状态，要求明确选择。

在 `md` → Claude Code → OpenRouter 中，点「显示模型」进入账号目录，再点「显」加入列表，点「隐」移出面板列表。自动精选项隐藏后，同家族后续版本保持隐藏；手动显示的旧版本按 ID 独立显隐。显隐增量保存为 `shown_models` 和 `hidden_models`（自动精选项同时记录 `family:` 家族键与当前 ID），不会冻结整个精选列表。当前运行模型、已配置的 `model` 和 `custom_models` 保持不变；全部隐藏后也能继续显示或补录。

未配置 `models` 时使用自动精选；已有 `models` 仍是固定列表，`models = ""` 表示没有已显示的接口模型，刷新或重启不会补回默认项。已有固定列表要启用自动追新，需删除该来源的 `models` 字段；额外显示或隐藏的选择使用上述增量字段保存。

候选目录来自 `/api/v1/models/user`，按账号供应商和隐私设置筛选，仅纳入支持文本和工具调用的交互模型；OpenAI、GLM、DeepSeek 及无法保证厂商范围的自动路由不会出现在添加候选中。目录刷新失败显示 `MISS`。显式配置但已下线的模型保留为可删除的 `MISS` 项。

effort 按上游声明提供。小米、MiniMax、字节等没有 effort 选择器的模型直接选用原生默认行为，跳过 effort 卡，实际请求不携带 effort 参数。两种参数模式之间切换时，空闲进程会保存原生会话并在下一轮用新环境恢复；相同模式下继续使用 SDK 热切换。未配置 `model` 时需要通过面板明确选择运行模型。

OpenRouter 余额来自 `/api/v1/credits`，按 `total_credits - total_usage` 计算；接口权限和错误以实际响应为准。账号目录可见不代表所有工具和请求都能成功，上游拒绝或路由不可用会明确报错。兼容接口、模型与档位的处理见[后端说明](claude-agent-backend.md#openrouter)。

## 通用中转站

中转站不绑定具体厂商，每个站点一节 `[relay.<site_id>]`，只配置站点标识、API Key、地址和协议类型。PackyAPI 等中转服务都按这种方式接入；旧版 `[token_source.packy]`、`[token_source.packy-secondary]`、`[token_source.packy-codex]` 来源已从 Lodestar 移除，配置里残留的这几节不会再被读取，升级后需按本节格式重新配置。

```toml
[relay.my-relay]
display = "我的中转站"
api_key = "填写 API Key"
base_url = "https://gateway.example"
protocol = "anthropic"        # Claude Code；OpenAI 类型同时提供 Codex 和 DSH
# balance_script = "/abs/path/relay-balance"
```

协议类型为 `anthropic` 或 `openai`：

- `anthropic`：在 Claude Code → 中转站下显示，使用 Anthropic Messages。
- `openai`：同时在 Codex → 中转站和 DeepSeek Harness → 中转站下显示；Codex 使用 Responses，DSH 使用 OpenAI Completions。

Codex 视图把站点作为 Codex 的 model provider 随启动参数传入，provider id 由站点标识生成（如 `relay-my-relay`）。Codex 会把这份定义与本机的 Codex 配置合并：如果本机 `~/.codex/config.toml`（或系统、托管配置）里也有同名的 `[model_providers.relay-<站点标识>]`，其中的请求头、查询参数、认证方式等会混进中转站的请求，而且合并后无法删除。因此这时 Lodestar 不启动该站点的 Codex 会话，错误里会写明冲突所在的配置文件；删除或改名本机的那个 provider 后重新发送消息即可。provider id 记录在 Codex 的会话里，Lodestar 不会自行改名，以免已有会话无法续接。同一站点的 DSH 视图和其他来源不受影响。Codex 只接受小写的 provider id，所以站点标识只能用小写字母、数字、`_`、`-` 和 `.`：`relay-setup` 和 Agent 接口遇到大写标识直接报错，不自动改成小写；手写在配置里的大写标识仍可用于 Claude Code 与 DSH，其 Codex 会话启动时报 provider id 无效。不同的站点标识可能生成同一个 provider id（`.` 和 `-` 都会变成 `-`，如 `foo.bar` 与 `foo-bar`；超长标识只保留前一部分），两个站点会续接彼此的 Codex 会话：`relay-setup` 和 Agent 接口遇到与已有站点撞名的标识直接拒绝，并写明撞名的站点；手写在配置里的撞名站点，其 Codex 视图在模型面板显示“模型目录 MISS”及撞名原因，不能启动，DSH 视图不受影响。删除其中一个站点或改用不撞名的标识即可恢复。

发送 `relay-setup <site_id> <anthropic|openai> <base_url> <api_key>` 可校验模型目录并保存站点。模型面板路径为“中转站 → 站点 → 模型 → effort”。模型目录读取站点的 `/v1/models`，模型 ID 和显示名称按上游返回保留；未声明 effort 时按当前 Agent 提供可用档位。列表按站点返回的次序显示，没有选过模型时用第一个；站点每次返回的次序都不同时，改按名称排序。目录外的模型写进站点节的 `models` 或 `custom_models`（逗号分隔）；站点模型面板不提供显隐与补录。

余额查询是可选的。发送 `relay-balance-setup <site_id> <script_path>` 绑定脚本。脚本通过 stdin 接收 JSON：

```json
{"site_id":"my-relay","base_url":"https://gateway.example","protocol":"anthropic","api_key":"..."}
```

stdout 返回统一额度快照，例如：

```json
{"state":"ok","kind":"balance","balance":{"remaining":12.34,"currency":"USD"},"windows":[]}
```

按窗口计算的额度写在 `windows` 里，每项是一个对象，如 `{"kind":"fiveHour","label":"5h","percent":34,"resetsAt":"2026-12-01T08:00:00Z"}`；`resetsAt` 写 ISO 8601 时间或毫秒时间戳，其他值显示 `重置时间 MISS`。失败时可附 `retryAfterMs`（毫秒）要求推迟下次查询，最长按 1 天计。

没有余额脚本时回复底部显示“余额 —”，单聊面板和群里 `hi` 的额度显示灰色的 `无额度查询`；脚本超时、退出失败、输出超过 1MB 或返回无效 JSON 时显示 `MISS`；超时、退出失败和返回格式无效时，原因末尾附上脚本 stderr 的最后 500 个字符，其中的 API Key 原文已替换为 `[redacted]`。脚本通过直接可执行文件启动，Key 不放在命令行参数中；脚本与 Agent 一样拿不到 Lodestar 自身的飞书凭据、配置与数据目录等环境变量。

受管 Agent 不需要重启 Lodestar：使用继承的 `LODESTAR_AGENT_URL` 与 `LODESTAR_AGENT_CAPABILITY` 调用 `POST /agents/relays/test`（只读验证）、`POST /agents/relays/configure`（保存并刷新单个站点）或 `POST /agents/relays/reload`（重新读取并刷新站点）。项目绑定的 Agent 不允许修改全局 relay 配置。

OpenRouter 保持独立来源，不纳入通用中转站。

## DeepSeek Harness

DeepSeek Harness 与 Claude Code 共用 `[token_source.deepseek]` 中的 DeepSeek Key 和平台地址。发送 `deepseek-setup <api_key>` 后，两边都可在 `model` 面板中选择；旧命令 `deepseek-harness-setup` 也更新同一共享账号。两个 Agent 保留各自的原生会话、默认模型、effort 和模型可见性。

```toml
[token_source.deepseek]
api_key = "填写自己的 API key"
[token_source.deepseek-harness]
agent = "dsh"
# bin = "/abs/path/to/node"  # 可选：运行 DSH 的 Node 可执行文件
# model = "deepseek-v4-pro" # 可选：默认模型
# effort = "high"          # 可选：默认请求档位
```

### GLM Coding Plan

DSH 与 Claude Code 共用 `[token_source.glm]` 中的 GLM Coding Plan Key 和平台地址，在 `md` → DeepSeek Harness → GLM Coding Plan 中选择模型。`glm-setup` 与旧命令 `dsh-glm-setup` 都会更新两边，`[token_source.dsh-glm]` 只保留 DSH 的模型、effort、可见性等设置。两边分别使用 Anthropic 与 Coding Plan OpenAI 端点，并共享同一额度缓存。账号接口模型和补录模型一起交给原生适配器，均可选择请求档位；接口项用「隐 / 显」，补录项用「删」。

只有旧 Harness 配置时，会读取它的账号供两边共用；下次保存该来源配置时，凭据归并到上述共享配置节。两边旧配置的 Key 或平台不一致时明确报配置冲突，不自动挑选账号；重新执行对应 `setup` 命令可统一为指定的新配置。

## Antigravity CLI

Antigravity CLI（`agy`）是 Google 的命令行 Agent。Lodestar 只调用运行 Lodestar 的本机上安装的 `agy` 命令：登录（OAuth）或 API Key 模式由你在 agy 里自行配置，Lodestar 不读取、不保存、不注入 agy 的任何凭据或设置，配置里也没有凭据字段。来源 id 为 `agy`，在 `md` → Antigravity CLI 下显示为 **Antigravity**（可用 `display` 改名），回复底部写作 `agy · 模型/档位`，`hi` 的账号行写 `Antigravity`。

**启用**：无需群命令。Lodestar 在 `PATH` 和官方安装器的默认目录（macOS/Linux `~/.local/bin/agy`，Windows `%LOCALAPPDATA%\agy\bin\agy.exe`）中查找 `agy`，找到即启用；装在别处时用 `[token_source.agy]` 的 `bin` 指定（路径不存在会报错），`enabled = false` 关闭该来源，配置项见[安装与配置](configuration.md#antigravity-cli-配置)。每次目录刷新都会重新查找，Lodestar 运行后才安装 agy 无需重启，约 5 分钟内自动生效。随后在本机运行一次 `agy` 完成登录，或在 agy 设置中改用 API Key 模式。

**模型与档位**：模型目录来自 `agy models`，每 5 分钟及手动打开模型列表时刷新。agy 把档位写在模型 ID 里（如 `gemini-4-neon-xhigh`），面板把同一模型的各档位合并为一行，选模型后再选 low、medium、high、xhigh、max；没有档位后缀的模型只有「模型默认」，直接应用。默认档位为 high，没有 high 时取最高一档。补录模型只有「模型默认」，补录的 ID 原样传给 agy，可补录完整的 slug（如 `gemini-4-neon-xhigh`）。

**使用方式**：与 Claude Code 相同：发消息即开工，回复、工具步骤、用量和上下文占用（🧠）在卡片里流式显示；执行中可以直接发消息补充要求，消息立即交给正在运行的任务（与 Claude、Codex 一样换到新卡继续）；可以发图片让模型直接看图；agy 提问时群里出现与 Claude 相同的提问卡，点选或填写后继续执行。agy 用步骤清单跟踪多步任务时，卡片底部出现与 Codex 计划相同的「📋 当前计划」实时清单（进行中、完成、待办、跳过、失败），每次更新另留一份过程快照。等待超时转入后台的命令（含开发服务器之类的常驻命令）和原生子 Agent 一起显示在主卡页脚下的[后台进程和子代理](usage.md#后台进程和子代理)面板。命令结束后点「详情」可看输出。`hi`、`bl` 与单聊面板只统计仍在运行的任务。定时任务、后台任务与子 Agent 的管理、给子 Agent 发消息、工作流、网页搜索等工具按中文说明显示，agy 写给你看的实施计划、走查等产物在卡片里按 Markdown 展开（需要你确认的会注明，直接回复即可）。常驻命令结束或常驻的定时任务触发后，agy 会在没有新消息的情况下自己接着干：群里另开一张唤醒卡（`🔁 后台任务完成…` 或 `⏰ 定时任务触发…`）承载这段输出；这期间发的消息与执行中补充要求一样立即交给 agy（换到「📥 追加」新卡，agy 写完手头这段再回答），`stop` 照常打断。`stop` 打断本轮（agy 进程不退出，下一条消息直接继续），`kill`、`restart`、`clear`、`cm` 和 `hi` 照常使用，daemon 重启后自动恢复上一会话。切换模型或档位不重启进程：空闲时立即生效；执行中选 `agy models` 目录里的模型立即保存、从下一轮生效，新消息照常送达；执行中选补录模型则在本轮结束后交给 agy，确认后才保存、从下一轮生效，确认前按[选择与管理模型](#选择与管理模型)的“确认中”处理（新消息暂不送达，可用 `stop` 提前结束本轮），agy 不认的模型不保存。项目目录里的 `.mcp.json` 与 Claude Code 一样提供给 agy（stdio 服务）。Lodestar 的受管 Skill（如 `feishu-notify`）同步到 agy 读取的 `~/.gemini/config/skills`。进程已停时 `rs` 列出同目录的 Antigravity 历史会话，选中的会话在本群就地续接（agy 不能分叉，本群直接接着写这个会话）；已在别的群使用的会话不能续接。

**额度**：Lodestar 以只读方式运行本机的 `agy -p /usage`（与 agy 里的 `/usage`、`/quota` 相同，不启动 Agent 回合、不耗额度）。agy 按模型组计额度，同组模型共用 5 小时额度与周额度，消耗按 token 成本折算；Google 不公布具体数值，只给出剩余比例和重置时间。`hi` 与单聊面板每组的每个窗口各占一行，如 `Gemini 5h　▱▱▱▱▱▱ 8%　4.0h`、`Gemini 周　▱▱▱▱▱▱ 2%　7.0d`；百分比是已用，等于 100 减 agy 自己 `/usage` 显示的剩余百分比，重置时间与 agy 报告的一致。还没用过的组（agy 报告满额、没有重置时间）显示「未开始」：窗口在第一次使用时才开始计时，从那时起 5 小时/7 天后重置。账号档位（如 `Google AI Ultra`）显示在账号名后面：它只能从 agy 会话里读到，所以要等本机有 Antigravity 会话打开过（发过消息或续接过）之后的下一次额度刷新才出现。回复底部只显示当前模型所在组的窗口。付费账号的 G1 积分（额度用完后可用的积分）来自 `agy -p /credits`，显示为 `积分 N`；免费账号没有积分，不显示。未登录时额度显示 `MISS` 并附登录提示；出口地区不受支持时同样显示 `MISS` 与地区提示。额度在后台每 5 分钟刷新，每次回复结束后补查一次。

**排障**：

- `md` 中显示“未配置”：本机找不到 agy 命令，或已被 `enabled = false` 关闭；点 **启** 会回复具体原因。
- 模型目录显示 `MISS` 并提示 `authentication required`：在运行 Lodestar 的本机执行一次 `agy` 登录，或配置 API Key 模式，等待后台刷新（约 5 分钟）。
- 使用 API Key 模式时，`GEMINI_API_KEY` 必须出现在 Lodestar 服务进程的环境里（Lodestar 原样传给 agy，但不管理它）。

**当前限制**：Antigravity CLI 本身不能分叉或回退会话（无头模式拒绝 `/fork`、`/rewind`，官方 ACP 服务也没有 fork 能力），所以 `fk`、`bk` 不可用，`rs` 只能就地续接而不能另建分支。agy 自己唤醒的那段输出没有原生的结束信号，正文会先写上卡，汇报期间约 2 分钟没有新活动才收尾。若本轮刚启动了还在运行的非常驻后台命令或子 Agent，约 8 秒没有新活动就先收卡，等后台完成再通知。唤醒本身没有 token 用量（显示 `MISS`）。官方 ACP 不提供子 Agent 的过程与结果、网页搜索结果和后台任务管理的返回内容，卡片只显示调用本身；子 Agent 何时结束同样不报，按包含它的那一轮结束结算（agy 自己唤醒时启动的子 Agent，按之后一次唤醒推断为已结束，并在详情中写明是推断）。项目 `.mcp.json` 里的 http/sse 服务需要 agy 声明支持，否则启动时明确报错。Lodestar 不安装或更新 agy，由 agy 自行管理。实现细节见[后端说明](claude-agent-backend.md#antigravity-cli-后端)。

手动修改配置后需重启 daemon；群内账号启用和模型补录会自行重载相关配置。模型路由、配置优先级和后端差异见 [后端说明](claude-agent-backend.md)。
