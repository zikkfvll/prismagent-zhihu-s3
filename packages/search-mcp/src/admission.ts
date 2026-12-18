import { deny, type Status } from './contract.ts'
import { dayOf } from './ledger.ts'
import type { Provider } from './providers.ts'

interface Gate {
  tokens:number[]
  last:number
  calls:number
  day:string
  failures:number
  blockedUntil:number
  probing:boolean
  epoch:number
}

// 不排无界队列。占满时立即返可重试时间，由宿主在剩余时限内重新走授权。
export function gates() {
  let active = 0
  const byAccount = new Map<string,Gate>()
  return function admit(provider: Provider, now: number, reserve: () => string) {
    const {account,rate} = provider
    const day = dayOf(now), max = [rate.second,rate.minute], windows = [1000,60_000]
    const state: Gate = byAccount.get(account) ?? {
      tokens:max,last:now,calls:0,day,failures:0,blockedUntil:0,probing:false,epoch:0,
    }
    const probe = state.blockedUntil > 0
    if (state.probing || state.blockedUntil > now) deny('CIRCUIT_OPEN',Math.max(1,state.blockedUntil-now))
    if (active >= 2) deny('RATE_LIMITED',100)
    const elapsed = Math.max(0,now-state.last)
    const tokens = max.map((n,i) => Math.min(n,state.tokens[i] + elapsed*n/windows[i]))
    const wait = Math.max(...tokens.map((n,i) => Math.ceil((1-n)*windows[i]/max[i])))
    if (wait > 0) deny('RATE_LIMITED',wait)
    if (day === state.day && state.calls >= rate.day) deny('RATE_LIMITED',86_400_000 - (now+28_800_000)%86_400_000)
    const requestId = reserve()
    const epoch = state.epoch
    state.tokens = tokens.map(n => n-1)
    state.last = Math.max(state.last,now)
    state.calls = state.day === day ? state.calls+1 : 1
    state.day = day
    state.probing = probe
    byAccount.set(account,state)
    active++
    return { requestId, done(status: Status, at: number, upstreamFailure: boolean) {
      active--
      if (epoch !== state.epoch) return
      state.probing = false
      if (status === 'ok' || status === 'empty') {
        state.failures = state.blockedUntil = 0
      } else if (upstreamFailure && ++state.failures >= 3) {
        state.blockedUntil = at + 60_000
        state.epoch++
      }
    } }
  }
}
