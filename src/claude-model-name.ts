/** 供卡片与离线报告共用。只转换显示名称，不改变原始模型标识。 */
export function claudeModelDisplayName(model: string | null | undefined): string {
  const id = model?.trim().replace(/^claude:/i, '').replace(/\[1m\]$/i, '')
  if (!id) return 'MISS'
  const match = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(id)
  if (!match) return id
  const family = match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1).toLowerCase()
  return `${family} ${match[2]}${match[3] ? `.${match[3]}` : ''}`
}
