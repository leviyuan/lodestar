/** 一次执行一件事的先进先出队列；前一件失败不影响后面的。 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  /** `signal` 取消时，还没轮到的立即以取消原因结束、不再执行，后面的也不会因此插队；已经开始的由 `work` 自己响应取消。 */
  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const ahead = this.tail
    let leave!: () => void
    const left = new Promise<void>(resolve => { leave = resolve })
    this.tail = ahead.then(() => left)
    try {
      await untilTurn(ahead, signal)
      return await work()
    } finally { leave() }
  }
}

function untilTurn(ahead: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return ahead
  return new Promise((resolve, reject) => {
    const cancel = (): void => reject(signal.reason)
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    void ahead.then(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    })
  })
}
