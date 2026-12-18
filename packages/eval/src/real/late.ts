import type { Model, ModelEvent } from '@prism/model'

// 评测宿主只在业务截止时分离回执。主动取消仍立刻停止网络。
// 不重发请求。计时截止后，同一条流只供外层账本对账，不进入下一轮上下文。
export function deadlineView(inner: Model) {
  const drains: (() => Promise<void>)[] = []
  let drained: Promise<void> = Promise.resolve()
  let retired = false
  const model: Model = {
    reasoningBytes: req => inner.reasoningBytes?.(req) ?? 0,
    fork: inner.fork && (thinking => {
      const child = deadlineView(inner.fork!(thinking))
      drains.push(child.drain)
      return child.model
    }),
    // runChat 在退出时会清理推理。对已隔离的流，提前清理会令 createModel
    // 终止读取，丢掉同一请求的末帧回执。此时禁止复用，在流结束后清理。
    discardReasoning() { if (!retired) inner.discardReasoning() },
    async *generate(req, signal, first) {
      if (retired) throw new Error('retired_stream')
      signal.throwIfAborted()
      const upstream = new AbortController()
      const timer = AbortSignal.timeout(req.timeoutMs)
      const end = AbortSignal.any([timer, signal])
      let interrupt!: () => void
      const expired = new Promise<null>(resolve => { interrupt = () => resolve(null) })
      const stop = () => {
        retired = true
        if (end.reason?.name !== 'TimeoutError') upstream.abort()
        interrupt()
      }
      end.addEventListener('abort', stop, { once: true })
      const iterator = inner.generate({ ...req, timeoutMs: Math.max(45_000, req.timeoutMs) }, upstream.signal,
        kind => { if (!end.aborted && !retired) first?.(kind) })[Symbol.asyncIterator]()
      let detached = false
      try {
        for (;;) {
          const pending: Promise<IteratorResult<ModelEvent>> = iterator.next()
          const next = await Promise.race([pending, expired])
          if (!next || end.aborted) {
            detached = true
            const tail = pending
            drained = (async () => {
              try {
                let rest = await tail
                while (!rest.done) rest = await iterator.next()
              } catch { /* 无票则保留原预留。 */ }
              finally { inner.discardReasoning() }
            })()
            throw end.reason
          }
          if (next.done) return
          yield next.value
        }
      } finally {
        end.removeEventListener('abort', stop)
        if (!detached) {
          try { await iterator.return?.() }
          finally { if (retired) inner.discardReasoning() }
        }
      }
    },
  }
  return { model, drain: async (): Promise<void> => { await Promise.all([drained, ...drains.map(d => d())]) } }
}
