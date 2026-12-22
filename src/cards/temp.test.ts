import { test, expect } from 'bun:test'
import {
  btwListCard,
  writeBodyFromToolInput,
  turnListCard,
  resumeListCard,
  resumeSelectionResultCard,
  selectionResultCard,
  writeLogCard,
  writeLogEntriesFromToolInput,
  tempSessionNoticeCard,
} from './temp'

test('writeBodyFromToolInput:Write 取 content', () => {
  expect(writeBodyFromToolInput({ file_path: '/a', content: 'hello' })).toBe('hello')
})

test('writeBodyFromToolInput:Edit 取 new_string', () => {
  expect(writeBodyFromToolInput({ file_path: '/a', old_string: 'x', new_string: 'y' })).toBe('y')
})

test('writeBodyFromToolInput:MultiEdit 拼接所有 new_string', () => {
  expect(writeBodyFromToolInput({ edits: [{ new_string: 'a' }, { new_string: 'b' }] })).toBe('a\n---\nb')
})

test('writeBodyFromToolInput:无可识别字段返回空串', () => {
  expect(writeBodyFromToolInput({ file_path: '/a' })).toBe('')
  expect(writeBodyFromToolInput(null as any)).toBe('')
})

test('writeLogEntriesFromToolInput:保留 Claude Write/Edit 记录', () => {
  expect(writeLogEntriesFromToolInput('Write', { file_path: '/a', content: 'hello' })).toEqual([
    { tool: 'Write', path: '/a', body: 'hello' },
  ])
  expect(writeLogEntriesFromToolInput('Edit', { file_path: '/b', new_string: 'new' })).toEqual([
    { tool: 'Edit', path: '/b', body: 'new' },
  ])
})

test('writeLogEntriesFromToolInput:展开 Codex FileChange 多文件 path/diff', () => {
  expect(writeLogEntriesFromToolInput('FileChange', {
    changes: [
      { path: '/a', diff: '@@ -1 +1 @@\n-old\n+new' },
      { path: '/b', unified_diff: '@@ -0,0 +1 @@\n+created' },
    ],
  })).toEqual([
    { tool: 'FileChange', path: '/a', body: '@@ -1 +1 @@\n-old\n+new' },
    { tool: 'FileChange', path: '/b', body: '@@ -0,0 +1 @@\n+created' },
  ])
  expect(writeLogEntriesFromToolInput('Bash', { command: 'touch /tmp/a' })).toEqual([])
})

test('turnListCard:fork 模式生成合法卡片结构 + 按钮 kind', () => {
  const card = turnListCard({
    projectName: 'feishu',
    panelId: 'panel-fork-1',
    mode: 'fork',
    entries: [{ choiceId: 'choice-origin', preview: '帮我重构', ts: 1700000000000 }],
  }) as any
  expect(card.schema).toBe('2.0')
  expect(card.header.template).toBe('turquoise')
  const btn = card.body.elements.find((e: any) => e.tag === 'column_set')!.columns[1].elements[0]
  expect(btn.text.content).toBe('分叉')
  expect(btn.behaviors[0].value).toEqual({
    kind: 'temp_fork_select',
    panel_id: 'panel-fork-1',
    choice_id: 'choice-origin',
  })
  expect(JSON.stringify(card)).toContain('选中的输入本身不包含')
  expect(JSON.stringify(card)).toContain('共享 cwd 和磁盘文件')
  expect(JSON.stringify(card)).toContain('不复制或回滚文件')
  expect(JSON.stringify(card)).not.toContain('anchorIdx')
  expect(JSON.stringify(card)).not.toContain('sessionId')
})

test('turnListCard:back 模式按钮用 danger + temp_back_select', () => {
  const card = turnListCard({
    projectName: 'p',
    panelId: 'panel-back-1',
    mode: 'back',
    entries: [{ choiceId: 'choice-2', preview: 'x', ts: 1 }],
  }) as any
  const btn = card.body.elements.find((e: any) => e.tag === 'column_set')!.columns[1].elements[0]
  expect(btn.type).toBe('danger')
  expect(btn.behaviors[0].value).toEqual({
    kind: 'temp_back_select',
    panel_id: 'panel-back-1',
    choice_id: 'choice-2',
  })
  expect(card.header.template).toBe('orange')
  expect(JSON.stringify(card)).toContain('停止本群当前 turn 和后台任务')
  expect(JSON.stringify(card)).toContain('不会回滚 cwd 中的文件')
})

