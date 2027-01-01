import type { TokenEvent } from './report'

// 每次刷新都要独立去重。线程只复用指纹到下标的映射，绝不复用“已计入”的状态。
const MAX_IDS = 600_000
const REQUEST = 1
const FRAME = 2
interface Pair { key: number; frame: number }

class Keys {
  readonly ids = new Map<string, number>()
  readonly pairs = new WeakMap<TokenEvent, Pair>()

  index(key: string): number {
    const known = this.ids.get(key)
    if (known !== undefined) return known
    const index = this.ids.size + 1 // 0 表示没有关联帧
    this.ids.set(key, index)
    return index
  }
}

export class TpmKeys {
  private retained = new Keys()

  /** 首轮处理原始行后，断点才生成脱敏副本。把本轮已经分配的下标同时挂给副本，
   * 下次追加不必再用十几万个指纹逐一查表。未计入的行不分配位置。 */
  link(event: TokenEvent) {
    if (!event.keyDigest) return
    const key = this.retained.ids.get(event.keyDigest)
    const frame = event.frameDigest ? this.retained.ids.get(event.frameDigest) : 0
    if (key && frame !== undefined) this.retained.pairs.set(event, { key, frame })
  }

  fresh(): TpmClaims {
    const keys = this.retained
    return new TpmClaims(keys, () => {
      // 单次特别大的扫描仍须完整去重，但不能让它占用整个空闲期。
      if (this.retained === keys) this.retained = new Keys()
    })
  }
}

/** 与 TokenCollector 的请求和帧两套集合对应。新统计时刻使用全零表，
 * 目录变化、窗口滑动、分叉副本出现或消失都不会继承上一次的去重选择。 */
export class TpmClaims {
  private marks: Uint8Array

  constructor(private readonly keys: Keys, private readonly overflow: () => void) {
    this.marks = new Uint8Array(keys.ids.size + 4096)
  }

  has(key: string, frame?: string): boolean {
    return !!this.marks[this.keys.ids.get(key) ?? 0] ||
      !!(frame && (this.marks[this.keys.ids.get(frame) ?? 0] & FRAME))
  }

  /** 返回 true 表示本次已经计过。中间块不占位置，终态即使重复也要登记帧别名。 */
  claim(event: TokenEvent, key: string, frame: string | undefined, interim: boolean): boolean {
    let pair = this.keys.pairs.get(event)
    if (!pair) {
      pair = { key: this.keys.index(key), frame: frame ? this.keys.index(frame) : 0 }
      if (event.keyDigest && !event.key) this.keys.pairs.set(event, pair)
      if (this.keys.ids.size > MAX_IDS) this.overflow()
    }
    if (pair.key >= this.marks.length || pair.frame >= this.marks.length) {
      const larger = new Uint8Array(Math.max(this.marks.length * 2, this.keys.ids.size + 1))
      larger.set(this.marks)
      this.marks = larger
    }
    const flags = this.marks[pair.key]
    const frameSeen = (this.marks[pair.frame] & FRAME) !== 0
    const known = !!flags || frameSeen
    if (!interim) {
      if (pair.frame) {
        if (frameSeen && !(flags & REQUEST)) this.marks[pair.key] |= FRAME
        this.marks[pair.frame] |= FRAME
      }
      if (!known) this.marks[pair.key] |= REQUEST
    }
    return known
  }
}
