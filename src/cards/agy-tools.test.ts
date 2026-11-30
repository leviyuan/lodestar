import { describe, expect, test } from 'bun:test'

import { closeOpenMarkdownFence } from '../markdown-code'
import { displayToolName, summarizeToolInput, toolCallElement, toolCallPermissionElement } from './tool'

function panel(name: string, input: unknown, output: string | null = null, status: '⏳' | '✅' | '❌' = '✅') {
  const el = toolCallElement(3, name, input, output, status) as any
  return { header: el.header.title.content as string, body: el.elements[0].content as string }
}

/** agy 工具的正文不能退回通用的原始 JSON：参数名不出现在正文里。 */
function expectNoRawInput(body: string, input: Record<string, unknown>): void {
  for (const key of Object.keys(input)) expect(body).not.toContain(`"${key}"`)
}

/** `marker` 之前的 Markdown 没有未关闭的代码围栏，说明它本身不会被吞进代码块。 */
function expectOutsideFence(body: string, marker: string): void {
  const at = body.indexOf(marker)
  expect(at).toBeGreaterThan(0)
  const before = body.slice(0, at)
  expect(closeOpenMarkdownFence(before)).toBe(before)
}

const TASK_ID = '1f0c2a9e-7d4b-4c1e-9a55-3b2f6e8d0c11/task-2'

describe('Antigravity tool names', () => {
  test('every canonical agy tool has a Chinese display name', () => {
    const names = [
      'AgySchedule', 'AgyManageTask', 'AgyManageSubagents', 'AgySendMessage',
      'AgyDefineSubagent', 'AgyRunWorkflow', 'AgyEnterPlanMode', 'AgyArtifact',
    ]
    expect(Object.fromEntries(names.map(name => [name, displayToolName(name)]))).toEqual({
      AgySchedule: '定时任务',
      AgyManageTask: '后台任务',
      AgyManageSubagents: '子 Agent 管理',
      AgySendMessage: '发消息给 Agent',
      AgyDefineSubagent: '定义子 Agent',
      AgyRunWorkflow: '工作流',
      AgyEnterPlanMode: '交回规划',
      AgyArtifact: '产物',
    })
    // 前缀相同的未知名字仍按原名显示，不被误认。
    expect(displayToolName('AgyUnknownTool')).toBe('AgyUnknownTool')
  })
})

describe('AgySchedule', () => {
  test('one-shot timer shows the delay and the reminder text', () => {
    const input = { DurationSeconds: 15, Prompt: '检查 CI\n  是否通过', TimerCondition: 'never' }
    const { header, body } = panel('AgySchedule', input, '')

    expect(header).toBe('✅ 🔧 定时任务: 15 秒后 · 检查 CI 是否通过')
    expect(body).toContain('**类型**: 一次性定时\n**时间**: 15 秒后\n')
    expect(body).toContain('**提醒内容**\n检查 CI\n  是否通过')
    expect(body).not.toContain('提前结束条件')
    expect(body).not.toContain('**结果**')
    expectNoRawInput(body, input)
  })

  test('delays of 120 seconds and longer read as minutes or hours', () => {
    const delay = (seconds: unknown) => summarizeToolInput('AgySchedule', { DurationSeconds: seconds })
    expect(delay(15)).toBe('15 秒后')
    expect(delay(119)).toBe('119 秒后')
    expect(delay(150)).toBe('2.5 分钟后')
    expect(delay(300)).toBe('5 分钟后')
    expect(delay(5400)).toBe('90 分钟后')
    expect(delay(7200)).toBe('2 小时后')
    expect(delay(5400 * 2 + 1800)).toBe('3.5 小时后')
    expect(delay(3 * 86400)).toBe('72 小时后')
    expect(delay('600')).toBe('10 分钟后')

    expect(panel('AgySchedule', { DurationSeconds: 300 }).body).toContain('**时间**: 5 分钟后（300 秒）')
  })

  test('cron task lists the expression, limits and every flag', () => {
    const input = {
      CronExpression: '*/30 * * * *',
      MaxIterations: 5,
      IsDaemon: true,
      ExactTiming: true,
      TimerCondition: 'build_passed',
      Prompt: '巡检部署状态',
    }
    const { header, body } = panel('AgySchedule', input, 'Scheduled task-3')

    expect(header).toBe('✅ 🔧 定时任务: cron `*/30 * * * *` · 最多 5 次 · 常驻 · 巡检部署状态')
    expect(body).toContain([
      '**类型**: 周期任务',
      '**cron 表达式**: `*/30 * * * *`',
      '**最多次数**: 5 次',
      '**提前结束条件**: `build_passed`',
      '**常驻**: 是',
      '**精确时间**: 是',
      '',
      '**提醒内容**',
      '巡检部署状态',
    ].join('\n'))
    expect(body).toContain('**结果**')
    expect(body).toContain('Scheduled task-3')
    expectNoRawInput(body, input)
  })

  test('free-text end conditions stay prose and long reminders keep the schedule facts in the header', () => {
    expect(panel('AgySchedule', { DurationSeconds: 60, TimerCondition: '构建\n通过后' }).body)
      .toContain('**提前结束条件**: 构建 通过后')

    const summary = summarizeToolInput('AgySchedule', { CronExpression: '0 9 * * 1-5', MaxIterations: 3, Prompt: '每天检查'.repeat(40) })
    expect(summary.startsWith('cron `0 9 * * 1-5` · 最多 3 次 · 每天检查')).toBe(true)
    expect(summary.endsWith('…')).toBe(true)
    expect(summary.length).toBeLessThanOrEqual(81)
  })
})

