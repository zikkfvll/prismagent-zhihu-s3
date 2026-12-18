import type { Clock, RunProfile } from './ports.ts'

export type Failure =
  | { kind: 'validation' | 'network' | 'transient' }
  | { kind: 'rate_limit', retryAfterMs?: number }
  | { kind: 'bad_request' | 'auth' | 'balance' | 'length' | 'content_filter' | 'cancelled' | 'unknown' }

export interface RetryContext {
  mode: RunProfile['mode']
  calls: number
  attempt: number
  remainingMs: number
  permitted: boolean
  affordable: boolean
  uncertain: boolean // 上一次付费调用是否可能已执行且用量未知
  planApproved: boolean
  extraUsed?: boolean
  remainingCalls?: number
}

// null 表示停止，0 表示可以立即纠错。等待结束后 beginAttempt 仍需重查时间、权限、额度。
export function retryDelay(failure: Failure, ctx: RetryContext, random = Math.random): number | null {
  if (!ctx.permitted || !ctx.affordable || ctx.attempt !== 1) return null
  if (ctx.mode === 'chat') {
    if (ctx.extraUsed !== undefined || ctx.remainingCalls !== undefined) {
      if (ctx.extraUsed || (ctx.remainingCalls ?? 1) <= 0) return null
    } else if (ctx.calls !== 1) return null
  }
  if (ctx.uncertain && (ctx.mode !== 'task' || !ctx.planApproved)) return null

  let delay: number
  switch (failure.kind) {
    case 'validation':
      delay = 0
      break
    case 'rate_limit':
    case 'transient':
    case 'network':
      delay = (failure.kind === 'rate_limit' ? failure.retryAfterMs : undefined) ?? (200 + Math.floor(random() * 801))
      break
    default:
      return null
  }
  if (!Number.isSafeInteger(delay) || delay < 0 || !Number.isSafeInteger(ctx.remainingMs)) return null
  return ctx.remainingMs - delay >= 5_000 ? delay : null
}

type Circuit = { failures: number, blockedUntil?: number, probing: boolean }
type Complete = (outcome: 'ok' | 'transient' | 'other') => void

// 每个进程共享一个实例，按供应商/模型隔离。只放行正常请求试探，不额外调模型。
export function modelCircuit(clock: Pick<Clock, 'now'>) {
  const states = new Map<string, Circuit>()
  function enter(model: string): Complete | null {
    const state = states.get(model) ?? { failures: 0, probing: false }
    if (state.blockedUntil !== undefined) {
      if (clock.now() < state.blockedUntil || state.probing) return null
      state.probing = true
    }
    states.set(model, state)
    let completed = false
    return outcome => {
      // 熔断前仍在飞的请求，不能靠迟到的成功提前解除熔断。
      if (completed || states.get(model) !== state) return
      completed = true
      if (outcome !== 'transient') {
        state.failures = 0
        state.probing = false
        delete state.blockedUntil
      } else if (++state.failures >= 3) {
        states.set(model, { failures: 3, blockedUntil: clock.now() + 30_000, probing: false })
      }
    }
  }
  return { enter }
}