test('turnListCard:无 entries 显示提示,不崩', () => {
  const card = turnListCard({ projectName: 'p', panelId: 'panel-empty', mode: 'fork', entries: [] }) as any
  expect(card.body.elements.some((e: any) => e.tag === 'markdown')).toBe(true)
})

test('resumeListCard:按钮只带 panel/choice,并说明创建独立分支', () => {
  const card = resumeListCard({
    projectName: 'p',
    panelId: 'panel-resume-1',
    entries: [{
      choiceId: 'choice-session-1', preview: '修bug', lastPreview: '已经修好并跑通测试', ts: 1, label: '…c92e06',
    }],
  }) as any
  const btn = card.body.elements.find((e: any) => e.tag === 'column_set')!.columns[1].elements[0]
  expect(btn.behaviors[0].value).toEqual({
    kind: 'temp_resume_select',
    panel_id: 'panel-resume-1',
    choice_id: 'choice-session-1',
  })
  expect(btn.text.content).toBe('分支')
  // 相同主题的会话靠短标签区分；首句和末句都展示，标签不进回调。
  const row = card.body.elements[1].columns[0].elements[0].content
  expect(row).toContain('…c92e06')
  expect(row).toContain('🚩 `修bug`')
  expect(row).toContain('🏁 `已经修好并跑通测试`')
  expect(JSON.stringify(card)).toContain('创建独立对话分支')
  expect(JSON.stringify(card)).toContain('共享当前 cwd 和磁盘文件')
  expect(JSON.stringify(card)).not.toContain('sessionId')
})

test('resumeListCard:Antigravity 就地续接，按钮与说明不提分支', () => {
  const card = resumeListCard({
    projectName: 'p',
    panelId: 'panel-agy',
    inPlace: true,
    entries: [{ choiceId: 'choice-agy-1', preview: '修复登录流程', ts: 1, label: '…a1b2c3' }],
  }) as any
  const btn = card.body.elements.find((e: any) => e.tag === 'column_set')!.columns[1].elements[0]
  expect(btn.text.content).toBe('续接')
  expect(btn.behaviors[0].value).toEqual({ kind: 'temp_resume_select', panel_id: 'panel-agy', choice_id: 'choice-agy-1' })
  expect(card.header.title.content).toBe('🔁 rs 续接会话 · p')
  const text = JSON.stringify(card)
  expect(text).toContain('就地续接')
  expect(text).toContain('Antigravity CLI 不支持分叉')
  expect(text).toContain('已在其他群使用的会话不能续接')
  expect(text).not.toContain('创建独立对话分支')
  const empty = resumeListCard({ projectName: 'p', panelId: 'panel-agy-empty', inPlace: true, entries: [] }) as any
  expect(JSON.stringify(empty)).toContain('没有可续接的历史会话')
})

test('resumeSelectionResultCard:Antigravity 就地续接的四种终态', () => {
  const base = {
    projectName: 'project',
    provider: 'agy' as const,
    selectedPreview: '修复登录流程',
    selectedTs: new Date(2026, 10, 29, 15, 40).getTime(),
    sourceSessionId: 'aaaa1111-2222-3333-4444-5555c0ffee01',
    previousSessionId: 'bbbb1111-2222-3333-4444-5555deadbeef',
    inPlace: true,
  }
  const prepared = resumeSelectionResultCard({
    ...base, newSessionId: null, bindingState: 'prepared', ok: true,
    message: '已就地续接该会话（agy 不支持分叉，本群直接接着写这个会话）；发送下一条消息时由 Antigravity CLI 确认',
  }) as any
  expect(prepared.header.title.content).toBe('🔁 rs 已续接 · project')
  expect(prepared.header.template).toBe('purple')
  const preparedText = JSON.stringify(prepared)
  expect(preparedText).toContain('所选会话 · Antigravity')
  expect(preparedText).toContain('已就地续接该会话（agy 不支持分叉，本群直接接着写这个会话）')
  expect(preparedText).toContain('会话 `…ffee01`')
  expect(preparedText).not.toContain('独立分支')
  expect(preparedText).not.toContain('MISS')

  const changed = resumeSelectionResultCard({
    ...base, newSessionId: base.sourceSessionId, bindingState: 'changed', ok: true, message: '已就地续接该会话',
  }) as any
  expect(changed.header.template).toBe('green')
  expect(JSON.stringify(changed)).toContain('续接会话 `…ffee01`')
  expect(JSON.stringify(changed)).toContain('Antigravity CLI 不支持分叉')

  const refused = resumeSelectionResultCard({
    ...base, newSessionId: null, bindingState: 'unchanged', ok: false,
    message: '该会话已在群「project*0315-1200」中使用；Antigravity CLI 不能分叉',
  }) as any
  expect(refused.header.title.content).toBe('🔁 rs 未切换 · project')
  expect(refused.header.template).toBe('red')
  const refusedText = JSON.stringify(refused)
  expect(refusedText).toContain('❌ 续接失败')
  expect(refusedText).toContain('project\\\\*0315\\\\-1200')
  expect(refusedText).toContain('本群原绑定 `…adbeef`；所选会话未修改')

  const unknown = resumeSelectionResultCard({
    ...base, newSessionId: null, bindingState: 'unknown', ok: false, message: '续接进程没有确认所选会话',
  }) as any
  expect(unknown.header.template).toBe('orange')
  expect(JSON.stringify(unknown)).toContain('不要把本卡视为成功回执')
  expect(JSON.stringify(unknown)).toContain('进程报告的会话 `MISS`')
  for (const card of [prepared, changed, refused, unknown]) expect(JSON.stringify(card)).not.toContain('callback')
})

