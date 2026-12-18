// 收口批次新能力的进度事件（SSE 推来的「正在读材料」、搜索进度、任务与剖面进度）。
// 适配层写入，页面组件用 useSyncExternalStore 读；只存在页面内存，不落浏览器存储。
export type BetaEvent =
  | { type: 'reading_material'; requestId?: string; at: number }
  | { type: 'search_started'; requestId?: string; queries: string[]; count: number; platforms?: string[]; at: number }
  | { type: 'search_progress'; requestId?: string; done: number; total: number; at: number }
  | { type: 'search_done' | 'search_failed' | 'search_cancelled' | 'search_revoked'; requestId?: string; state?: string; reason?: string; gaps?: string[]; at: number }
  | { type: 'task'; event: string; runId?: string; step?: number; actions?: string[]; at: number }
  | { type: 'decision'; event: string; runId?: string; step?: number; stage?: string; status?: string; at: number }
  | { type: 'idle'; at: number }

type Entry = { latest?: BetaEvent; version: number }
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
let version = 0

function emit() {
  version++
  for (const fn of listeners) fn()
}

export const betaEvents = {
  push(matterId: string, event: BetaEvent) {
    const entry = entries.get(matterId) ?? { version: 0 }
    entry.latest = event
    entry.version++
    entries.set(matterId, entry)
    emit()
  },
  clear(matterId: string, types?: BetaEvent['type'][]) {
    const entry = entries.get(matterId)
    if (!entry?.latest) return
    if (types && !types.includes(entry.latest.type)) return
    entry.latest = { type: 'idle', at: Date.now() }
    entry.version++
    emit()
  },
  latest(matterId: string): BetaEvent | undefined {
    return entries.get(matterId)?.latest
  },
  subscribe(fn: () => void) {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  },
  version: () => version,
}
