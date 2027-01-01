/**
 * 配置和状态路径：Unix 遵循 XDG，Windows 使用 APPDATA/LOCALAPPDATA。
 * LODESTAR_CONFIG_DIR、LODESTAR_DATA_DIR 优先于 XDG 和平台默认目录；
 * LODESTAR_CONFIG 可单独指定配置文件。运行状态统一放在 DATA_DIR。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { lodestarDataDir, managedClaudePluginDir, codexAccountsDir } from './data-dir.cjs'

const HOME = homedir()
const IS_WIN = process.platform === 'win32'

function pickDir(envOverride: string | undefined, xdgVar: string | undefined, fallback: string): string {
  if (envOverride) return envOverride
  if (xdgVar) return join(xdgVar, 'lodestar')
  return fallback
}

/** Default config dir: %APPDATA%\Lodestar on Windows, XDG path on
 * unix. APPDATA is set on every modern Windows session; manual
 * fallback covers the edge case where it's been stripped. */
function defaultConfigDir(): string {
  if (IS_WIN) return join(process.env.APPDATA ?? join(HOME, 'AppData', 'Roaming'), 'Lodestar')
  return join(HOME, '.config', 'lodestar')
}

export const CONFIG_DIR = pickDir(
  process.env.LODESTAR_CONFIG_DIR,
  process.env.XDG_CONFIG_HOME,
  defaultConfigDir(),
)

/** Shares platform/env resolution with npm's pre-build Skill cleanup. */
export const DATA_DIR = lodestarDataDir()

export const CONFIG_FILE = process.env.LODESTAR_CONFIG ?? join(CONFIG_DIR, 'config.toml')
export const PID_FILE = join(DATA_DIR, 'daemon.pid')
/** Legacy 单文件日志(append-only)。启动时 `src/log.ts` 把它一次性迁移
 * 成按日文件 `daemon-YYYY-MM-DD.log`(按本地日期,保留近 7 天),之后
 * 新日志只写按日文件;本路径仅作迁移源存在。 */
export const LOG_FILE = join(DATA_DIR, 'daemon.log')
export const SESSION_CHAT_MAP_FILE = join(DATA_DIR, 'session-chat-map.json')
export const SESSION_RESUME_MAP_FILE = join(DATA_DIR, 'session-resume-map.json')
/** Per-session branch baseline + backend-native turn checkpoints + durable pending Claude fork。
 *  fk/bk 用它列"用户输入前的分界点"；rs 历史由各 backend 自己发现。
 *  key = sessionName(主群名或 <project>*MMDD-HHMM / <project>*备注 临时群名)。 */
export const SESSION_TURNS_MAP_FILE = join(DATA_DIR, 'session-turns-map.json')
export const SESSION_MODEL_MAP_FILE = join(DATA_DIR, 'session-model-map.json')
/** Last real inbound user-message time per chat, used by Claude account reservations. */
export const SESSION_ACTIVITY_FILE = join(DATA_DIR, 'session-activity.json')
/** Exact chats created by the temporary-session runtime; required before `bye` may delete. */
export const TEMP_SESSION_LEASES_FILE = join(DATA_DIR, 'temp-session-leases.json')
/** 打开了自动 BTW（`btw on`）的群名列表。 */
export const AUTO_BTW_FILE = join(DATA_DIR, 'auto-btw.json')
/** Durable delegated-agent runs. Every state transition is written so completed
 * native sessions remain follow-up capable across daemon restarts. */
export const AGENT_RUNS_DIR = join(DATA_DIR, 'agent-runs')
/** Private local client credentials, rotated on daemon startup. Never injected into workers. */
export const AGENT_PROJECT_CLIENT_FILE = join(DATA_DIR, 'agent-project-client.json')
/** Provider-native session ids created by delegated agents. Main-session
 * history pickers exclude these ids so background work never pollutes rs/fk. */
export const AGENT_SESSION_IDS_FILE = join(DATA_DIR, 'agent-session-ids.json')
/** Daemon-owned Claude Agent SDK plugin. It mirrors every managed Skill so
 * injected TokenSources can load them without enabling user settings/env. */
export const MANAGED_CLAUDE_PLUGIN_DIR = managedClaudePluginDir()
/** Private Harness profiles, skills and native session persistence. */
export const DSH_HOME_DIR = join(DATA_DIR, 'dsh')
/** Named Codex credentials and per-group selections; the default account stays in native CODEX_HOME. */
export const CODEX_ACCOUNTS_DIR = codexAccountsDir()
export const CODEX_ACCOUNTS_FILE = join(DATA_DIR, 'codex-accounts.json')
export const CODEX_QUOTA_BLOCKS_FILE = join(DATA_DIR, 'codex-quota-blocks.json')
/** Named Claude subscriptions keep native credentials here; only explicit names are discovered. */
export const CLAUDE_ACCOUNTS_DIR = join(HOME, '.claude-accounts')
/** Private enrollment phases and identity revisions; never contains subscription credentials. */
export const CLAUDE_ACCOUNTS_FILE = join(DATA_DIR, 'claude-accounts.json')
/** Native session id → Claude subscription account id observed while that
 *  conversation ran. rs history shows it and an all-exhausted restart keeps the
 *  original account; names always come from the live account registry, so
 *  deleted/re-added accounts never show a stale label. Bounded. */