test('selectionResultCard:终态卡不再包含 callback 按钮', () => {
  const card = selectionResultCard({ title: '⏪ 会话回滚', message: '已回滚', ok: true }) as any
  expect(card.config.update_multi).toBe(true)
  expect(card.header.template).toBe('green')
  expect(JSON.stringify(card)).toContain('已回滚')
  expect(JSON.stringify(card)).not.toContain('callback')
})

test('resumeSelectionResultCard:Codex 成功态原位展示所选历史和新分支', () => {
  const card = resumeSelectionResultCard({
    projectName: 'project',
    provider: 'codex',
    selectedPreview: '修复 Codex rs 历史选择',
    selectedLastPreview: '回归测试全部通过',
    selectedTs: new Date(2026, 7, 22, 14, 10).getTime(),
    sourceSessionId: '01a02552-0cd4-7a21-af8f-086262e9c892',
    sourceStatus: 'idle',
    previousSessionId: '01a026ed-92b4-7c10-8652-26c55154381e',
    newSessionId: '01a026ef-93c9-78d0-a74b-3c0fa8c92e06',
    bindingState: 'changed',
    message: '已创建并接入独立分支；源会话未修改',
    ok: true,
  }) as any
  const text = JSON.stringify(card)

  expect(card.header.template).toBe('green')
  expect(card.header.title.content).toContain('rs 已接入 · project')
  expect(text).toContain('所选历史 · Codex')
  expect(text).toContain('修复 Codex rs 历史选择')
  expect(text).toContain('…e9c892')
  expect(text).toContain('…c92e06')
  expect(text).toContain('🚩 `修复 Codex rs 历史选择`')
  expect(text).toContain('🏁 `回归测试全部通过`')
  expect(text).toContain('源会话 `…e9c892`')
  expect(text).toContain('新会话 `…c92e06`')
  expect(text).toContain('状态 `idle`')
  expect(text).toContain('共享 cwd 和磁盘文件')
  expect(text).not.toContain('callback')
  expect(text).not.toContain('panel_id')
  expect(text).not.toContain('/home/')
})

test('resumeSelectionResultCard:DSH 历史显示实际后端名', () => {
  const card = resumeSelectionResultCard({
    projectName: 'project',
    provider: 'dsh',
    selectedPreview: '继续 DSH 会话',
    selectedTs: new Date(2026, 7, 22, 14, 12).getTime(),
    sourceSessionId: 'dsh-source-session',
    previousSessionId: null,
    newSessionId: 'dsh-new-session',
    bindingState: 'changed',
    message: '已创建并接入独立分支',
    ok: true,
  }) as any
  const text = JSON.stringify(card)

  expect(card.header.title.content).toContain('rs 已接入 · project')
  expect(text).toContain('所选历史 · DeepSeek Harness')
  expect(text).not.toContain('所选历史 · Claude')
  expect(text).not.toContain('所选历史 · Codex')
})

