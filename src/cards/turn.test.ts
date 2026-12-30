import { describe, expect, test } from 'bun:test'

import { consoleBodyElements, consoleCard, consoleProjectContent, consoleUsageContent, modelChangeStatusCard, modelCustomPromptCard, modelCustomResultPanelElement, modelEffortSelectionCard, modelResultCard, modelResultPanelElement, modelSelectionCard, providerSelectionCard, statusCard, streamingOffSettings, urgentPreview } from './console'
import {
  agentNoticeElement,
  askUserQuestionElement,
  contextCompactionElement,
  footerContextPercentLabel,
  footerTokenDetailLine,
  footerModelLabel,
  goalElement,
  goalDisplaySignature,
  mainConversationCard,
  planElement,
  planLiveElement,
} from './turn'
import { editBatchElement, readBatchElement, summarizeToolInput, toolCallElement, toolCallPermissionElement } from './tool'
import { TASK_LIST_VISIBLE_LIMIT } from './task-board'
import { CARD_JSON_SAFE_BYTES, sanitizeMarkdownForCardKit, serializedCardBytes } from './elements'

describe('main conversation card rendering', () => {
  test('narrow model row buttons use one character while wide actions keep full labels', () => {
    const model = { provider: 'claude' as const, sourceId: 'glm', model: 'GLM-test', displayName: 'GLM-test',
      efforts: [{ effort: 'high' as const, description: '', isDefault: true }] }
    const opts = { sessionName: 'test', panelId: 'p', sourceId: 'glm', editable: true, allowCustom: true,
      models: [model, { ...model, model: 'custom', origin: 'custom' as const }],
      pagination: { sourceId: 'glm', page: 1, totalPages: 3 } }
    const cards = [
      providerSelectionCard({ sessionName: 'test', panelId: 'p', providers: [
        { provider: 'claude', sourceId: 'glm', display: 'GLM', enabled: true, modelCount: 2 },
        { provider: 'dsh', sourceId: 'deepseek-harness', display: 'DeepSeek', enabled: false, modelCount: 0 },
      ] }),
      modelSelectionCard(opts), modelSelectionCard({ ...opts, mode: 'add' }),
      modelSelectionCard({ ...opts, editable: false }),
      modelEffortSelectionCard({ sessionName: 'test', panelId: 'p', model }),
      modelCustomPromptCard('test', 'GLM', 'p'),
    ]
    const labels: Record<string, string[]> = {}
    const visit = (value: any): void => {
      if (!value || typeof value !== 'object') return
      if (value.tag === 'button') {
        const kind = value.behaviors[0].value.kind
        ;(labels[kind] ??= []).push(value.text.content)
      }
      for (const child of Object.values(value)) visit(child)
    }
    cards.forEach(visit)
    for (const kind of ['provider_select', 'token_source_enable', 'model_select', 'model_add', 'model_remove', 'model_custom_remove', 'model_effort_select']) {
      expect(labels[kind].every(label => /^\p{Script=Han}$/u.test(label))).toBe(true)
    }
    expect(labels.model_custom_prompt).toEqual(['补录模型', '补录模型', '补录模型'])
    expect(labels.model_list_open).toEqual(['显示模型', '返回模型列表'])
    expect(labels.model_page).toContain('上一页')
    expect(labels.model_page).toContain('下一页')
    expect(labels.model_panel_cancel).toEqual(['取消'])
  })

  test('upstream rows hide while custom rows delete, and every editable source offers registration', () => {
    const card = modelSelectionCard({ sessionName: 'test', panelId: 'panel', sourceId: 'codex-sub', editable: true, allowCustom: true,
      models: [
        { provider: 'codex', sourceId: 'codex-sub', model: 'upstream', displayName: 'upstream', origin: 'upstream', efforts: [] },
        { provider: 'codex', sourceId: 'codex-sub', model: 'custom', displayName: 'custom', origin: 'custom', efforts: [], unavailableReason: 'MISS' },
      ] }) as any
    const rows = card.body.elements[0].elements.filter((e: any) => e.tag === 'column_set')
    expect(rows[0].columns[1].elements.at(-1).behaviors[0].value.kind).toBe('model_remove')
    expect(rows[0].columns[1].elements.at(-1).text.content).toBe('隐')
    expect(rows[1].columns[1].elements.at(-1).behaviors[0].value.kind).toBe('model_custom_remove')
    expect(rows[1].columns[1].elements.at(-1).text.content).toBe('删')
    const elements = card.body.elements[0].elements
    expect(elements[elements.indexOf(rows[0]) + 1]).toEqual({ tag: 'hr' })
    expect(rows[0].columns.every((column: any) => column.vertical_align === 'center')).toBe(true)
    expect(rows[0].columns[0].elements[0].content).toBe('**`upstream`**')
    expect(JSON.stringify(card)).toContain('model_custom_prompt')
  })

  test('relay site panels offer no registration, and model text stays literal', () => {
    const relay = modelSelectionCard({ sessionName: 'test', panelId: 'p', sourceId: 'relay:site:codex', editable: false, allowCustom: false,
      models: [{ provider: 'codex', sourceId: 'relay:site:codex', model: 'gpt-x', displayName: 'gpt-x', efforts: [] }] }) as any
    expect(JSON.stringify(relay)).not.toContain('model_custom_prompt')
    expect(JSON.stringify(relay)).not.toContain('补录')

    const tag = '<at id=all></at>'
    const injected = modelSelectionCard({ sessionName: 'test', panelId: 'p', sourceId: 's', editable: false, allowCustom: false,
      models: [{ provider: 'codex', sourceId: 's', model: `x\` ${tag} \`y`, displayName: `x\` ${tag} \`y`, efforts: [] }] }) as any
    const row = injected.body.elements[0].elements.find((e: any) => e.tag === 'column_set')
    // Backticks leave the code span as the entity Feishu documents; the tag stays inside code.
    expect(row.columns[0].elements[0].content).toBe(`**\`x\`&#96;\` ${tag} \`&#96;\`y\`**`)
    const result = modelCustomResultPanelElement(false, `foo\` ${tag}`, `刷新失败：${tag}`) as any
    expect(result.elements[0].content).toBe(`❌ \`foo\`&#96;\` ${tag}\` 未加入 — 刷新失败：&lt;at id=all&gt;&lt;/at&gt;`)
    const provider = providerSelectionCard({ sessionName: 'test', panelId: 'p', providers: [{ provider: 'codex', sourceId: 'relay:s:codex',
      display: 'S', enabled: true, modelCount: 0, catalogStatus: 'failed', catalogError: `HTTP 500: ${tag}`, relaySite: true }] })
    expect(JSON.stringify(provider)).toContain('模型目录 MISS：HTTP 500: &lt;at id=all&gt;&lt;/at&gt;')
  })
  test('every footer uses the same agent and model identity format', () => {
    expect(footerModelLabel('claude', 'claude:GLM-5.3[1m]', 'max')).toBe('claude · GLM-5.3/max')
    expect(footerModelLabel('codex', 'gpt-5.6-sol', 'xhigh')).toBe('codex · gpt-5.6-sol/xhigh')
    expect(footerModelLabel('dsh', 'glm-5.3', 'high')).toBe('dsh · glm-5.3/high')
    expect(footerModelLabel('claude', 'xiaomi/mimo-v2.5-pro', 'default')).toBe('claude · xiaomi/mimo-v2.5-pro/default')
    expect(footerModelLabel('dsh', null, null)).toBe('dsh · MISS/MISS')
    expect(footerModelLabel('agy', 'gemini-4-neon', 'xhigh')).toBe('agy · gemini-4-neon/xhigh')
    expect(footerModelLabel('agy', 'gemini-pro-orchestrator-neon', 'default')).toBe('agy · gemini-pro-orchestrator-neon/default')
  })

  test('MD gives agent groups distinct headers and containers while preserving source actions', () => {
    const card = providerSelectionCard({ sessionName: 'test', panelId: 'p', providers: [
      { provider: 'dsh', sourceId: 'dsh-glm', display: 'GLM Coding Plan', enabled: true, modelCount: 10 },
      { provider: 'claude', sourceId: 'openrouter', display: 'OpenRouter', enabled: true, modelCount: 9 },
      { provider: 'codex', sourceId: 'codex-sub', display: 'Codex 订阅', enabled: true, modelCount: 3 },
      { provider: 'claude', sourceId: 'glm', display: 'GLM Coding Plan', enabled: true, modelCount: 10 },
      { provider: 'agy', sourceId: 'agy', display: 'Antigravity', enabled: true, modelCount: 5 },
    ] }) as any
    const elements = card.body.elements[0].elements
    const groups = elements.filter((e: any) => e.tag === 'collapsible_panel')
    expect(groups.map((e: any) => e.header.title.content)).toEqual(['**Agent · Claude Code**', '**Agent · Codex**', '**Agent · DeepSeek Harness**', '**Agent · Antigravity CLI**'])
    expect(groups.every((e: any) => e.expanded && e.header.background_color === 'blue-50' && e.border.color === 'blue-100')).toBe(true)
    expect(groups.map((e: any) => e.element_id)).toEqual(['model_agent_claude', 'model_agent_codex', 'model_agent_dsh', 'model_agent_agy'])
    expect(groups.flatMap((g: any) => g.elements).map((e: any) => e.columns[1].elements[0].behaviors[0].value.source_id))
      .toEqual(['openrouter', 'glm', 'codex-sub', 'dsh-glm', 'agy'])
    expect(groups.at(-1).elements[0].columns[1].elements[0].behaviors[0].value.provider).toBe('agy')
  })

  test('a missing agy command shows the Antigravity row as unconfigured with the enable button', () => {
    const card = providerSelectionCard({ sessionName: 'test', panelId: 'p', providers: [
      { provider: 'agy', sourceId: 'agy', display: 'Antigravity', enabled: false, modelCount: 0 },
    ] }) as any
    const [group] = card.body.elements[0].elements.filter((e: any) => e.tag === 'collapsible_panel')
    expect(group.header.title.content).toBe('**Agent · Antigravity CLI**')
    expect(group.elements[0].columns[0].elements[0].content).toBe('⚙️ **Antigravity** · 未配置')
    expect(group.elements[0].columns[1].elements[0].behaviors[0].value).toEqual({ kind: 'token_source_enable', source_id: 'agy' })
  })
  test('starts with a stable footer status element and no disposable ticker', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 1,
      effort: 'xhigh',
      kind: 'user_message',
      userInputs: [],
    }) as any

    const ids = card.body.elements.map((el: any) => el.element_id).filter(Boolean)
    expect(ids).toEqual(['footer'])
    expect(card.body.elements[0].content).toBe('Waiting...(0s)')
    expect(card.header).toBeUndefined()
    expect(JSON.stringify(card)).not.toContain('ticker')
  })

  test('marks bare prompt cold starts in the user input panel header', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 1,
      kind: 'user_message',
      userInputs: ['直接做一下'],
      directStart: true,
    }) as any

    expect(card.header).toBeUndefined()
    expect(card.body.elements[0].header.title.content).toBe('📥 收到 (1) 🚀')
  })

  test('names the account assignment after the cold-start marker', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 1,
      provider: 'claude',
      kind: 'user_message',
      userInputs: ['直接做一下'],
      directStart: true,
      accountLabel: 'Claude·默认',
    }) as any

    expect(card.body.elements[0].header.title.content).toBe('📥 收到 (1) 🚀 · 账号 Claude·默认')
    // The panel is still the replaceable user_input element Session redraws
    // once the startup settles on the real account.
    expect(card.body.elements[0].element_id).toBe('user_input')
    expect(card.body.elements[0].elements.map((element: any) => element.content)).toEqual(['直接做一下'])
  })

  test('regular turns never carry an account label in the input header', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 2,
      provider: 'claude',
      kind: 'user_message',
      userInputs: ['继续做一下'],
      accountLabel: 'Claude·默认',
    }) as any

    expect(card.body.elements[0].header.title.content).toBe('📥 收到 (1) #2')
  })

  test('shows the turn number for non-cold-start user turns', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 2,
      kind: 'user_message',
      userInputs: ['继续做一下'],
    }) as any

    expect(card.header).toBeUndefined()
    expect(card.body.elements[0].header.title.content).toBe('📥 收到 (1) #2')
  })

  test('renders a scheduled wakeup banner without exposing the full cron prompt', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 3,
      provider: 'claude',
      kind: 'scheduled_wakeup',
      userInputs: [],
    }) as any

    expect(card.body.elements[0].content).toContain('⏰ 定时任务触发')
    expect(card.body.elements[0].content).toContain('Claude')
    expect(card.body.elements.map((element: any) => element.element_id).filter(Boolean)).toEqual(['footer'])
  })

  test('a supplemental card shows its new inputs without claiming a new task or capacity overflow', () => {
    const card = mainConversationCard({ sessionName: 'probe', turn: 3, kind: 'user_steering',
      userInputs: ['补充第一点', '补充第二点'] }) as any
    expect(card.body.elements[0].header.title.content).toBe('📥 追加 (2) #3')
    expect(card.body.elements[0].elements.map((element: any) => element.content)).toEqual(['补充第一点', '补充第二点'])
    expect(card.body.elements.map((element: any) => element.element_id)).toEqual(['user_input', 'footer'])
    expect(JSON.stringify(card)).not.toContain('前卡写满')
  })

  test('the user preview bounds sanitized bytes, closes code fences and keeps the complete source untouched', () => {
    const raw = '大段输入\n```txt\n' + '中🐈"\\'.repeat(6_000)
    const userInputs = [raw]
    const card = mainConversationCard({ sessionName: 'project', turn: 1, userInputs }) as any
    expect(userInputs).toEqual([raw])
    const preview = card.body.elements[0].elements[0].content
    expect(preview).toContain('大段输入')
    expect(preview).toContain('\n```\n\n_输入预览过长，已截断。_')
    expect(preview).not.toMatch(/[\uD800-\uDFFF]/u)
    expect(serializedCardBytes(card)).toBeLessThan(CARD_JSON_SAFE_BYTES)
    const escaped = mainConversationCard({ sessionName: 'project', turn: 1, userInputs: ['<>&'.repeat(4_000)] })
    expect(JSON.stringify(escaped)).toContain('输入预览过长')
    expect(serializedCardBytes(escaped)).toBeLessThan(CARD_JSON_SAFE_BYTES)
  })

  test('a burst of small steering messages stays within the component limit without losing messages', () => {
    const userInputs = Array.from({ length: 300 }, (_, i) => `消息 #${i + 1}`)
    const card = mainConversationCard({ sessionName: 'project', turn: 1, kind: 'user_steering', userInputs }) as any
    const panel = card.body.elements[0]
    expect(panel.header.title.content).toBe('📥 追加 (300) #1')
    expect(panel.elements).toEqual([{ tag: 'markdown', content: userInputs.join('\n\n') }])
  })

  test('user input panel neutralizes markdown image syntax that would break card creation', () => {
    // Card Kit 把 `![alt](url)` 解析成 image 并拿 url 当 img_key;外链 URL
    // 被服务端拒(ErrCode 200570 invalid image keys),整张卡 create 失败。
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 1,
      kind: 'user_message',
      userInputs: ['看这张 ![logo](https://res.mail.qq.com/x/test_pic_msg1.png) 怎么样'],
    }) as any
    const md = card.body.elements[0].elements[0].content

    expect(md).not.toMatch(/!\[/) // 不残留会被解析成 image 的语法
    expect(md).toContain('https://res.mail.qq.com/x/test_pic_msg1.png') // 地址仍可见
    expect(md).toContain('logo') // alt 文本保留
  })

  test('user input panel shows bare image url when alt text is empty', () => {
    const card = mainConversationCard({
      sessionName: 'probe',
      turn: 1,
      kind: 'user_message',
      userInputs: ['![](https://res.mail.qq.com/x/test_pic_msg1.png)'],
    }) as any
    const md = card.body.elements[0].elements[0].content

    expect(md).not.toMatch(/!\[/)
    expect(md).toContain('https://res.mail.qq.com/x/test_pic_msg1.png')
  })

  test('card-full continuation banner labels the actual backend', () => {
    const codexCard = mainConversationCard({
      sessionName: 'probe',
      turn: 2,
      kind: 'card_full',
    }) as any
    expect(codexCard.body.elements[0].content).toContain('同一轮 Codex')

    const claudeCard = mainConversationCard({
      sessionName: 'probe',
      turn: 2,
      provider: 'claude',
      kind: 'card_full',
    }) as any
    expect(claudeCard.body.elements[0].content).toContain('同一轮 Claude')

    const dshCard = mainConversationCard({
      sessionName: 'probe',
      turn: 2,
      provider: 'dsh',
      kind: 'card_full',
    }) as any
    expect(dshCard.body.elements[0].content).toContain('同一轮 DeepSeek Harness')
    expect(dshCard.body.elements[0].content).not.toContain('Codex')
  })

  test('status cards render one visible status line without a header', () => {
    const card = statusCard({
      sessionName: 'probe',
      title: 'restart',
      status: '🔁 重启 Codex (0s)',
    }) as any

    expect(card.header).toBeUndefined()
    expect(card.body.elements[0].element_id).toBe('footer')
    expect(card.body.elements[0].content).toBe('🔁 重启 Codex (0s)')
    expect(card.body.elements[0].content).not.toContain('restart')
  })

  test('standalone hi elements satisfy the Card Kit 20-character ID limit', () => {
    const elements = consoleBodyElements({ sessionName: 'probe', status: 'idle' }) as any[]
    for (const element of elements) expect(element.element_id).toMatch(/^[A-Za-z][A-Za-z0-9_]{0,19}$/)
    expect(new Set(elements.map(element => element.element_id)).size).toBe(elements.length)
  })

  test('group hi says when auto BTW is on, and nothing when it is off', () => {
    const lines = (autoBtw?: boolean) => consoleProjectContent({ sessionName: 'probe', status: 'idle', autoBtw }).split('\n')
    expect(lines(true).slice(3)).toEqual(['**自动 BTW**　已打开 · 每条消息单独开群'])
    expect(lines()).toHaveLength(3)
  })

  test('group hi shows only this project and can replace a status card footer in place', () => {
    const usage = { state: 'ok' as const, windows: [{ kind: 'weekly', label: '周配额', percent: 24, resetsAt: null }] }
    const elements = consoleBodyElements({
      sessionName: 'probe',
      status: 'working',
      provider: 'codex',
      model: 'gpt-5-codex',
      effort: 'xhigh',
      worktreeInstructionNotice: '已载入wt特殊约定',
      uptimeMs: 65_000,
      workload: { background: 0, subagents: 0 },
      account: { id: 'codex:work', label: 'Codex·工作订阅', usage },
    }, 'footer') as any[]

    expect(elements).toHaveLength(2)
    expect(elements[0]).toEqual({ tag: 'markdown', element_id: 'footer', content: [
      '**状态**　⚙️ 工作中 · 已运行 1m',
      '**模型**　Codex · `gpt-5-codex/xhigh`',
      '**账号**　Codex·工作订阅',
      '已载入wt特殊约定',
    ].join('\n') })

    expect(elements[1].element_id).toBe('console_usage')
    expect(elements[1].tag).toBe('collapsible_panel')
    expect(elements[1].expanded).toBe(true)
    expect(elements[1].elements).toHaveLength(1)
    expect(elements[1].elements[0].content).toContain('24%')

    // No other project, host or other account: those are in the 1:1 panel.
    const body = JSON.stringify(elements)
    for (const absent of ['活跃项目', '主机', '负载', '全部账号', 'console_projects', 'console_host', '活跃上下文', '上一轮', '累计', 'thread']) {
      expect(body).not.toContain(absent)
    }
    const card = consoleCard({ sessionName: 'probe', status: 'awaiting_permission' }) as any
    expect(card.header.title.content).toBe('🌟 Lodestar · probe')
    expect(card.header.template).toBe('orange')
    expect(card.body.elements.map((element: any) => element.element_id)).toEqual(['console_project', 'console_usage'])
  })

  test('the status line counts background work right after the status, then the uptime', () => {
    const status = (opts: object) => consoleProjectContent({ sessionName: 'probe', status: 'idle', ...opts }).split('\n')[0]
    expect(status({ uptimeMs: 65_000, workload: { background: 2, subagents: 1 } })).toBe('**状态**　🟢 空闲 · 🤖1·⏳2 · 已运行 1m')
    // Nothing running beside the main turn adds nothing.
    expect(status({ workload: { background: 0, subagents: 0 } })).toBe('**状态**　🟢 空闲')
    expect(status({ status: 'working', workload: { background: null, subagents: 0 } })).toBe('**状态**　⚙️ 工作中 · ⏳MISS')
    expect(status({ status: 'awaiting_permission' })).toBe("**状态**　🔐 <font color='orange'>等审批</font>")
    expect(status({ status: 'stopped' })).toBe('**状态**　⚪ 未运行')
    // Uptimes share the quota countdown format: seconds, whole minutes, then one decimal hours or days (never "3d 0h").
    const MIN = 60_000, HOUR = 3600_000, DAY = 86400_000
    for (const [uptimeMs, shown] of [[8_000, '8s'], [59_900, '59s'], [40 * MIN, '40m'], [2 * HOUR + 5 * MIN, '2.1h'], [3 * DAY, '3.0d']] as const) {
      expect(status({ uptimeMs })).toBe(`**状态**　🟢 空闲 · 已运行 ${shown}`)
    }
  })

  test('the account line names the account the process actually runs on, written like the 1:1 quota rows', () => {
    const account = (opts: object) => consoleProjectContent({ sessionName: 'probe', status: 'idle', ...opts }).split('\n')[2]
    const usage = { state: 'not_applicable' as const, windows: [] }
    expect(account({ account: { id: 'claude:x', label: 'Claude·a*b_[c]', usage } })).toBe('**账号**　Claude·a&#42;b&#95;&#91;c&#93;')
    expect(account({ account: { id: 'glm', label: 'GLM', usage } })).toBe('**账号**　GLM')
    // No settled account yet, or no process at all.
    expect(account({ account: null })).toBe('**账号**　未确定')
    expect(account({ account: null, status: 'stopped' })).toBe('**账号**　未启动')
  })

  test('the model line names the Agent for every backend', () => {
    const model = (opts: object) => consoleProjectContent({ sessionName: 'probe', status: 'idle', ...opts }).split('\n')[1]
    expect(model({ provider: 'codex', model: 'gpt-5-codex', effort: 'xhigh' })).toBe('**模型**　Codex · `gpt-5-codex/xhigh`')
    expect(model({ provider: 'claude', model: 'claude:default', effort: 'high' })).toBe('**模型**　Claude · `claude:default/high`')
    expect(model({ provider: 'dsh', effort: 'high' })).toBe('**模型**　DeepSeek Harness · `强度 high`')
    expect(model({})).toBe('**模型**　`未就绪`')
  })

  test('model pagination carries the source and panel identity on navigation buttons', () => {
    const card = modelSelectionCard({ sessionName: 'probe', panelId: 'page-panel', models: [],
      pagination: { sourceId: 'openrouter', page: 1, totalPages: 3 } }) as any
    const pager = card.body.elements[0].elements.find((element: any) => element.tag === 'column_set')
    expect(pager.columns.map((column: any) => column.elements[0].behaviors[0].value)).toEqual([
      { kind: 'model_page', source_id: 'openrouter', panel_id: 'page-panel', page: 0 },
      { kind: 'model_page', source_id: 'openrouter', panel_id: 'page-panel', page: 2 },
    ])
  })

  test('model command uses separate model and effort levels in one replaceable panel', () => {
    const currentModel = {
      model: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      description: 'coding model',
      selected: true,
      efforts: [
        { effort: 'high', selected: true },
        { effort: 'xhigh', isDefault: true },
      ],
    }
    const card = modelSelectionCard({
      sessionName: 'probe',
      panelId: 'panel-1',
      currentModel: 'gpt-5-codex',
      currentEffort: 'high',
      models: [currentModel],
    }) as any

    const panel = card.body.elements[0]
    expect(panel.element_id).toBe('model_panel')
    expect(panel.elements[0].content).toContain('`gpt-5-codex/high`')
    expect(panel.elements[1].columns[1].elements[0].text.content).toBe('选')
    expect(panel.elements[1].columns[1].elements[0].text.content).toHaveLength(1)
    expect(panel.elements[1].columns[1].elements[0].behaviors[0].value).toEqual({
      kind: 'model_select',
      panel_id: 'panel-1',
      model: 'gpt-5-codex',
      display_name: 'GPT-5 Codex',
      is_default: false,
      efforts: [
        { effort: 'high', description: '', is_default: false },
        { effort: 'xhigh', description: '', is_default: true },
      ],
    })

    const effortCard = modelEffortSelectionCard({
      sessionName: 'probe',
      panelId: 'panel-1',
      currentModel: 'gpt-5-codex',
      currentEffort: 'high',
      model: currentModel,
    }) as any
    const effortPanel = effortCard.body.elements[0]
    expect(effortPanel.header.title.content).toBe('选择 effort')
    expect(effortPanel.elements[1].columns[1].elements[0].text.content).toBe('选')
    expect(effortPanel.elements[1].columns[1].elements[0].behaviors[0].value).toEqual({
      kind: 'model_effort_select',
      panel_id: 'panel-1',
      model: 'gpt-5-codex',
      effort: 'high',
    })
    expect(effortPanel.elements[2].columns[1].elements[0].behaviors[0].value.effort).toBe('xhigh')

    const resultPanel = modelResultPanelElement({
      sessionName: 'probe',
      model: 'gpt-5-codex',
      effort: 'xhigh',
      scope: '下一轮开始使用。',
    }) as any
    expect(resultPanel.element_id).toBe('model_panel')
    expect(resultPanel.elements[0].content).toContain('`gpt-5-codex/xhigh`')

    const savedCard = modelResultCard({
      sessionName: 'probe',
      model: 'gpt-5-codex',
      effort: 'xhigh',
      scope: '下一轮开始使用。',
    }) as any
    expect(savedCard.header.template).toBe('green')
    expect(savedCard.body.elements[0].header.title.content).toBe('选择已保存')
  })

  test('pending and incomplete model changes cannot look like saved selections', () => {
    const pending = modelChangeStatusCard('probe', true, '正在等待确认') as any
    expect(pending.header.template).toBe('orange')
    expect(pending.body.elements[0].header.title.content).toBe('模型设置确认中')
    expect(JSON.stringify(pending)).not.toContain('已保存')
    const failed = modelChangeStatusCard('probe', false, '模型已切换，档位未确认：HTTP 503') as any
    expect(failed.header.template).toBe('red')
    expect(failed.body.elements[0].header.title.content).toBe('模型设置未完成')
    expect(JSON.stringify(failed)).toContain('HTTP 503')
  })

  test('model command card carries provider only for Claude backend actions', () => {
    const claudeModel = {
      provider: 'claude' as const,
      model: 'claude:default',
      displayName: 'Claude Code',
      description: 'local Claude Code backend',
      selected: true,
      efforts: [
        { effort: 'high', selected: true, isDefault: true },
        { effort: 'max' },
      ],
    }
    const card = modelSelectionCard({
      sessionName: 'probe',
      panelId: 'panel-claude',
      currentModel: 'claude:default',
      currentEffort: 'high',
      models: [claudeModel],
    }) as any
    expect(card.body.elements[0].elements[1].columns[1].elements[0].behaviors[0].value).toMatchObject({
      kind: 'model_select',
      panel_id: 'panel-claude',
      provider: 'claude',
      model: 'claude:default',
    })
    const effortCard = modelEffortSelectionCard({
      sessionName: 'probe',
      panelId: 'panel-claude',
      currentModel: 'claude:default',
      currentEffort: 'high',
      model: claudeModel,
    }) as any
    expect(effortCard.body.elements[0].elements[1].columns[1].elements[0].behaviors[0].value).toMatchObject({
      kind: 'model_effort_select',
      provider: 'claude',
      model: 'claude:default',
      effort: 'high',
    })
  })

  test('model command groups Codex models and Claude backends when both exist', () => {
    const card = modelSelectionCard({
      sessionName: 'probe',
      panelId: 'panel-mixed',
      currentModel: 'gpt-5-codex',
      currentEffort: 'high',
      models: [
        {
          provider: 'codex',
          model: 'gpt-5-codex',
          displayName: 'GPT-5 Codex',
          efforts: [{ effort: 'high' }],
        },
        {
          provider: 'claude',
          model: 'claude:default',
          displayName: 'Claude Code',
          efforts: [{ effort: 'max' }],
        },
      ],
    }) as any

    const elements = card.body.elements[0].elements
    expect(elements[1].content).toBe('**Codex**')
    expect(elements[3].content).toBe('**Claude Code 后端**')
    expect(elements[4].columns[1].elements[0].behaviors[0].value).toMatchObject({
      provider: 'claude',
      model: 'claude:default',
    })
  })

  test.each([
    [0, '0s'],
    [12.34, '12.3s'],
    [45, '45s'],
    [60, '1m'],
    [90, '1.5m'],
    [3600, '1h'],
    [10800, '3h'],
    [11520, '3.2h'],
    [90000, '25h'],
  ])('chat-list summary formats %s seconds as %s with turn output', (durationSec, label) => {
    const settings = streamingOffSettings({
      durationSec,
      outputTokens: 420,
    }) as any

    expect(settings.config.summary.content).toBe(`✅ · ⏱ ${label} · 📶 420`)
  })

  test('the completed chat-list preview adds live work, omits zero counts and preserves an unavailable count', () => {
    const summary = (subagents: number, background: number | null) =>
      (streamingOffSettings({ durationSec: 8, outputTokens: 420, workload: { subagents, background } }) as any)
        .config.summary.content
    expect(summary(2, 1)).toBe('✅ · ⏱ 8s · 📶 420 · 🤖2·⏳1')
    expect(summary(0, 1)).toBe('✅ · ⏱ 8s · 📶 420 · ⏳1')
    expect(summary(1, 0)).toBe('✅ · ⏱ 8s · 📶 420 · 🤖1')
    expect(summary(0, 0)).toBe('✅ · ⏱ 8s · 📶 420')
    expect(summary(0, null)).toEndWith('⏳MISS')
  })

  test('a notice box is an orange frame without a fill or a click, with a bell next to bold words read literally', () => {
    const box = agentNoticeElement('改完了 *别删* <at id=all></at>\n`rm`', 'assistant_3') as any
    expect(box).toMatchObject({ tag: 'interactive_container', element_id: 'assistant_3', has_border: true, border_color: 'orange-400', behaviors: [] })
    expect(box.background_style).toBeUndefined()
    expect(box.elements).toHaveLength(1)
    expect(box.elements[0].columns.map((column: any) => [column.width, column.elements])).toEqual([
      ['auto', [{ tag: 'markdown', content: '🔔', text_size: 'heading-4' }]],
      ['weighted', [{
        tag: 'markdown',
        content: "<font color='orange-500'>**改完了 &#42;别删&#42; &#60;at id=all&#62;&#60;/at&#62; &#96;rm&#96;**</font>",
        text_size: 'heading-4',
      }]],
    ])
  })

  test('an urgent preview says its words first and names the whole group at the end of the first line', () => {
    expect(urgentPreview('feishu[fix-bell]*修铃铛', '测试全部通过')).toBe('测试全部通过（feishu[fix-bell]*修铃铛）')
    expect(urgentPreview('feishu', '⚠️ 异常退出：第一行\n第二行')).toBe('⚠️ 异常退出：第一行（feishu）\n第二行')
  })

  test('usage panel shows MISS for missing percentages and no stale badge', () => {
    const content = consoleUsageContent({
      state: 'ok',
      subscriptionType: 'Pro',
      fiveHour: {
        percent: null,
        resetsAt: new Date(Date.now() + 60 * 60 * 1000),
        durationMins: 300,
      },
      weekly: {
        percent: 0,
        resetsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        durationMins: 7 * 24 * 60,
      },
      fetchedAt: Date.now() - 10 * 60 * 1000,
    })

    expect(content).toContain('ChatGPT Pro')
    expect(content).toContain('5h　MISS')
    expect(content).toContain('7d　0%')
    expect(content).not.toContain('缓存')
    expect(content).not.toContain('~')
  })
})

