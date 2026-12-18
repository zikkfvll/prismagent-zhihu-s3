export const day = 86_400_000, interval = 300_000
export const incidents = ['overrun','permission','citation','duplicate'] as const
export const failures = {
  overrun:'额度超限', permission:'越权风险', citation:'错引风险', duplicate:'重复扣费风险',
  rejected:'首试业务拒绝', fallback:'程序兜底', slow:'超过 10 秒', pending:'费用待核',
  failed:'运行失败', cancelled:'取消',
}
export type Failure = keyof typeof failures
export interface Sample {
  trace: string
  at: number
  mode: 'chat' | 'task'
  status: string
  totalMs: number
  paid: number
  failures: Failure[]
}

// nearest rank，不插值。没有可操作的 AI 交付时，不能把快速兜底作为达标样本。
function p90(values: number[]) {
  return values.length ? values.sort((a,b) => a-b)[Math.ceil(values.length * 0.9)-1] : null
}
function windowAt(rows: Sample[], end: number) {
  const turns = rows.filter(r => r.at > end-day && r.at <= end && r.mode === 'chat' &&
    (r.status === 'done' || r.status === 'failed'))
  const count = (f: Failure) => turns.filter(t => t.failures.includes(f)).length
  const latency = p90(turns.map(t => t.failures.includes('fallback') || t.status === 'failed' ? Infinity : t.totalMs))
  const billed = turns.filter(t => !t.failures.includes('pending'))
  const cost = p90(billed.map(t => t.paid))
  const n = turns.length, rejected = count('rejected'), fallback = count('fallback')
  return {end,n,rejected,fallback,paidCount:billed.length,cost,latency:Number.isFinite(latency) ? latency : null,
    slow:turns.filter(t => t.totalMs > 10_000 || t.status === 'failed' || t.failures.includes('fallback')).length,
    expensive:billed.filter(t => t.paid > 40_000).length,
    breach:{latency:n >= 30 && latency !== null && latency > 10_000,
      rejected:n >= 30 && rejected*20 > n, fallback:n >= 30 && fallback*20 > n,
      cost:billed.length >= 30 && cost !== null && cost > 40_000}}
}
export const metrics = ['latency','rejected','fallback','cost'] as const
export function evaluate(rows: Sample[], now: number) {
  const tick = Math.floor(now/interval)*interval
  const current = windowAt(rows,tick), previous = windowAt(rows,tick-interval)
  const pinned = metrics.filter(k => current.breach[k] && previous.breach[k])
  // 一轮有多张票、多次重试也只报一次同类事件。按窗口重建，不保留已删除的告警快照。
  const recent = rows.filter(r => r.at > now-day && r.at <= now)
  const critical = incidents.flatMap(type => {
    const ids = new Set(recent.filter(t => t.failures.includes(type)).map(t => t.trace))
    return ids.size ? [{type,count:ids.size}] : []
  })
  const live = windowAt(rows,now)
  return {current,previous,pinned,critical,live}
}

// 定时巡检只记正在告警的类别，既不长期持有 trace，也不因同一事件持续跨窗而刷屏。
export function transitions() {
  let active = new Set<string>()
  return ({pinned,critical}:ReturnType<typeof evaluate>) => {
    const next = new Set<string>([...pinned,...critical.map(c=>c.type)])
    const opened = [...next].filter(k=>!active.has(k))
    const recovered = [...active].filter(k=>!next.has(k))
    active = next
    return {opened,recovered}
  }
}