test('resumeSelectionResultCard:Claude 失败态保留所选快照、原因和原绑定', () => {
  const card = resumeSelectionResultCard({
    projectName: 'project',
    provider: 'claude',
    selectedPreview: '<旧会话> `需要修复`',
    selectedTs: new Date(2026, 7, 22, 14, 11).getTime(),
    sourceSessionId: '424f8d9e-a2fc-4e27-a042-0c043a1e370e',
    previousSessionId: 'cbab31ed-accf-4ae5-90b2-ec8e3bca7f84',
    newSessionId: null,
    bindingState: 'unchanged',
    message: '历史分支创建失败；[伪链接](https://example.com) 原会话绑定未改',
    ok: false,
  }) as any
  const text = JSON.stringify(card)
  const outcome = card.body.elements[2].content

  expect(card.header.template).toBe('red')
  expect(card.header.title.content).toContain('rs 未切换 · project')
  expect(text).toContain('所选历史 · Claude')
  expect(text).toContain('&lt;旧会话&gt;')
  expect(text).toContain('…1e370e')
  expect(text).toContain('本群原绑定 `…ca7f84`')
  expect(text).toContain('…ca7f84')
  expect(outcome).toContain('历史分支创建失败；\\[伪链接\\]\\(https://example\\.com\\) 原会话绑定未改')
  expect(text).not.toContain('[伪链接](https://example.com)')
  expect(text).not.toContain('callback')
})

test('resumeSelectionResultCard:Claude 已准备态不伪造尚未 materialize 的新 id', () => {
  const card = resumeSelectionResultCard({
    projectName: 'project',
    provider: 'claude',
    selectedPreview: '继续 Claude 历史',
    selectedTs: new Date(2026, 7, 22, 14, 12).getTime(),
    sourceSessionId: '424f8d9e-a2fc-4e27-a042-0c043a1e370e',
    previousSessionId: 'cbab31ed-accf-4ae5-90b2-ec8e3bca7f84',
    newSessionId: null,
    bindingState: 'prepared',
    message: 'Claude 独立分支已准备；首条消息时生成并接入新会话',
    ok: true,
  }) as any
  const text = JSON.stringify(card)

  expect(card.header.template).toBe('purple')
  expect(card.header.title.content).toContain('rs 已准备 · project')
  expect(text).toContain('发送下一条消息时生成并接入新会话')
  expect(text).not.toContain('新会话 `MISS`')
  expect(text).not.toContain('状态待确认')
  expect(text).not.toContain('callback')
})

test('resumeSelectionResultCard:长摘要截断且缺失 id 显式显示 MISS', () => {
  const longPreview = '甲'.repeat(90) + '不应出现'
  const card = resumeSelectionResultCard({
    projectName: 'project',
    provider: 'codex',
    selectedPreview: longPreview,
    selectedTs: 0,
    sourceSessionId: '',
    previousSessionId: null,
    newSessionId: null,
    bindingState: 'unknown',
    message: '后端没有返回新会话 id',
    ok: false,
  }) as any
  const text = JSON.stringify(card)

  expect(text).toContain('甲'.repeat(80))
  expect(text).not.toContain('不应出现')
  expect(card.header.title.content).toContain('rs 状态待确认')
  expect(card.header.template).toBe('orange')
  expect(text.match(/MISS/g)?.length).toBe(2)
  expect(text).not.toContain('未知')
})

test('writeLogCard:entries 拼成代码块,空则占位', () => {
  const full = writeLogCard({ projectName: 'p', entries: [{ tool: 'Write', path: '/a', body: 'x' }] }) as any
  const codeEl = full.body.elements.find((e: any) => e.tag === 'markdown' && String(e.content).includes('```'))
  expect(codeEl.content).toContain('/a  (Write)')
  expect(codeEl.content).toContain('x')
  expect(full.header.title.content).toContain('观察到的文件变更')
  expect(JSON.stringify(full)).toContain('只回退对话历史，不会回滚磁盘文件')
  expect(JSON.stringify(full)).toContain('Shell/MCP 等工具造成的副作用可能未被记录')

  const empty = writeLogCard({ projectName: 'p', entries: [] }) as any
  const emptyCode = empty.body.elements.find((e: any) => String(e.content ?? '').includes('```'))!
  expect(emptyCode.content).toContain('未观察到 Write/Edit/FileChange 类文件变更')
})

