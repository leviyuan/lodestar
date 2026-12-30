/** Read results can contain source text even when the tool failed. Keep
 * only the file selection and a fixed receipt in group-visible steps. */
export function isSubagentReadTool(name: string): boolean {
  return /(?:^|\.|__)(?:read|read_?(?:text_|media_|multiple_)?files?|view_file)$/i.test(name)
}

export function subagentReadInput(input: any): string {
  const path = input?.file_path ?? input?.path ?? input?.Path ?? input?.AbsolutePath
  const paths = Array.isArray(input?.paths) ? input.paths.filter((p: unknown) => typeof p === 'string') : []
  const parts = [typeof path === 'string' ? path : paths.join(', ')]
  for (const key of ['offset', 'limit']) {
    const value = input?.[key]
    if (Number.isSafeInteger(value) && value >= 0) parts.push(`${key} ${value}`)
  }
  if (typeof input?.pages === 'string' && /^\d+(?:-\d+)?$/.test(input.pages)) parts.push(`pages ${input.pages}`)
  return parts.filter(Boolean).join(' · ')
}

export function subagentReadResult(isError: boolean): string {
  return isError ? '❌ 读取失败' : '已读取'
}
