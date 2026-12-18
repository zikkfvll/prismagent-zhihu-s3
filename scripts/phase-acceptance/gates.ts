import type { Model } from '@prism/model'
import type { Options } from '../../apps/api/src/decision/types.ts'

// offlineModel returns an injected expert verbatim. Put the gate OUTSIDE the
// metered generator (including forks), before it can reserve or send anything.
export function gatedExperts(options: Options): Options {
  const { expertModel, beforeExpert } = options
  if (!expertModel || !beforeExpert) return options
  return { ...options, beforeExpert: undefined, expertModel(role) {
    const wrap = (model: Model): Model => ({
      discardReasoning: () => model.discardReasoning(),
      reasoningBytes: req => model.reasoningBytes?.(req) ?? 0,
      fork: model.fork && (thinking => wrap(model.fork!(thinking))),
      async *generate(req, signal, first) {
        signal.throwIfAborted()
        await beforeExpert(role, signal)
        signal.throwIfAborted()
        yield* model.generate(req, signal, first)
      },
    })
    return wrap(expertModel(role))
  } }
}

export function blocker() {
  const start = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  async function hold(signal?: AbortSignal) {
    signal?.throwIfAborted()
    start.resolve()
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal!.reason)
    signal?.addEventListener('abort', abort, { once: true })
    try { await Promise.race([gate.promise, cancelled.promise]) }
    finally { signal?.removeEventListener('abort', abort) }
  }
  async function during<T>(label: string, request: Promise<T>, action: () => Promise<void>, timeoutMs = 30_000) {
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => timeout.reject(new Error(`pause_timeout:${label}:${timeoutMs}`)), timeoutMs)
    try {
      await Promise.race([start.promise, request.then(() => { throw new Error(`pause_early_end:${label}`) }), timeout.promise])
      clearTimeout(timer)
      await action()
    } finally {
      clearTimeout(timer)
      gate.resolve()
      // The HTTP client also imposes a deadline. Always drain before server.close().
      await Promise.allSettled([request])
    }
    return request
  }
  return { started: start.promise, open: gate.resolve, hold, during }
}