test('writeLogCard:文件内容保持字面量，变更过多时按卡片大小上限截断并说明', () => {
  const literal = writeLogCard({ projectName: 'p', entries: [
    { tool: 'Write', path: '/p/README.md', body: '# T\n```bash\nnpm i\n```\n<at id=all></at> 正文 ![x](img_key)' },
  ] }) as any
  const content: string = literal.body.elements[1].content
  // 内容里的围栏不能提前结束代码块，否则其后的 <at> 与图片会被当成卡片标记渲染。
  expect(content.startsWith('````\n')).toBe(true)
  expect(content.endsWith('\n````')).toBe(true)
  expect(content).toContain('<at id=all></at> 正文 ![x](img_key)')

  const many = Array.from({ length: 60 }, (_, i) => ({ tool: 'Edit', path: `/repo/src/file-${i}.ts`, body: '中文注释与代码 '.repeat(120) }))
  const bounded = writeLogCard({ projectName: 'p', entries: many }) as any
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(30_000)
  const shown = (bounded.body.elements[1].content.match(/\/repo\/src\/file-\d+\.ts/g) ?? []).length
  expect(shown).toBeGreaterThan(0)
  expect(shown).toBeLessThan(60)
  expect(bounded.body.elements[1].content).toContain(`另有 ${60 - shown} 处文件变更超出卡片大小上限，未显示`)
})

test('writeLogCard:超长 body 截断', () => {
  const long = 'x'.repeat(2000)
  const card = writeLogCard({ projectName: 'p', entries: [{ tool: 'Write', path: '/a', body: long }] }) as any
  const codeEl = card.body.elements.find((e: any) => String(e.content).includes('```'))!
  expect(codeEl.content).toContain('…(截断)')
})

test('tempSessionNoticeCard：创建 / 就绪 / 加入用不同配色并标出群名', () => {
  const creating = tempSessionNoticeCard({
    chatName: '项目*修复登录',
    state: 'creating',
    backendLabel: 'Codex',
  }) as any
  expect(creating.header.title.content).toBe('🚀 项目*修复登录')
  expect(creating.header.template).toBe('blue')
  expect(creating.body.elements).toHaveLength(1)
  expect(creating.body.elements[0].content).toBe('**创建中…** · Codex')

  const created = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'created' }) as any
  expect(created.header.template).toBe('green')
  expect(created.body.elements[0].content).toBe('**临时群已就绪**\nbye 退出')

  const joined = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'joined' }) as any
  expect(joined.header.template).toBe('turquoise')
  const joinedText = JSON.stringify(joined)
  expect(joinedText).toContain('**已加入**')
  expect(joinedText).toContain('沿用群内会话')
  expect(joinedText).not.toContain('Codex')

  const present = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'present' }) as any
  expect(present.header.template).toBe('blue')
  expect(JSON.stringify(present)).toContain('**已在群内**')
})

test('tempSessionNoticeCard：状态卡只用一行状态，不重复群名和长说明', () => {
  for (const state of ['creating', 'created', 'joined', 'present', 'disbanding', 'retiring', 'leaving'] as const) {
    const card = tempSessionNoticeCard({ chatName: '项目*修复登录', state }) as any
    const content: string = card.body.elements[0].content
    expect(content.length).toBeLessThan(40)
    expect(content).not.toContain('项目*修复登录')
    expect(content).not.toContain('；')
  }
})

test('tempSessionNoticeCard：退出与解散区分「离开」和「销毁群」', () => {
  const leaving = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'leaving' }) as any
  expect(leaving.header.template).toBe('grey')
  const leavingText = JSON.stringify(leaving)
  expect(leavingText).toContain('**正在退出**')
  expect(leavingText).toContain('群和会话保留')
  expect(leavingText).not.toContain('解散')

  const disbanding = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'disbanding' }) as any
  expect(disbanding.header.template).toBe('orange')
  expect(disbanding.body.elements[0].content).toBe('**正在解散**')
})

test('tempSessionNoticeCard：外部群 bye 说明机器人无法解散、须由群主在群设置里解散', () => {
  const retiring = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'retiring' }) as any
  expect(retiring.header.title.content).toBe('👋 项目*修复登录')
  expect(retiring.header.template).toBe('yellow')
  expect(retiring.body.elements).toHaveLength(1)
  expect(retiring.body.elements[0].content).toBe('**正在停止会话**\n外部群机器人无法解散，请群主在群设置里解散')
  // 外部群不会被解散：不能出现「正在解散」这种销毁群的状态。
  expect(JSON.stringify(retiring)).not.toContain('正在解散')
})