describe('AgyManageTask', () => {
  test('summaries name the action and only the last segment of the task id', () => {
    const summary = (input: unknown) => summarizeToolInput('AgyManageTask', input)
    expect(summary({ Action: 'list' })).toBe('查看列表')
    expect(summary({ Action: 'status', TaskId: TASK_ID })).toBe('查看状态 task-2')
    expect(summary({ Action: 'kill', TaskId: TASK_ID })).toBe('终止 task-2')
    expect(summary({ Action: 'send_input', TaskId: TASK_ID, Input: 'y' })).toBe('发送输入 task-2')
    expect(summary({ Action: 'pause', TaskId: TASK_ID })).toBe('pause task-2')
  })

  test('body shows the full task id and the fenced input', () => {
    const input = { Action: 'send_input', TaskId: TASK_ID, Input: 'y\n' }
    const { header, body } = panel('AgyManageTask', input, '')

    expect(header).toBe('✅ 🔧 后台任务: 发送输入 task-2')
    expect(body).toContain(`**操作**: 发送输入\n**任务**: \`${TASK_ID}\``)
    expect(body).toContain('**输入**\n```\ny\n\n```')
    expect(body).not.toContain('**结果**')
    expectNoRawInput(body, input)
  })

  test('unknown actions stay visible as code and failures show their error', () => {
    const { header, body } = panel('AgyManageTask', { Action: 'pause', TaskId: TASK_ID }, 'task not found', '❌')

    expect(header).toBe('❌ 🔧 后台任务: pause task-2')
    expect(body).toContain('**操作**: `pause`')
    expect(body).toContain('**结果**')
    expect(body).toContain('task not found')
  })
})

describe('AgyManageSubagents', () => {
  test('summaries for list, kill and kill_all', () => {
    const summary = (input: unknown) => summarizeToolInput('AgyManageSubagents', input)
    expect(summary({ Action: 'list' })).toBe('查看列表')
    expect(summary({ Action: 'kill', ConversationIds: ['conv-a', 'conv-b'] })).toBe('终止 2 个')
    expect(summary({ Action: 'kill_all' })).toBe('全部终止')
  })

  test('body lists the conversation ids as inline code', () => {
    const input = { Action: 'kill', ConversationIds: ['conv-a', 'conv-b'] }
    const { header, body } = panel('AgyManageSubagents', input)

    expect(header).toBe('✅ 🔧 子 Agent 管理: 终止 2 个')
    expect(body).toBe('**操作**: 终止 2 个\n\n**子 Agent**\n- `conv-a`\n- `conv-b`')
    expectNoRawInput(body, input)

    const many = Array.from({ length: 25 }, (_, k) => `conv-${k}`)
    const manyBody = panel('AgyManageSubagents', { Action: 'kill', ConversationIds: many }).body
    expect(manyBody).toContain('- `conv-19`')
    expect(manyBody).not.toContain('`conv-20`')
    expect(manyBody).toContain('- 还有 5 个未显示')
  })
})

