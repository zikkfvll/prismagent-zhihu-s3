import type { Quote } from '@prism/agent-core'
import type { Model } from '@prism/model'
import { deepSeekModel, flash } from '@prism/model/deepseek'
import type { ApiOptions, ModelContext } from '../routes/types.ts'

export const LIVE_PRICE_VERSION = 'deepseek-flash-2026-11-26'
export const liveModelId = flash
export const liveBilling = { provider: 'deepseek', billingAccountRef: 'beta-team' } as const
export const liveTokenCount = (s: string) => Math.ceil(Buffer.byteLength(s) / 2) + 256

const holidays = new Map<number, readonly (readonly [number, number])[]>([
  [2026, [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]]],
  [2027, [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]]],
])

// 按北京时间峰值/谷值表出价；超出已冻结日历年份时保守按峰价预留，避免欠预留。
export function liveQuote(nowMs = Date.now()): Quote {
  const bj = new Date(nowMs + 8 * 3_600_000)
  const weekday = bj.getUTCDay()
  const hour = bj.getUTCHours()
  let peak = true
  if (weekday === 0 || weekday === 6 || !(hour >= 9 && hour < 12 || hour >= 14 && hour < 18)) {
    peak = false
  } else {
    const table = holidays.get(bj.getUTCFullYear())
    const mmdd = (bj.getUTCMonth() + 1) * 100 + bj.getUTCDate()
    if (table?.some(([start, end]) => mmdd >= start && mmdd <= end)) peak = false
  }
  return peak
    ? { version: LIVE_PRICE_VERSION, period: 'peak', miss: 200, hit: 4, output: 800 }
    : { version: LIVE_PRICE_VERSION, period: 'offPeak', miss: 100, hit: 2, output: 400 }
}

// D3/R 内测档：主答与辅助车道均关闭思考，派生模型沿用相同的派发检查。
export function liveModel(ctx: ModelContext, options: ApiOptions, disabled: () => boolean,
  personalKey?:()=>Promise<string|undefined>): Model {
  const source = ctx.profile.funding === 'personal'
    ? deepSeekModel({thinking:false,apiKey:personalKey ?? (async () => undefined)})
    : options.modelFor?.(ctx) ?? deepSeekModel({thinking:false})
  return guarded(source, ctx, options, disabled)
}

function guarded(source: Model, ctx: ModelContext, options: ApiOptions, disabled: () => boolean): Model {
  return {
    async *generate(req, signal, first) {
      try {
        if (options.beforeModel) await options.beforeModel({ ...ctx, signal })
        signal.throwIfAborted()
        if (disabled()) throw new Error('stale_authority')
      } catch (e) {
        yield { type: 'usage', usage: { inputMissTokens: 0, inputHitTokens: 0, outputTokens: 0 } }
        throw e
      }
      yield* source.generate(req, signal, first)
    },
    discardReasoning() { source.discardReasoning() },
    ...(source.reasoningBytes && { reasoningBytes: req => source.reasoningBytes!(req) }),
    ...(source.fork && { fork: () => guarded(source.fork!(false), ctx, options, disabled) }),
  }
}