test('tempSessionNoticeCard：错误态保留原因，缺失时不伪造成功', () => {
  const withReason = tempSessionNoticeCard({
    chatName: '项目*修复登录',
    state: 'error',
    body: '建临时会话失败: temporary group name already exists',
  }) as any
  expect(withReason.header.template).toBe('red')
  const text = JSON.stringify(withReason)
  expect(text).toContain('操作失败')
  expect(text).toContain('temporary group name already exists')

  const empty = tempSessionNoticeCard({ chatName: '项目*修复登录', state: 'error' }) as any
  expect(JSON.stringify(empty)).toContain('未知错误')
  expect(JSON.stringify(empty)).not.toContain('已就绪')
})

test('btwListCard：汇总数量、当前群、模型与运行状态', () => {
  const card = btwListCard({
    projectName: 'project',
    entries: [
      {
        chatName: 'project*修复登录',
        createdAt: new Date(2026, 7, 22, 9, 5).getTime(),
        isCurrent: true,
        status: 'idle',
        running: true,
        provider: 'claude',
        model: 'claude-opus-4-1',
        effort: 'high',
      },
      {
        chatName: 'project*0821-1337',
        createdAt: null,
        isCurrent: false,
        status: null,
        running: false,
        provider: null,
        model: null,
        effort: null,
      },
    ],
  }) as any
  const text = JSON.stringify(card)

  expect(card.header.title.content).toBe('📋 bl · btw 列表')
  expect(card.header.template).toBe('turquoise')
  expect(text).toContain('共 **2** 个临时会话 · 已启动 **1** 个')
  expect(text).toContain('项目 `project` · 按创建时间倒序')
  expect(text).toContain('project*修复登录')
  expect(text).toContain('· 本群')
  expect(text).toContain('创建 08-22 09:05')
  expect(text).toContain('Claude')
  expect(text).toContain('claude-opus-4-1')
  expect(text).toContain('high')
  expect(text).toContain('🟢 空闲')
  expect(text).toContain('创建 MISS')
  expect(text).toContain('模型 MISS')
  expect(text).toContain('⚪ 未运行')
  expect(text).not.toContain('callback')
  // 列表只含本项目：项目名只在说明行出现一次，条目行不再逐条重复。
  const rows: string[] = card.body.elements[1].content.split('\n\n')
  expect(rows).toHaveLength(2)
  expect(rows.filter(row => row.includes('项目'))).toEqual([])
})

test('btwListCard：运行中会话在状态后写出子 Agent 与后台进程数，0 不显示', () => {
  const base = {
    createdAt: null, isCurrent: false, running: true,
    provider: 'claude' as const, model: null, effort: null,
  }
  const card = btwListCard({
    entries: [
      { ...base, chatName: 'project*后台', status: 'idle', workload: { background: 1, subagents: 2 } },
      { ...base, chatName: 'project*安静', status: 'idle', workload: { background: 0, subagents: 0 } },
      { ...base, chatName: 'project*读不到', status: 'working', workload: { background: null, subagents: 0 } },
    ],
  }) as any
  const rows: string[] = card.body.elements[1].content.split('\n\n')

  expect(rows[0]).toEndWith('🟢 空闲 · 🤖2·⏳1')
  expect(rows[1]).toEndWith('🟢 空闲')
  expect(rows[2]).toEndWith('⚙️ 工作中 · ⏳MISS')
})

test('btwListCard：空列表显示占位，不伪造条目', () => {
  const card = btwListCard({ projectName: 'project', entries: [] }) as any
  const text = JSON.stringify(card)
  expect(text).toContain('项目 `project`：还没有临时会话')
  expect(text).toContain('btw')
  expect(text).not.toContain('共 **')

  // 不带项目时保持原来的通用说明。
  expect(JSON.stringify(btwListCard({ entries: [] }))).toContain('_还没有临时会话')
})


test('large temporary session lists split on entry boundaries after escaping', async () => {
  const { btwListCards } = await import('./temp')
  const entries = Array.from({ length: 431 }, (_, i) => ({
    chatName: '项目*' + i + '🌟'.repeat(20), createdAt: null, isCurrent: false, running: false,
    status: null, provider: null, model: null, effort: null,
  }))
  const pages = btwListCards({ entries }).map(page => JSON.stringify(page))
  expect(pages.length).toBeGreaterThan(1)
  expect(pages.every(page => Buffer.byteLength(page) < 28000)).toBe(true)
  expect([...pages.join('').matchAll(/项目\*(\d+)🌟/g)].map(match => Number(match[1]))).toEqual(entries.map((_, i) => i))
})