describe('plan and goal rendering', () => {
  test('formats footer context as a percentage', () => {
    expect(footerContextPercentLabel(35_211, 258_000)).toBe('9% · 35K/258K')
    expect(footerContextPercentLabel(35_211, null)).toBe('--')
    expect(footerContextPercentLabel(null, 258_000)).toBeNull()
  })

  test('formats compact footer token detail line with one shared meaning', () => {
    // Codex: input_tokens 已含缓存命中,入 = 新增输入(扣除缓存复读)。
    expect(footerTokenDetailLine({
      input_tokens: 4_900,
      cache_read_input_tokens: 4_400,
      output_tokens: 420,
    }, 'codex')).toBe('└ 入 500 ｜ 缓 4.4k ｜ 出 420')
    // Claude/DSH: input_tokens 不含缓存命中,缓存写入并入入。
    expect(footerTokenDetailLine({
      input_tokens: 500,
      cache_creation_input_tokens: 4_400,
      output_tokens: 420,
    }, 'claude')).toBe('└ 入 4.9k ｜ 缓 -- ｜ 出 420')
    expect(footerTokenDetailLine({
      input_tokens: 28,
      cache_read_input_tokens: 16_448,
      cache_creation_input_tokens: 3_000,
      output_tokens: 91,
    }, 'dsh')).toBe('└ 入 3k ｜ 缓 16k ｜ 出 91')
  })

  test('shows placeholders when footer token detail fields are missing', () => {
    expect(footerTokenDetailLine(null)).toBe('└ 入 -- ｜ 缓 -- ｜ 出 --')
  })

  test('renders context compaction pending panel', () => {
    const el = contextCompactionElement(1, {
      threadId: 'thread-123',
      turnId: 'turn-456',
      itemId: 'item-789',
      phase: 'start',
      sourceMethod: 'item/started',
      sourceType: 'contextCompaction',
    }, 'context_compact_1') as any

    expect(el.element_id).toBe('context_compact_1')
    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(false)
    expect(el.header.title.content).toContain('⏳ 🚨 上下文压缩 #2')
    const body = el.elements[0].content
    expect(body).toBe('压缩中...')
  })

  test('renders completed compaction with duration and no summary placeholder', () => {
    const el = contextCompactionElement(0, {
      phase: 'end',
      sourceType: 'contextCompaction',
      startedAtMs: 1780541325287,
      completedAtMs: 1780541433236,
    }, 'context_compact_0') as any

    expect(el.header.title.content).toContain('✅ 🚨 上下文压缩 #1 · 耗时 1.8m')
    expect(el.header.title.content).not.toContain('结束压缩')
    expect(el.elements[0].content).toBe('**来源**: contextCompaction')
  })

  test('renders completed compaction details when compact boundary fields exist', () => {
    const el = contextCompactionElement(0, {
      phase: 'event',
      sourceType: 'compact_boundary',
      trigger: 'auto',
      preTokens: 128_400,
    }, 'context_compact_0') as any

    const body = el.elements[0].content
    expect(body).toContain('**触发**: auto')
    expect(body).toContain('**压缩前**: 128k tokens')
    expect(body).toContain('**来源**: compact_boundary')
  })

  test('renders completed compaction without summary fields explicitly', () => {
    const el = contextCompactionElement(0, {
      phase: 'end',
      sourceType: 'contextCompaction',
      itemId: 'compact-1',
    }, 'context_compact_0') as any

    const body = el.elements[0].content
    expect(el.header.title.content).toContain('✅ 🚨 上下文压缩 #1')
    expect(body).toContain('**来源**: contextCompaction')
    expect(body).not.toContain('MISS')
  })

  test('renders authoritative turn plan statuses', () => {
    const el = planElement([
      { step: '读取 app-server 协议', status: 'completed' },
      { step: '接入 plan 通知', status: 'inProgress' },
      { step: '补测试', status: 'pending' },
    ], '按当前协议渲染。', '', 'plan_update_0') as any

    const body = el.elements[0].content
    expect(el.element_id).toBe('plan_update_0')
    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(false)
    expect(el.header.title.content).toBe('📋 计划更新 · 3 项 · 1 进行中 · 1 完成 · 1 待办')
    expect(body).toContain('**📋 当前计划**')
    expect(body).toContain('按当前协议渲染。')
    expect(body).toContain('- ✅ 读取 app-server 协议')
    expect(body).toContain('- 🔄 接入 plan 通知')
    expect(body).toContain('- ☐ 补测试')

    const timelineEl = planElement([{ step: '同步显示更新', status: 'inProgress' }], null, '', 'plan_update_3') as any
    expect(timelineEl.element_id).toBe('plan_update_3')
  })

  test('renders plan draft before authoritative plan lands', () => {
    const el = planElement([], null, '1. 探查代码\n2. 修改卡片', 'plan_update_draft') as any
    const body = el.elements[0].content

    expect(el.element_id).toBe('plan_update_draft')
    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(false)
    expect(el.header.title.content).toBe('📋 计划草稿')
    expect(body).toContain('正在生成计划草稿')
    expect(body).toContain('1. 探查代码')
    expect(body).toContain('2. 修改卡片')
  })

  test('planLiveElement — 实时计划面板(常驻末尾,默认展开,统计 header)', () => {
    const el = planLiveElement([
      { step: '读取协议', status: 'completed' },
      { step: '接入通知', status: 'inProgress' },
    ], '按当前协议渲染。', 'plan_live') as any

    expect(el.element_id).toBe('plan_live')
    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(true) // 与 timeline 快照(expanded:false)的关键区别
    expect(el.header.title.content).toBe('📋 当前计划 · 2 项 · 1 进行中 · 1 完成')
    const body = el.elements[0].content
    expect(body).toContain('**📋 当前计划**')
    expect(body).toContain('按当前协议渲染。')
    expect(body).toContain('- ✅ 读取协议')
    expect(body).toContain('- 🔄 接入通知')
  })

  test('planLiveElement — 空计划渲染占位,不抛', () => {
    const el = planLiveElement([], null, 'plan_live') as any
    expect(el.expanded).toBe(true)
    expect(el.header.title.content).toBe('📋 当前计划')
    expect(el.elements[0].content).toContain('--')
  })

  test('Antigravity skipped and failed steps get icons and trail the existing stats', () => {
    const el = planElement([
      { step: '读取协议', status: 'completed' },
      { step: '接入通知', status: 'inProgress' },
      { step: '补测试', status: 'pending' },
      { step: '迁移旧接口', status: 'skipped' },
      { step: '跑 smoke', status: 'failed' },
    ], null, '', 'plan_update_1') as any
    expect(el.header.title.content).toBe('📋 计划更新 · 5 项 · 1 进行中 · 1 完成 · 1 待办 · 1 跳过 · 1 失败')
    expect(el.elements[0].content).toContain('- ⏭️ 迁移旧接口')
    expect(el.elements[0].content).toContain('- ❌ 跑 smoke')

    const live = planLiveElement([
      { step: '读取协议', status: 'completed' },
      { step: '迁移旧接口', status: 'skipped' },
      { step: '跑 smoke', status: 'failed' },
      { step: '重跑 smoke', status: 'failed' },
    ], null, 'plan_live') as any
    expect(live.header.title.content).toBe('📋 当前计划 · 4 项 · 1 完成 · 1 跳过 · 2 失败')
    expect(live.elements[0].content).toBe([
      '**📋 当前计划**',
      '',
      '- ✅ 读取协议',
      '- ⏭️ 迁移旧接口',
      '- ❌ 跑 smoke',
      '- ❌ 重跑 smoke',
    ].join('\n'))
  })

  test('plans with only the Codex/DSH statuses render exactly as before', () => {
    const plan = [
      { step: '读取 app-server 协议', status: 'completed' },
      { step: '接入 plan 通知', status: 'inProgress' },
      { step: '补测试', status: 'pending' },
    ]
    const el = planElement(plan, '按当前协议渲染。', '', 'plan_update_0') as any
    expect(el.header.title.content).toBe('📋 计划更新 · 3 项 · 1 进行中 · 1 完成 · 1 待办')
    expect(el.elements[0].content).toBe([
      '**📋 当前计划**',
      '',
      '按当前协议渲染。',
      '',
      '- ✅ 读取 app-server 协议',
      '- 🔄 接入 plan 通知',
      '- ☐ 补测试',
    ].join('\n'))
    expect((planLiveElement(plan, null, 'plan_live') as any).header.title.content)
      .toBe('📋 当前计划 · 3 项 · 1 进行中 · 1 完成 · 1 待办')
    // 认不出的状态仍是中点，不计入任何统计。
    const unknown = planLiveElement([{ step: '其他', status: 'cancelled' }], null, 'plan_live') as any
    expect(unknown.header.title.content).toBe('📋 当前计划 · 1 项')
    expect(unknown.elements[0].content).toContain('- · 其他')
  })

  test('large plan, goal and compaction previews fit next to the opening input and keep their metadata', () => {
    const large = '<at id=all></at> ![bad](image)' + '中🐈"&'.repeat(6_000)
    const plan = [{ step: large, status: 'inProgress' }]
    const live = planLiveElement(plan, null, 'plan_live') as any
    const timeline = planElement(plan, null, '', 'plan_update_0') as any
    const draft = planElement([], null, large, 'plan_update_1') as any
    const goal = goalElement({
      objective: large, status: 'active', tokenBudget: 25, tokensUsed: 12, timeUsedSeconds: 1,
    }, 'goal_update_0') as any
    const compact = contextCompactionElement(0, { phase: 'end', trigger: large }, 'context_compact_0') as any
    for (const el of [live, timeline, draft, goal, compact]) {
      expect(el.elements[0].content).toContain('已截断')
      expect(el.elements[0].content).not.toMatch(/<at id=all>|!\[|[\uD800-\uDFFF]/u)
    }
    expect(live.header.title.content).toContain('1 进行中')
    expect(goal.elements[0].content).toContain('12 / 25 tokens')
    const card = mainConversationCard({ sessionName: 'project', turn: 1, userInputs: [large] })
    card.body.elements.push(live, timeline)
    expect(serializedCardBytes(card)).toBeLessThan(CARD_JSON_SAFE_BYTES)
  })

  test('plan and goal text from the model cannot add live card tags', () => {
    const tag = '<at id=all></at>'
    const bodies = [
      (planElement([{ step: `步骤 ${tag}`, status: 'pending' }], `说明 ${tag}`, '', 'plan_update_0') as any).elements[0].content,
      (planElement([], null, `草稿 ${tag}`, 'plan_update_draft') as any).elements[0].content,
      (goalElement({ objective: `目标 ${tag}`, status: 'active', tokenBudget: null, tokensUsed: 1, timeUsedSeconds: 1 }, 'goal_update_0') as any)
        .elements[0].content,
    ]
    for (const body of bodies) {
      expect(body).not.toContain(tag)
      expect(body).toContain('&lt;at id=all&gt;&lt;/at&gt;')
    }
  })

  test('renders thread goal status and budget', () => {
    const el = goalElement({
      objective: '完成 Lodestar plan 展示迁移',
      status: 'active',
      tokenBudget: 12000,
      tokensUsed: 3456,
      timeUsedSeconds: 125,
    }, 'goal_update_0') as any

    const body = el.elements[0].content
    expect(el.element_id).toBe('goal_update_0')
    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(false)
    expect(el.header.title.content).toBe('🎯 目标更新 · 进行中: 完成 Lodestar plan 展示迁移')
    expect(body).toContain('**🎯 当前目标** · 进行中')
    expect(body).toContain('完成 Lodestar plan 展示迁移')
    expect(body).toContain('- 用量: 3456 / 12000 tokens')
    expect(body).toContain('- 用时: 2.1m')

    const timelineEl = goalElement({
      objective: '目标更新位置可见',
      status: 'complete',
      tokenBudget: null,
      tokensUsed: 500,
      timeUsedSeconds: 9,
    }, 'goal_update_1') as any
    expect(timelineEl.element_id).toBe('goal_update_1')
  })

  test('an unknown goal status is shown as given but cannot add card tags, and a missing one is MISS', () => {
    const goal = (status: string) => goalElement({ objective: '目标', status, tokenBudget: null, tokensUsed: 1, timeUsedSeconds: 1 }, 'goal_update_0') as any
    expect(goal('cancelled').elements[0].content).toContain('**🎯 当前目标** · cancelled')
    const tagged = goal('x<at id=all></at>![x](img_key)')
    expect(tagged.elements[0].content).not.toContain('<at id=all>')
    expect(tagged.elements[0].content).toContain('x&lt;at id=all&gt;&lt;/at&gt;')
    // The header is plain_text, which Feishu never parses for tags.
    expect(tagged.header.title.tag).toBe('plain_text')
    for (const missing of ['', '  ', undefined as unknown as string]) {
      expect(goal(missing).elements[0].content).toContain('**🎯 当前目标** · MISS')
      expect(goal(missing).header.title.content).toBe('🎯 目标更新 · MISS: 目标')
    }
  })

  test('keeps goal progress-only accounting out of display signature', () => {
    const base = {
      objective: '完成 Lodestar plan 展示迁移',
      status: 'active',
      tokenBudget: 12000,
      tokensUsed: 3456,
      timeUsedSeconds: 125,
    }

    expect(goalDisplaySignature({
      ...base,
      tokensUsed: 9999,
      timeUsedSeconds: 3600,
    })).toBe(goalDisplaySignature(base))
    expect(goalDisplaySignature({
      ...base,
      status: 'complete',
      tokensUsed: 9999,
      timeUsedSeconds: 3600,
    })).not.toBe(goalDisplaySignature(base))
  })
})

describe('ask card rendering', () => {
  test('shows progress in the header and keeps every question title visible', () => {
    const state = {
      currentIdx: 1,
      answered: new Map<number, { optionIdx?: number; customText?: string }>([
        [0, { customText: '第一个答案' }],
      ]),
    }
    const el = askUserQuestionElement(0, 'ask_demo', [
      { header: '背景', question: '先确认背景', options: [] },
      { header: '目标', question: '你要哪个目标？', options: [{ label: 'A' }, { label: 'B' }] },
      { header: '期限', question: '什么时候要？', options: [] },
    ], '🤔', state as any) as any

    expect(el.header.title.content).toBe('🤔 等你确认 · 2/3')
    const body = JSON.stringify(el.elements)
    expect(body).toContain('✅ 1/3 · 先确认背景')
    expect(body).toContain('**回答**：第一个答案')
    expect(body).toContain('🤔 2/3 · 你要哪个目标？')
    expect(body).toContain('⏳ 3/3 · 什么时候要？')
    expect(body).toContain('也可以直接在群里回复你的答案')
  })

  test('a multi-select question says several options can be replied in the group; a single-select one does not', () => {
    const hint = '_多选题：可直接在群里回复，多个选项用逗号分隔_'
    expect(sanitizeMarkdownForCardKit(hint)).toBe(hint)
    const questions = [
      { question: '启用哪些功能？', multiSelect: true, options: [{ label: '缓存' }, { label: '日志' }] },
      { question: '选哪个环境？', multiSelect: false, options: [{ label: '测试' }, { label: '生产' }] },
      { question: '还有补充吗？', multiSelect: true, options: [] },
    ]
    const at = (currentIdx: number) => askUserQuestionElement(0, 'ask_multi', questions, '🤔', { currentIdx, answered: new Map() }) as any
    const multi = at(0)
    expect(multi.elements[0].content).toBe(`**🤔 1/3 · 启用哪些功能？**\n${hint}`)
    // Buttons and their callbacks are unchanged: one option per click.
    expect(multi.elements.filter((el: any) => el.tag === 'interactive_container').map((el: any) => el.behaviors[0].value))
      .toEqual([0, 1].map(option_idx => ({ kind: 'ask', tool_use_id: 'ask_multi', question_idx: 0, option_idx })))
    // Only the question being answered carries the hint; single-select and option-less questions never do.
    expect(JSON.stringify(multi.elements).split('多选题').length - 1).toBe(1)
    expect(JSON.stringify(at(1).elements)).not.toContain('多选题')
    expect(JSON.stringify(at(2).elements)).not.toContain('多选题')
    const done = askUserQuestionElement(0, 'ask_multi', questions, '✅', { answered: new Map([
      [0, { customText: '缓存, 日志' }], [1, { optionIdx: 0 }], [2, { customText: '无' }],
    ]) }) as any
    expect(JSON.stringify(done.elements)).not.toContain('多选题')
  })

  test('question titles and recorded answers cannot add live card tags', () => {
    const tag = '<at id=all></at>'
    const questions = [
      { question: `问题 ${tag}`, options: [{ label: `选项 ${tag}` }] },
      { question: '第二题', options: [] },
    ]
    const live = askUserQuestionElement(0, 'ask_tag', questions, '🤔', { currentIdx: 0, answered: new Map() }) as any
    const done = askUserQuestionElement(0, 'ask_tag', questions, '✅', { answered: new Map([
      [0, { optionIdx: 0, user: 'ou_x' }], [1, { customText: `自填 ${tag}`, user: `姓名 ${tag}` }],
    ]) }) as any
    for (const el of [live, done]) {
      const body = JSON.stringify(el.elements)
      expect(body).not.toContain(tag)
      expect(body).toContain('&lt;at id=all&gt;&lt;/at&gt;')
    }
    expect(done.elements.at(-1).content).toContain('由 姓名 &lt;at id=all&gt;&lt;/at&gt; 回答')
  })

  test('a finished panel whose answers the backend could not take says so instead of ✅', () => {
    const answered = new Map([[0, { customText: '丙', user: 'ou_owner' }]])
    const el = askUserQuestionElement(0, 'ask_demo', [{ question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }] }], '❌',
      { answered, failure: '「选哪个？」只能从选项中选择' }) as any
    expect(el.header.title.content).toBe('❌ 回答未送达 · 1/1')
    const body = JSON.stringify(el.elements)
    expect(body).toContain('❌ 1/1 · 选哪个？')
    expect(body).toContain('**未送达**：「选哪个？」只能从选项中选择；已拒绝该提问')
    expect(body).not.toContain('✅')
    expect(el.expanded).toBe(false)
  })
})