export const CLAUDE_SESSION_ACCOUNTS_FILE = join(DATA_DIR, 'claude-session-accounts.json')
/** Native session id → that conversation's task-list mirror (shown tasks, the
 *  highest cleared task id, when the list became all-completed). Claude Code keeps
 *  its task list per session on disk; this lets the card's overview survive daemon
 *  restarts that resume the same session. Display fields only, no task descriptions. Bounded. */
export const CLAUDE_TASK_LISTS_FILE = join(DATA_DIR, 'claude-task-lists.json')
/** Automatically updated, immutable Agent runtime installations and status. */
export const AGENT_RUNTIMES_DIR = join(DATA_DIR, 'agent-runtimes')
/** 真实窗口观测缓存:key = `<sourceId>:<model>`(如 `glm:GLM-5.3`),value = 窗口
 *  token 数(200000 / 1000000)。来源 = 每轮真实 turn 的 SDK modelUsage.contextWindow
 *  (CLI 按 [1m] 后缀记 1M)。仅使用 SDK 明确上报的数值，错误文本不构成容量观测。 */
export const CONTEXT_WINDOW_CACHE_FILE = join(DATA_DIR, 'context-window-cache.json')
/** 按月保存的设备 Token 日汇总与可重建的已扫描文件索引。 */
export const TOKEN_STATS_DIR = join(DATA_DIR, 'token-stats')
/** 最近一次单聊读数。只有公开型号、速率和校验当前范围的指纹。 */
export const tokenStatsPanelPath = (dir = TOKEN_STATS_DIR) => join(dir, 'panel-v1.json')
/** 统计报告和 TPM 共用的去标识化逐文件用量缓存，目录内无原文。 */
export const TOKEN_STATS_EVENTS_DIR = join(TOKEN_STATS_DIR, 'events-v1')
/** 原件事件与 Claude 解析断点共用清理规则，文件名只含各自命名空间的指纹。 */
export const tokenStatsEventPath = (dir: string, key: string) => join(dir, key + '.json')
export const TOKEN_STATS_PRICES_FILE = join(TOKEN_STATS_DIR, 'prices.json')
/** 群面板的七天原生会话归属，仅保留匹配用的指纹、后端和时间。 */
export const TOKEN_STATS_GROUPS_FILE = join(TOKEN_STATS_DIR, 'groups.json')
/** 尚未收到结束块的 Claude 计量，和已结算的月汇总分开。 */
export const tokenStatsOpenClaudePath = (dir = TOKEN_STATS_DIR) => join(dir, 'claude-open.json')
/** Claude 累计结算中没有逐次明细的部分，子代理明细到齐后可按会话替换。 */
export const tokenStatsClaudeBalancesPath = (dir = TOKEN_STATS_DIR) => join(dir, 'claude-balances.json')
/** Persisted registrations for `/notify` cards that carry interactive
 * buttons. Each entry binds a `notify_id` → caller-supplied loopback
 * callback URL + the original card params (so a click can rebuild the
 * card into a resolved state). Survives daemon restarts so a card the
 * user taps hours later still routes. Pruned to 7 days on load. */
export const NOTIFY_CALLBACKS_FILE = join(DATA_DIR, 'notify-callbacks.json')
/** Marker file written at shutdown listing the session names that
 * were still alive. The next daemon boot reads it
 * to auto-revive those sessions via `restart(true)` — bridges the
 * gap between systemctl-restart killing every child Codex process and
 * Lodestar's "you have to send a message to re-spawn it" default.
 * The daemon also refreshes it on session lifecycle changes so rapid
 * repeated restarts do not lose the revive list. */
export const ALIVE_MARKER_FILE = join(DATA_DIR, 'alive-on-shutdown.json')
/** One private receipt per cloud-file delivery; remote files are managed in their Feishu folder. */
export const FILE_DELIVERIES_DIR = join(DATA_DIR, 'file-deliveries')
/** Per-chat Drive folder bindings; legacy preferences are ignored during migration. */
export const FILE_DELIVERY_GROUPS_FILE = join(DATA_DIR, 'file-delivery-groups.json')
/** Unix-socket endpoint the daemon listens on for debug message
 * injection (see scripts/test-inject.ts). A real Feishu user sends
 * a `[DEBUG]…` text once to seed `DEBUG_CTX_FILE` with the target chat;
 * the sender open_id is held in daemon memory only. The injector then
 * POSTs `{text}` here and the daemon replays it through `handleMessage`
 * as if WS had delivered it. Created only for an explicit
 * `LODESTAR_DEBUG_SOCKET=1` Bun run, removed on shutdown; never
 * network-exposed. */
export const DEBUG_SOCK_FILE = join(DATA_DIR, 'debug.sock')
export const DEBUG_CTX_FILE = join(DATA_DIR, 'debug-context.json')