describe('AgySendMessage', () => {
  test('header carries the collapsed message head, body the recipient and the message', () => {
    const input = { Recipient: 'conv-a', Message: '请继续\n\n  实现第二步' }
    const { header, body } = panel('AgySendMessage', input, null, '⏳')

    expect(header).toBe('⏳ 🔧 发消息给 Agent: 请继续 实现第二步')
    expect(body).toBe('**收件 Agent**: `conv-a`\n\n**消息**\n请继续\n\n  实现第二步')
    expectNoRawInput(body, input)
  })

  test('a long message is cut without leaving its code fence open', () => {
    const message = `${'x'.repeat(1990)}\n\`\`\`ts\n${'y'.repeat(100)}\n\`\`\``
    const { body } = panel('AgySendMessage', { Recipient: 'conv-a', Message: message }, '已送达')

    expect(body).not.toContain('y'.repeat(10))
    expectOutsideFence(body, '**结果**')
  })
})

describe('AgyDefineSubagent', () => {
  test('header pairs name and description; body lists permissions and the system prompt', () => {
    const input = {
      Name: 'reviewer',
      Description: '审查改动\n只读代码',
      SystemPrompt: 'You review diffs.',
      EnableWriteTools: true,
      EnableSubagentTools: true,
      EnableMCPTools: true,
    }
    const { header, body } = panel('AgyDefineSubagent', input)

    expect(header).toBe('✅ 🔧 定义子 Agent: reviewer · 审查改动 只读代码')
    expect(body).toContain('**名称**: `reviewer`\n**说明**: 审查改动 只读代码\n**权限**: 写文件与命令、子 Agent、MCP')
    expect(body).toContain('**系统提示**\nYou review diffs.')
    expectNoRawInput(body, input)
  })

  test('no extra tools reads as read-only and the system prompt stops at 1500 characters', () => {
    const { body } = panel('AgyDefineSubagent', { Name: 'scout', Description: '查资料', SystemPrompt: 'p'.repeat(2000) })

    expect(body).toContain('**权限**: 只读')
    expect(body).toContain('p'.repeat(1500))
    expect(body).not.toContain('p'.repeat(1501))
  })
})

describe('AgyRunWorkflow', () => {
  test('body shows description, paths, args and the python script', () => {
    const input = {
      Description: '批量重命名',
      ScriptPath: '/work/rename.py',
      Cwd: '/work',
      Args: { pattern: '*.md' },
      Script: 'print("hi")',
      WaitMsBeforeAsync: 5000,
    }
    const { header, body } = panel('AgyRunWorkflow', input, 'renamed 3 files')

    expect(header).toBe('✅ 🔧 工作流: 批量重命名')
    expect(body).toContain('**说明**: 批量重命名\n**脚本路径**: `/work/rename.py`\n**工作目录**: `/work`')
    expect(body).toContain('**参数**\n```json\n{\n  "pattern": "*.md"\n}\n```')
    expect(body).toContain('**脚本**\n```python\nprint("hi")\n```')
    expect(body).toContain('**结果**')
    expect(body).toContain('renamed 3 files')
    expectNoRawInput(body, input)
  })

  test('summary falls back to the script path, then to a generic label; long scripts are cut', () => {
    expect(summarizeToolInput('AgyRunWorkflow', { ScriptPath: '/work/rename.py', Script: 'pass' })).toBe('/work/rename.py')
    expect(summarizeToolInput('AgyRunWorkflow', { Script: 'pass' })).toBe('Python 脚本')

    const script = 'print(1)\n'.repeat(300)
    const { body } = panel('AgyRunWorkflow', { Script: script })
    expect(body).toContain(`_已截断: 仅显示前 1500 / ${script.trimEnd().length} 字符。_`)
    expect(body).toContain('```python\n')
    expect(closeOpenMarkdownFence(body)).toBe(body)
  })
})

describe('AgyEnterPlanMode', () => {
  test('header and body carry the reason for handing back to planning', () => {
    const input = { reason: '接口不存在，\n需要重新规划' }
    const { header, body } = panel('AgyEnterPlanMode', input)

    expect(header).toBe('✅ 🔧 交回规划: 接口不存在， 需要重新规划')
    expect(body).toBe('**原因**\n接口不存在，\n需要重新规划')
    expectNoRawInput(body, input)
  })
})

