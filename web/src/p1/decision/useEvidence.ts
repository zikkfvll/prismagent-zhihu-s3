import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Decision, DecisionReceipt, Source } from '../../../../packages/contracts/src/decision'

type TimedSources = {
  runId: string
  version: number
  sources: Source[]
  monotonicEnd: number
  wallEnd: number
}

const remaining = (view: TimedSources) => Math.min(view.monotonicEnd - performance.now(), view.wallEnd - Date.now())

/**
 * A one-shot reply may include time-limited external text. The stored view may
 * only supply the current status of those sources, even after a reconnection.
 */
export function useEvidence(state: Decision | undefined, version: number, visible: boolean) {
  const generation = useRef(0)
  const [view, setView] = useState<TimedSources>()
  const authorized = visible && !!view && !document.hidden && !state?.gate.stale &&
    view.version === version && view.runId === state?.task?.runId &&
    !!state?.research?.some(source => source.runId === view.runId)
  function clear() {
    generation.current++
    setView(undefined)
  }

  useLayoutEffect(() => {
    if (!visible) clear()
  }, [visible])

  useEffect(() => {
    const hide = () => { if (document.hidden) clear() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', clear)
    return () => {
      generation.current++
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', clear)
    }
  }, [])

  useLayoutEffect(() => {
    if (!view) return
    if (!authorized || remaining(view) <= 0) {
      setView(undefined)
      return
    }
    const drop = () => setView(current => current === view ? undefined : current)
    const check = () => { if (remaining(view) <= 0) drop() }
    const timer = window.setTimeout(drop, Math.max(0, Math.floor(remaining(view))))
    window.addEventListener('focus', check)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', check)
    }
  }, [view, authorized])

  function begin(requestId: string) {
    clear()
    const ticket = generation.current
    const start = performance.now(), wall = Date.now()
    const foreground = visible && !document.hidden
    return (reply: DecisionReceipt) => {
      const { sourceTtlMs: ttl, runId, sources } = reply
      if (!foreground || document.hidden || ticket !== generation.current || reply.requestId !== requestId ||
        !runId || !sources?.length || !sources.every(item => item.runId === runId) ||
        !ttl || !Number.isInteger(ttl) || ttl > 60_000 || ttl <= 0 ||
        !reply.status || !['done', 'partial', 'paused'].includes(reply.status)) return
      // Charge the whole request duration against the server's remaining time.
      // Neither a slow response nor a backward wall-clock adjustment extends it.
      const next = { version: reply.version, runId, sources, monotonicEnd: start + ttl, wallEnd: wall + ttl }
      if (remaining(next) > 0) setView(next)
    }
  }
  const fresh = authorized && remaining(view) > 0 ? view.sources : []
  const sources = (state?.research ?? []).map((row): Source => {
    if (row.provider === 'personal') return row
    const permitted = fresh.find(item => item.provider === row.provider && item.id === row.id &&
      item.runId === row.runId && item.version === row.version && item.start === row.start &&
      item.end === row.end && item.status === 'original' && item.quote)
    if (permitted && (row.status === 'expired' || row.status === 'original')) return permitted
    return { ...row, quote: undefined, relation: undefined, status: row.status === 'original' ? 'expired' : row.status }
  })
  return { begin, clear, sources }
}
