/** 单一耗时单位，最多一位小数；粗档位向下取整以保留「+」的下界含义。 */
export function formatDuration(seconds: number, rounding: 'nearest' | 'down' = 'nearest'): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'MISS'
  const [value, unit] = seconds >= 3600
    ? [seconds / 3600, 'h'] as const
    : seconds >= 60 ? [seconds / 60, 'm'] as const : [seconds, 's'] as const
  const rounded = rounding === 'down' ? Math.floor(value * 10) / 10 : Number(value.toFixed(1))
  return `${rounded}${unit}`
}

/** 休眠中的页脚状态：写几点继续，不写还剩多久，等待期间不用跟着改。最长 12 小时，跨天时带上日期。 */
export function sleepStatus(durationMs: number | null, now = Date.now()): string {
  if (durationMs === null) return '💤 休眠中'
  const [from, until] = [new Date(now), new Date(now + durationMs)]
  const pad = (value: number): string => String(value).padStart(2, '0')
  const day = until.getDate() === from.getDate() ? '' : `${pad(until.getMonth() + 1)}-${pad(until.getDate())} `
  return `💤 休眠中 · ${day}${pad(until.getHours())}:${pad(until.getMinutes())} 继续`
}
