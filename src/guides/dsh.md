# DeepSeek Harness

## 产品约定

- DSH 的 `deepseek-harness` 与 Claude 兼容的 `deepseek` 共用 DeepSeek 凭据和平台地址；`dsh-glm` 与 `glm` 共用 GLM Coding Plan 账号，前者通过原生 pi-ai 适配器接入。共享凭据只存一份，模型、effort 和可见性按 Agent 保留；旧配置冲突必须明确报错，任一 setup 入口均更新共享账号。运行时经更新器选择 latest，子进程需要 Node 22.19+（22.x）或 24+；`src/dsh-bridge.ts` 仅在该子进程加载。启动补丁按实际安装的 profile 判断是否已自带 ask-user 工具，避免重复注册；模型接入链需要的 credentials 服务保持启用，凭据仍只由环境变量注入。

## 实现约束

- 建立会话时，`DshProcess` 给 `initialize` 和 `session/open` 传统一的 10 分钟时限，主会话初始化总共最多等 10 分钟。查目录与历史列表仍走 30 秒的默认请求时限。
- DSH 通过 `dsh-runtime.ts` 启动当前安装的 Node runtime，`dsh-bridge.ts` 与该运行时从同一依赖树加载，只校验 Lodestar 自有通信协议，不硬编码上游版本。它直接调用原生 Agent/持久化/提问服务。恢复点与结果分别经过 flush；只以真实结束原因结算。取消原因须保持不可变，避免 Node fetch 附加 stack 后被原生日志拒绝。启动补丁按实际安装的 `@deepseek-ai/dsh-sdk-app/cordis.patch.yml` 判断 profile 是否已自带 ask-user 工具，已自带时不再插入同插件（重复注册会让 DSH 启动失败），读取不到时保留插入以兼容旧版；0.2.2 起模型接入链需要的 credentials 服务保持启用，凭据仍只由 Lodestar 环境变量注入，不写任何登录态。桥接的 `shutdown` 先取消根 Agent，再经 `subagents.drainDescendants([root])` 停掉整棵子 Agent 树（0.3 起运行时树归 subagent 服务所有，`agents.isOwnedBy` 已移除），最后释放根句柄；0.3 的委派子 Agent 一律后台运行，完成通知会唤醒空闲的根 Agent，按 DSH「继续执行」开卡。关闭依次 `shutdown`、关 stdin、SIGTERM、SIGKILL，确认 `close` 才算退出（spawn 失败同样以 `close` 收尾并清理启动目录）；Windows 上终止步骤结束进程树（node 可能是 shim）。
- DSH 模型能力和 effort 使用原生 LLM 服务解析，目录外模型也调用 `resolveModelInfo/resolveCallConfig`，不另设目录白名单。`dsh-glm` 将账号模型与补录项一起配置给 pi-ai，显式传递用户所选 reasoning_effort，不以安装时目录是否收录作为可用性门槛。同轮请求固定路由：0.3 在 step 准备时按原生 `agent.model` 选择固定路由，`agent/request` 不能再改路由，所以桥接用 `agent.model.select()` 记录 Lodestar 的选择——打开会话（含 resume/fork，覆盖日志里记录的旧选择）、空闲时切换与空闲时提交输入立即记录，执行中切换在根回合 `agent/turn-stopping` 时记录、从下一回合生效；session 写入不可重入，不能在 `session/event` 监听里调用。`LODESTAR_DSH_*` 由选定来源注入，不能串用 DeepSeek/GLM 凭据。`DSH_LODESTAR_AGENT_CONTEXT` 由 `dsh-runtime.ts` 在清洗环境之后按本次启动的 `LODESTAR_AGENT_URL/CAPABILITY` 注入（宿主环境遗留的同名变量由 `agent-env.ts` 丢弃），通过 ShellEnv 传给当前 Agent 及其原生后代，后续 Lodestar 调用继承相同的任务归属。`lodestar agent`（`agent-main.ts`）以本进程启动时注入的 `LODESTAR_AGENT_URL/CAPABILITY` 为准，两者都在时忽略 DSH 上下文（只可能是宿主遗留）；只有 DSH 上下文时须为 `{baseUrl, capability}` 且 baseUrl 是本机回环地址，否则报错。
- `dsh-glm` 与中转站 DSH 视图的模型由宿主声明，原生 `model/list` 只按声明和已安装的 DSH 给出显示名与档位、不联网，所以经 `declaredDshCatalog` 读取：声明（provider、地址、有哪些模型）、DSH 安装目录和 Node 命令都没变，就沿用本来源上次的结果，刷新只读接口目录、不再启动进程（实测每次约 1 秒）。结果按来源 id 记在模块内，不能记在来源实例上：每次刷新都新建实例（见 `token-sources.md`）。模型顺序、默认模型和 API Key 不参与比较：有的中转站每次返回的顺序都不同，排第一的又当默认模型。查询失败不记住；没装 DSH 时照常由查询报错。`deepseek-harness` 的目录可能来自网络，每次照查。
- 子代理的模型与推理强度从子会话 `request/header` 中的 `header.config.model` 和 `header.config.reasoningEffort` 读取，不从根会话推断。
- 目录外的 DSH 模型展示 effort 为 `MISS`（展示路径不抛错），启动该模型仍拒绝。
- DSH/SDK 子工具的返回值可能是内容块数组，写入后台任务详情的最近动作前须先规范成文本摘要。图片编码按字节判断，不能信任飞书下载文件的 `.png` 后缀。桥接致命错误不得伪装成预期退出。模型给出的工具参数不是合法 JSON 对象时不结束会话：0.3 将其归为 `INVALID_TOOL_ARGUMENTS` 并由原生重试请求、不产生工具调用；已记录的原生工具调用参数无法解析时，工具输入显示为 `{ raw: <原文> }`，回合继续。启动在创建临时启动目录后失败时删除该目录。
- DSH 的每条输入恰好结算一次（`dsh-process.ts` 的 `settleUnstarted`）：没能变成原生回合的输入（启动前就被 `stop`、附件图片读不出来、模型不支持图片）也要给出 result，否则这张卡和后面的卡都收不了尾；这类拒绝只结束本轮，会话继续可用。原生取消一轮时不一定先给结束事件，桥接在转发下一个根 `turn/start` 之前补发缺的 `settled`（`settleCancelled`）。
- DSH 两端按行传 JSON，一律经 `dshLine` 写出：Node `readline` 把 U+2028/U+2029 也当换行，正文里原样出现会把一条消息切成两半，所以写成转义。