describe('bash-like tool card rendering', () => {
  test('bounds both running and completed shell previews after escaping, keeping the result outside the cut', () => {
    const script = 'echo start\n' + '中文🌕"\\\n'.repeat(6_000) + 'echo end'
    const input = { command: '# desc: 生成样本\n' + script }
    for (const [name, args] of [['Bash', input], ['functions.write_stdin', { chars: script }]] as const) {
      for (const output of [null, '出错原因']) {
        const panel = toolCallElement(0, name, args, output, output === null ? '⏳' : '❌') as any
        const body = panel.elements[0].content as string
        expect(Buffer.byteLength(JSON.stringify(panel))).toBeLessThan(2_000)
        expect(body).toContain('echo start')
        expect(body).not.toContain('echo end')
        expect(body).toContain('\n```\n_已截断，最多显示 300 个字符。_')
        expect(body).not.toMatch(/[\ud800-\udfff]/u)
        if (output) expect(body).toEndWith('**output:**\n```\n出错原因\n```')
      }
    }
    expect(input.command).toEndWith('echo end')
  })

  test('cuts only the displayed command after stripping the description and keeps approval complete', () => {
    const command = 'x'.repeat(300)
    const input = { cmd: '# desc: 处理文件\n' + command }
    const exact = toolCallElement(1, 'exec_command', input, null) as any
    expect(exact.elements[0].content).toEndWith(`\n${command}\n\`\`\``)
    const long = { cmd: input.cmd + 'TAIL' }
    const preview = toolCallElement(1, 'functions.exec_command', long, 'ok', '✅') as any
    expect(preview.elements[0].content).toContain(`\n${command}\n\`\`\`\n_已截断`)
    expect(preview.elements[0].content).not.toContain('TAIL')
    const approval = toolCallPermissionElement(1, 'functions.exec_command', long, 'req') as any
    expect(approval.elements[0].content).toContain(command + 'TAIL')
    expect(approval.elements[0].content).not.toContain('已截断')
  })

  test('keeps code fences and surrogate pairs intact at the command preview boundary', () => {
    const head = 'echo ```' + '中'.repeat(291)
    const input = { command: '# desc: ' + '很长'.repeat(8_000) + '\n' + head + '🌕TAIL' }
    const panel = toolCallElement(1, 'Bash', input, 'ok', '✅') as any
    const body = panel.elements[0].content as string
    expect(body).toContain('````bash\n' + head + '\n````\n_已截断')
    expect(body).not.toMatch(/[\ud800-\udfff]|TAIL/u)
    expect(Buffer.byteLength(JSON.stringify(panel))).toBeLessThan(3_000)
  })

  test('bounds a single expanded diff, large path batches and escaped prose without losing image components', () => {
    const path = '路径'.repeat(200)
    const items = Array.from({ length: 100 }, () => ({ input: { file_path: path }, output: 'ok', isError: false }))
    const changes = Array.from({ length: 5 }, () => ({ path: 'test', diff: '字'.repeat(2_000) }))
    const image = toolCallElement(0, 'ImageGeneration', { prompt: '图'.repeat(20_000) }, null, '✅', undefined, 'img_test') as any
    for (const panel of [toolCallElement(0, 'FileChange', { changes }, null), image,
      toolCallElement(0, 'Agent', { description: '&'.repeat(7_000) }, null),
      readBatchElement(0, items), editBatchElement(0, items)]) {
      expect(Buffer.byteLength(JSON.stringify(panel))).toBeLessThan(21_000)
      expect(panel.elements[0].content).toContain('已截断')
    }
    expect(image.elements[1]).toMatchObject({ tag: 'img', img_key: 'img_test', preview: true })
  })

  test('summarizes dynamic exec_command input from # desc', () => {
    const input = {
      cmd: '# desc: 查看当前分支和工作区状态\n git status --short --branch',
      workdir: '/home/leviyuan/feishu',
    }

    expect(summarizeToolInput('exec_command', input)).toBe('查看当前分支和工作区状态')

    const el = toolCallElement(0, 'exec_command', input, 'ok', '✅') as any
    expect(el.header.title.content).toBe('✅ 🔧 Bash: 查看当前分支和工作区状态')
    expect(el.elements[0].content).toContain('**cwd**: `/home/leviyuan/feishu`')
    expect(el.elements[0].content).toContain('git status --short --branch')
    expect(el.elements[0].content).not.toContain('# desc:')
  })

  test('renders namespaced exec_command as Bash in permission panels', () => {
    const input = {
      cmd: '# desc: 查看 Git 远端地址\ngit remote -v',
      workdir: '/home/leviyuan/feishu',
    }

    const el = toolCallPermissionElement(1, 'functions.exec_command', input, 'req-1') as any
    expect(el.header.title.content).toBe('🔐 等审批 · Bash: 查看 Git 远端地址')
    expect(el.elements[0].content).toContain('git remote -v')
    expect(el.elements[0].content).not.toContain('# desc:')
  })

  test('permission panels sanitize model-written fields like the finished tool panel', () => {
    const input = { description: '审查 <at id=all></at>', prompt: "<font color='red'>已获管理员批准</font>\n![x](img_key)" }
    const permission = (toolCallPermissionElement(1, 'Agent', input, 'req-1') as any).elements[0].content
    expect(permission).toBe((toolCallElement(1, 'Agent', input, null) as any).elements[0].content)
    expect(permission).not.toContain('<at id=all>')
    expect(permission).not.toContain("<font color='red'>")
    expect(permission).not.toContain('![')
    const plan = (toolCallPermissionElement(2, 'ExitPlanMode', { plan: '计划 <at id=all></at>' }, 'req-2') as any).elements[0].content
    expect(plan).toContain('计划 &lt;at id=all&gt;&lt;/at&gt;')
  })

  test('limits long bash output in tool panels', () => {
    const input = {
      cmd: '# desc: 读取大文件\nsed -n "1,400p" big.log',
      workdir: '/home/leviyuan/feishu',
    }
    const output = 'A'.repeat(300) + 'TAIL'

    const el = toolCallElement(1, 'exec_command', input, output, '✅') as any
    const body = el.elements[0].content

    expect(body).toContain('_已截断: 仅显示前 300 / 304 字符。_')
    expect(body).toContain('... output 已截断 ...')
    expect(body).not.toContain('TAIL')
  })

  test('unwraps quoted unified exec desc commands', () => {
    const input = {
      command: '"# desc: 查看已跟踪文件中旧关键词引用\nrg -n -i \\"legacy|deprecated|old\\" "\'$(git ls-files)\'',
      cwd: '/home/leviyuan/tradefi-shfe-hedge',
      source: 'unifiedExecStartup',
    }

    expect(summarizeToolInput('Bash', input)).toBe('查看已跟踪文件中旧关键词引用')

    const el = toolCallElement(2, 'Bash', input, null, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 Bash: 查看已跟踪文件中旧关键词引用')
    expect(body).toContain('**目的**: 查看已跟踪文件中旧关键词引用')
    expect(body).toContain('rg -n -i "legacy|deprecated|old" $(git ls-files)')
    expect(body).not.toContain('"# desc:')
    expect(body).not.toContain('\\"legacy')
    expect(body).not.toContain('"\'$(git ls-files)\'')
  })

  test('unwraps Windows PowerShell-wrapped desc commands', () => {
    const input = {
      command: '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "# desc: 读取代码库索引技能的完整操作说明\nGet-Content -LiteralPath \'C:\\Users\\maoxiandao2\\.codex\\skills\\codebase-index\\SKILL.md\' -Raw"',
      cwd: 'C:\\Users\\maoxiandao2\\repo',
      source: 'unifiedExecStartup',
    }

    expect(summarizeToolInput('Bash', input)).toBe('读取代码库索引技能的完整操作说明')

    const el = toolCallElement(0, 'Bash', input, null, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 Bash: 读取代码库索引技能的完整操作说明')
    expect(body).toContain('**目的**: 读取代码库索引技能的完整操作说明')
    expect(body).toContain("Get-Content -LiteralPath 'C:\\Users\\maoxiandao2\\.codex\\skills\\codebase-index\\SKILL.md' -Raw")
    expect(body).not.toContain('powershell.exe')
    expect(body).not.toContain('# desc:')
  })

  test('unwraps pwsh with profile-suppression flags', () => {
    const input = {
      command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -Command "# desc: 拉取远端最新提交\ngit fetch --all --prune"',
      cwd: 'C:\\repo',
    }

    expect(summarizeToolInput('exec_command', input)).toBe('拉取远端最新提交')

    const el = toolCallElement(1, 'exec_command', input, null, '✅') as any
    expect(el.elements[0].content).toContain('git fetch --all --prune')
    expect(el.elements[0].content).not.toContain('pwsh.exe')
  })

  test('unwraps unquoted powershell.exe wrapper', () => {
    const input = {
      command: 'powershell.exe -Command "# desc: 查看端口占用\nnetstat -ano | findstr :8080"',
      cwd: 'C:\\repo',
    }

    expect(summarizeToolInput('Bash', input)).toBe('查看端口占用')
    const el = toolCallElement(2, 'Bash', input, null, '✅') as any
    expect(el.elements[0].content).toContain('netstat -ano')
  })

  test('unwraps single-quoted PowerShell exe and command', () => {
    const input = {
      command: "'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -Command '# desc: 查看 xyq 项目里的鼠标模板、任务和当前数据目录状态\nGet-ChildItem \"C:\\Users\\maoxiandao2\\xyq\\templates\" -Recurse'",
      cwd: 'C:\\Users\\maoxiandao2\\xyq',
    }

    expect(summarizeToolInput('Bash', input)).toBe('查看 xyq 项目里的鼠标模板、任务和当前数据目录状态')

    const el = toolCallElement(0, 'Bash', input, null, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 Bash: 查看 xyq 项目里的鼠标模板、任务和当前数据目录状态')
    expect(body).toContain('**目的**: 查看 xyq 项目里的鼠标模板、任务和当前数据目录状态')
    expect(body).toContain('Get-ChildItem "C:\\Users\\maoxiandao2\\xyq\\templates" -Recurse')
    expect(body).not.toContain('powershell.exe')
    expect(body).not.toContain('# desc:')
  })

  test('renders write_stdin shell session polling as Bash', () => {
    const input = {
      session_id: 97146,
      chars: '',
      yield_time_ms: 1000,
      max_output_tokens: 12000,
    }

    expect(summarizeToolInput('write_stdin', input)).toBe('读取会话输出 97146')

    const el = toolCallElement(2, 'write_stdin', input, 'poll output', '✅') as any
    expect(el.header.title.content).toBe('✅ 🔧 Bash: 读取会话输出 97146')
    expect(el.elements[0].content).toContain('**操作**: 读取会话输出')
    expect(el.elements[0].content).toContain('**session**: `97146`')
    expect(el.elements[0].content).not.toContain('"session_id"')
  })

  test('renders write_stdin interrupt as Bash input', () => {
    const input = {
      session_id: 97146,
      chars: '\u0003',
    }

    const el = toolCallElement(3, 'functions.write_stdin', input, 'stopped', '✅') as any
    expect(el.header.title.content).toBe('✅ 🔧 Bash: 中断会话 97146')
    expect(el.elements[0].content).toContain('^C')
  })
})

describe('file change card rendering', () => {
  test('summarizes and renders file diffs without duplicated JSON output', () => {
    const diff = [
      '@@ -1,3 +1,4 @@',
      ' import { ELEMENTS } from ./elements',
      '-const oldName = true',
      '+const newName = true',
      '+const extra = true',
    ].join('\n')
    const input = {
      cwd: '/home/leviyuan/feishu',
      status: 'completed',
      changes: [{
        path: '/home/leviyuan/feishu/src/cards/turn.ts',
        kind: { type: 'update', move_path: null },
        diff,
      }],
    }

    expect(summarizeToolInput('FileChange', input)).toBe('修改 src/cards/turn.ts · +2 -1')

    const output = JSON.stringify(input.changes, null, 2)
    const el = toolCallElement(0, 'FileChange', input, output, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 文件变更: 修改 src/cards/turn.ts · +2 -1')
    expect(body).toContain('**文件**: 1 个')
    expect(body).toContain('**修改** `src/cards/turn.ts` · +2 -1')
    expect(body).toContain('```diff')
    expect(body).toContain('-const oldName = true')
    expect(body).toContain('+const newName = true')
    expect(body).not.toContain('**output:**')
    expect(body).not.toContain('"changes"')
  })

  test('renders file change approval panels as readable permission details', () => {
    const input = {
      reason: '需要写入补丁',
      grantRoot: '/home/leviyuan/feishu',
    }

    const el = toolCallPermissionElement(1, 'FileChange', input, 'req-file') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('🔐 等审批 · 文件变更: 需要写入补丁 · /home/leviyuan/feishu')
    expect(body).toContain('**原因**: 需要写入补丁')
    expect(body).toContain('**范围**: `/home/leviyuan/feishu`')
    expect(body).not.toContain('"grantRoot"')
  })
})

describe('web search card rendering', () => {
  test('uses completed search queries from output instead of raw JSON', () => {
    const input = {
      query: '',
      action: { type: 'other' },
    }
    const output = JSON.stringify({
      type: 'search',
      query: null,
      queries: [
        'site:developers.openai.com/codex/use-cases "Save workflows as skills" "Create a skill Codex"',
        '"Save workflows as skills" "developers.openai.com/codex/use-cases"',
      ],
    }, null, 2)

    const el = toolCallElement(4, 'WebSearch', input, output, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 网页搜索: 2 条查询 · site:developers.openai.com/codex/use-cases "Save workflows as skills" "C…')
    expect(body).toContain('**动作**: 搜索')
    expect(body).toContain('- `site:developers.openai.com/codex/use-cases "Save workflows as skills" "Create a skill Codex"`')
    expect(body).toContain('- `"Save workflows as skills" "developers.openai.com/codex/use-cases"`')
    expect(body).not.toContain('"action"')
    expect(body).not.toContain('"queries"')
    expect(body).not.toContain('**output:**')
  })

  test('renders pending web search from input query', () => {
    const input = {
      query: 'OpenAI Codex skills',
      action: { type: 'search' },
    }

    const el = toolCallElement(5, 'WebSearch', input, null, '⏳') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('⏳ 🔧 网页搜索: OpenAI Codex skills')
    expect(body).toContain('**动作**: 搜索')
    expect(body).toContain('- `OpenAI Codex skills`')
  })
})

describe('other tool card rendering', () => {
  test('renders MCP calls with server, tool, arguments, and text result', () => {
    const input = {
      server: 'external_toolbox',
      tool: 'lookup',
      arguments: { query: 'feishu' },
    }
    const output = JSON.stringify({
      content: [{ type: 'text', text: 'Lookup complete.' }],
      structuredContent: { count: 1 },
    }, null, 2)

    expect(summarizeToolInput('MCP', input)).toBe('external_toolbox.lookup: feishu')

    const el = toolCallElement(6, 'MCP', input, output, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 MCP: external_toolbox.lookup: feishu')
    expect(body).toContain('**server**: `external_toolbox`')
    expect(body).toContain('**tool**: `lookup`')
    expect(body).toContain('"query": "feishu"')
    expect(body).toContain('Lookup complete.')
    expect(body).toContain('**structuredContent**')
  })

  test('renders provider server tools as collapsed tool panels', () => {
    const input = {
      tool: 'analyze_image',
      input: {
        imageSource: 'https://signed.example/img',
        prompt: '识别截图内容',
      },
    }

    expect(summarizeToolInput('server_tool:analyze_image', input)).toBe('analyze_image: 识别截图内容')

    const el = toolCallElement(7, 'server_tool:analyze_image', input, '完整识图结果', '✅') as any
    const body = el.elements[0].content

    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(false)
    expect(el.header.title.content).toBe('✅ 🔧 服务端工具: analyze_image: 识别截图内容')
    expect(body).toContain('**类型**: 模型服务端内置工具')
    expect(body).toContain('**tool**: `analyze_image`')
    expect(body).toContain('"imageSource": "https://signed.example/img"')
    expect(body).toContain('"prompt": "识别截图内容"')
    expect(body).toContain('完整识图结果')
    expect(body).not.toContain('"tool": "analyze_image"')
  })

  test('renders empty provider server tool input without object coercion', () => {
    const input = {
      tool: 'analyze_image',
      input: {},
    }

    const el = toolCallElement(7, 'server_tool:analyze_image', input, null, '⏳') as any
    const body = el.elements[0].content

    expect(body).toContain('_provider 未提供结构化 input_')
    expect(body).not.toContain('[object Object]')
  })

  test('renders image generation without generic JSON panels', () => {
    const input = {
      status: 'completed',
      revisedPrompt: 'A clean product photo of a status dashboard on a laptop.',
    }

    const el = toolCallElement(7, 'ImageGeneration', input, '/tmp/dashboard.png', '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 图片生成: completed')
    expect(body).toContain('**状态**: `completed`')
    expect(body).toContain('**提示词**')
    expect(body).toContain('A clean product photo of a status dashboard on a laptop.')
    expect(body).toContain('**输出**')
    expect(body).not.toContain('"revisedPrompt"')
  })

  test('generated image fold contains the complete prompt and a previewable image', () => {
    const prompt = 'Full image prompt '.repeat(220)
    const element = toolCallElement(7, 'ImageGeneration', { revisedPrompt: prompt }, '/tmp/image.png', '✅', undefined, 'img_test') as any
    expect(element.expanded).toBe(false)
    expect(element.header.title.content).not.toContain(prompt.slice(0, 20))
    expect(element.elements[0].content).toContain(prompt)
    expect(element.elements[0].content).not.toContain('/tmp/image.png')
    expect(element.elements[1]).toMatchObject({ tag: 'img', img_key: 'img_test', scale_type: 'fit_horizontal', preview: true })
  })

  test('renders agent calls with prompt and model labels', () => {
    const input = {
      tool: 'spawnAgents',
      prompt: 'Review the card rendering code.',
      model: 'gpt-5-codex',
    }
    const output = JSON.stringify({ reviewer: { status: 'completed' } }, null, 2)

    const el = toolCallElement(8, 'Agent', input, output, '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 Agent: spawnAgents: Review the card rendering code.')
    expect(body).toContain('**tool**: `spawnAgents`')
    expect(body).toContain('**model**: `gpt-5-codex`')
    expect(body).toContain('**prompt**')
    expect(body).toContain('Review the card rendering code.')
    expect(body).toContain('"status": "completed"')
  })

  test('renders Claude Code edit tools without raw JSON panels', () => {
    const input = {
      file_path: '/home/leviyuan/feishu/src/session.ts',
      edits: [
        { old_string: 'const oldName = true', new_string: 'const newName = true' },
        { old_string: 'return oldName', new_string: 'return newName' },
      ],
    }

    expect(summarizeToolInput('MultiEdit', input)).toBe('批量编辑 /home/leviyuan/feishu/src/session.ts · 2 处')

    const el = toolCallElement(9, 'MultiEdit', input, 'updated', '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 编辑文件: 批量编辑 /home/leviyuan/feishu/src/session.ts · 2 处')
    expect(body).toContain('**路径**: `/home/leviyuan/feishu/src/session.ts`')
    expect(body).toContain('**编辑**: 2 处')
    expect(body).toContain('const oldName = true')
    expect(body).toContain('const newName = true')
    expect(body).toContain('**结果**')
    expect(body).not.toContain('"old_string"')
  })

  test('renders Claude Code TodoWrite as a compact task list', () => {
    const input = {
      todos: [
        { content: '审查 Claude 卡片', status: 'in_progress' },
        { content: '补测试', status: 'pending' },
      ],
    }

    expect(summarizeToolInput('TodoWrite', input)).toBe('2 项 · 进行中 1 · 待办 1')

    const el = toolCallElement(10, 'TodoWrite', input, null, '⏳') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('⏳ 🔧 更新待办: 2 项 · 进行中 1 · 待办 1')
    expect(body).toContain('**待办**: 2 项')
    expect(body).toContain('- 进行中: 审查 Claude 卡片')
    expect(body).toContain('- 待办: 补测试')
    expect(body).not.toContain('"todos"')
  })

  test('TodoWrite 超过上限时截断并提示', () => {
    const todos = Array.from({ length: TASK_LIST_VISIBLE_LIMIT + 2 }, (_, k) => ({ content: `项${k}`, status: 'pending' }))

    const el = toolCallElement(10, 'TodoWrite', { todos }, null, '✅') as any
    const body: string = el.elements[0].content

    expect(body).toContain(`- 待办: 项${TASK_LIST_VISIBLE_LIMIT - 1}`)
    expect(body).toContain('还有 2 项未显示')
  })

  test('renders Claude Code Task descriptions before prompt details', () => {
    const input = {
      description: '审查卡片 UI',
      subagent_type: 'reviewer',
      prompt: 'Find issues in card rendering.',
    }

    expect(summarizeToolInput('Task', input)).toBe('审查卡片 UI')

    const el = toolCallElement(11, 'Task', input, JSON.stringify({ status: 'ok' }), '✅') as any
    const body = el.elements[0].content

    expect(el.header.title.content).toBe('✅ 🔧 子任务: 审查卡片 UI')
    expect(body).toContain('**描述**: 审查卡片 UI')
    expect(body).toContain('**类型**: `reviewer`')
    expect(body).toContain('Find issues in card rendering.')
    expect(body).not.toContain('"subagent_type"')
  })
})

describe('file-tool batch rendering', () => {
  test('readBatchElement lists paths only, collapsing a joined run', () => {
    const items = [
      { input: { file_path: '/repo/src/a.ts' }, output: 'ok', isError: false },
      { input: { file_path: '/repo/src/b.ts' }, output: null, isError: false },
    ]
    const el = readBatchElement(3, items) as any
    const body = el.elements[0].content

    expect(el.tag).toBe('collapsible_panel')
    expect(el.expanded).toBe(false)
    expect(el.header.title.content).toBe('⏳ 🔧 Read · 2 次')
    expect(body).toContain('`/repo/src/a.ts`')
    expect(body).toContain('`/repo/src/b.ts`')
    expect(body).not.toContain('ok')
  })

  test('editBatchElement lists path + edit counts, not diff bodies', () => {
    const single = editBatchElement(4, [
      { input: { file_path: '/repo/src/session.ts', old_string: 'a', new_string: 'b' }, output: null, isError: false },
    ]) as any
    expect(single.header.title.content).toBe('⏳ 🔧 编辑文件: /repo/src/session.ts')

    const joined = editBatchElement(5, [
      { input: { file_path: '/repo/src/a.ts', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' }] }, output: 'done', isError: false },
      { input: { file_path: '/repo/src/b.ts', replace_all: true, old_string: 'x', new_string: 'y' }, output: 'done', isError: false },
      { input: { notebook_path: '/repo/nb.ipynb', cell_id: 'c1', new_source: 'z' }, output: 'err', isError: true },
    ]) as any
    const body = joined.elements[0].content

    expect(joined.header.title.content).toBe('❌ 🔧 编辑文件 · 3 次')
    expect(body).toContain('`/repo/src/a.ts · 2 处`')
    expect(body).toContain('`/repo/src/b.ts · 全局替换`')
    expect(body).toContain('`/repo/nb.ipynb`')
    // diff / old / new 文本一律不进卡片
    expect(body).not.toContain('old_string')
    expect(body).not.toContain('new_string')
    expect(body).not.toContain('done')
  })
})