describe('AgyArtifact', () => {
  const plan = '# 实施计划\n\n- 第一步：改卡片\n- 第二步：跑测试'

  test('renders the document as Markdown with the feedback request last', () => {
    const input = {
      file_path: '/work/brain/abc/implementation_plan.md',
      summary: '实现\n计划',
      content: plan,
      userFacing: true,
      requestFeedback: true,
    }
    const { header, body } = panel('AgyArtifact', input, '')

    // 面板默认折叠：等确认的产物在标题上注明。
    expect(header).toBe('✅ 🔧 产物: implementation_plan.md · 需要确认')
    expect(body).toBe([
      '**路径**: `/work/brain/abc/implementation_plan.md`',
      '**摘要**: 实现 计划',
      '',
      plan,
      '',
      '**需要确认**：Antigravity 等你确认后再执行，直接回复即可。',
    ].join('\n'))
    expectNoRawInput(body, input)
  })

  test('takes the base name of Windows paths and marks appends', () => {
    expect(summarizeToolInput('AgyArtifact', { file_path: 'C:\\work\\brain\\task.md' })).toBe('task.md')
    expect(panel('AgyArtifact', { file_path: '/work/task.md', content: '- [ ] 写测试', append: true }).body)
      .toContain('**路径**: `/work/task.md` · 追加写入')
  })

  test('cuts long documents at 3000 characters and closes the fence it cut through', () => {
    const content = `${'a'.repeat(2990)}\n\`\`\`ts\n${'x'.repeat(600)}\n\`\`\`\n尾巴`
    const { body } = panel('AgyArtifact', { file_path: '/work/walkthrough.md', content, requestFeedback: true }, 'saved')

    expect(body).toContain('a'.repeat(2990))
    expect(body).toContain('xxx')
    expect(body).not.toContain('xxxx')
    expect(body).not.toContain('尾巴')
    expectOutsideFence(body, '_已截断，仅显示前 3000 字符。_')
    expectOutsideFence(body, '**需要确认**')
    expectOutsideFence(body, '**结果**')
    expect(body.indexOf('_已截断')).toBeLessThan(body.indexOf('**需要确认**'))
    expect(body.indexOf('**需要确认**')).toBeLessThan(body.indexOf('**结果**'))
  })

  test('a short document with an unclosed fence cannot swallow what follows', () => {
    const { body } = panel('AgyArtifact', { file_path: '/work/plan.md', content: '运行：\n```bash\nbun test', requestFeedback: true })

    expect(body).not.toContain('已截断')
    expectOutsideFence(body, '**需要确认**')
  })
})

describe('existing renderers reused by agy', () => {
  test('WebSearch with only a query shows the query, before and after completion', () => {
    const pending = panel('WebSearch', { query: 'bun test runner' }, null, '⏳')
    expect(pending.header).toBe('⏳ 🔧 网页搜索: bun test runner')
    expect(pending.body).toContain('**动作**: 搜索')
    expect(pending.body).toContain('- `bun test runner`')

    const done = panel('WebSearch', { query: 'bun test runner' }, 'Bun ships a Jest-compatible test runner.')
    expect(done.header).toBe('✅ 🔧 网页搜索: bun test runner')
    expect(done.body).not.toContain('"query"')
  })

  test('ExitPlanMode shows the plan, whatever the order of its fields', () => {
    const { header, body } = panel('ExitPlanMode', { plan: '1. 改卡片\n2. 跑测试' })
    expect(header).toBe('✅ 🔧 确认计划: 1. 改卡片\n2. 跑测试')
    expect(body).toContain('1. 改卡片\n2. 跑测试')

    const reordered = { title: '卡片计划', planFilePath: '/work/plan.md', plan: '1. 改卡片' }
    expect(summarizeToolInput('ExitPlanMode', reordered)).toBe('1. 改卡片')
    expect(panel('ExitPlanMode', reordered).body).toContain('1. 改卡片')
    expect(panel('ExitPlanMode', reordered).body).not.toContain('卡片计划')
  })
})

describe('agy permission panels', () => {
  test('approval panels use the agy renderer and neutralize external images', () => {
    const input = {
      file_path: '/work/brain/abc/implementation_plan.md',
      content: '![架构图](https://example.com/arch.png)\n\n正文',
      requestFeedback: true,
    }
    const el = toolCallPermissionElement(2, 'AgyArtifact', input, 'req-1') as any
    const body = el.elements[0].content as string

    expect(el.header.title.content).toBe('🔐 等审批 · 产物: implementation_plan.md · 需要确认')
    expect(body).toContain('正文')
    expect(body).toContain('**需要确认**')
    expect(body).not.toContain('![')
    expectNoRawInput(body, input)
  })
})
