import { useEffect, useRef, useState } from 'react'
import { ApiError, advance, blank, commandBody, identifier, matterUrl, request, terminal, transientAnswer } from './client'
import type { DecisionProps, Mode, Progress } from './ports'
import type { Answer, Snapshot } from './types'

type Sent = { kind: string; requestId: string; text?: string; epoch: number }
type Retry = { requestId: string; kind: string; send: () => void; dismiss: () => void }
const channel = 'prism-p1-view'
const describe = (error: unknown) => error instanceof ApiError ? error.message : '读取失败，请刷新页面。'

/** 一个组件实例只绑定一个事项。断线只读快照，写操作只随用户动作发送。 */
export function useMatter(id: string, mode: Mode, reset: DecisionProps['deleted'], recheckAccess: () => void) {
  const url = matterUrl(id)
  const current = useRef(blank(id))
  const exists = useRef(false)
  const [snapshot, publish] = useState(current.current)
  const [ready, setReady] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<Sent[]>([])
  const [progress, setProgress] = useState<Record<string, Progress>>({})
  const [temporary, show] = useState<Answer>()
  const [retry, offer] = useState<Retry>()
  const active = useRef(new Map<string, Sent>()).current
  const retries = useRef(new Map<string, string>()).current
  const serial = useRef(0)
  const epoch = useRef(0)
  const last = useRef('')
  const lifecycle = useRef(new AbortController()).current
  const bus = useRef<BroadcastChannel | null>(null)
  const stop = () => { lifecycle.abort(); retries.clear(); active.clear() }
  const invalidate = (security = false) => {
    ++epoch.current
    show(undefined)
    setProgress({})
    if (security) {
      ++serial.current
      offer(undefined)
      retries.clear()
      for (const [key, sent] of active) active.set(key, { ...sent, text: undefined })
      setPending([...active.values()])
      setReady(false)
    }
  }
  const deleted: DecisionProps['deleted'] = status => {
    bus.current?.postMessage({ id, deleted: true, status })
    stop()
    reset(status)
  }
  function handle(error: unknown) {
    if (lifecycle.signal.aborted) return
    if (error instanceof ApiError && error.code === 'read_only') recheckAccess()
    setProblem(describe(error))
  }
  async function refresh(): Promise<Snapshot> {
    const ticket = ++serial.current
    show(undefined)
    try {
      const next = await request<Snapshot>(url, lifecycle.signal)
      if (next.matterId !== id || !Array.isArray(next.messages)) throw new ApiError(0, 'snapshot')
      if (!lifecycle.signal.aborted && ticket === serial.current && next.version >= current.current.version) {
        current.current = next
        exists.current = true
        publish(next)
        setReady(true)
      }
    } catch (error) {
      if (lifecycle.signal.aborted || ticket !== serial.current) return current.current
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        invalidate(true)
        current.current = blank(id)
        publish(current.current)
      }
      if (!(error instanceof ApiError) || error.status !== 404) throw error
      if (exists.current) { stop(); reset() }
      else {
        const features = await request<Snapshot['features']>('/api/p1/features', lifecycle.signal).catch(error => {
          if (error instanceof ApiError && error.status === 404) return blank(id).features
          throw error
        })
        if (!lifecycle.signal.aborted && ticket === serial.current) {
          current.current = { ...current.current, features }
          publish(current.current)
          setReady(true)
        }
      }
    }
    return current.current
  }
  const reload = () => { void refresh().catch(handle) }
  useEffect(() => {
    reload()
    const sse = new EventSource(url + '/events')
    const decisions = new Set<string>()
    let connected = false
    sse.onopen = () => { if (connected) reload(); connected = true }
    sse.onerror = () => show(undefined)
    sse.onmessage = ({ data }) => {
      let event: Progress
      try { event = JSON.parse(data) } catch { return }
      if (!event || event.matterId && event.matterId !== id || lifecycle.signal.aborted) return
      const { type, requestId } = event
      if (type === 'refresh' || type === 'reset') {
        invalidate(event.reason === 'security_abort')
        reload()
        return
      }
      const own = active.get(requestId)
      if (terminal.test(type) && (type !== 'reply' || !own && requestId !== last.current)) reload()
      if (!identifier.test(requestId) || !own || own.epoch !== epoch.current) return
      if (type === 'decision_progress' && !decisions.has(requestId)) { decisions.add(requestId); reload() }
      if (type === 'decision_result') decisions.delete(requestId)
      setProgress(all => ({ ...all, [requestId]: advance(all[requestId], event) }))
    }
    if (typeof BroadcastChannel === 'function') {
      bus.current = new BroadcastChannel(channel)
      bus.current.onmessage = ({ data }) => {
        if (data?.id === id && data.deleted) { stop(); reset(data.status) }
        else { invalidate(!!data?.deleted || !!data?.security); reload() }
      }
    }
    const visible = () => { if (!document.hidden) reload() }
    const resume = (event: PageTransitionEvent) => { if (event.persisted) { invalidate(true); reload() } }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', reload)
    window.addEventListener('pageshow', resume)
    return () => {
      stop()
      sse.close()
      bus.current?.close()
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', reload)
      window.removeEventListener('pageshow', resume)
    }
  }, [id])
  const command: DecisionProps['command'] = async <T,>(kind: string, fields: Record<string, unknown> = {}, options?: { requestId?: string }) => {
    const requestId = options?.requestId ?? crypto.randomUUID()
    if (!ready || active.has(requestId) || lifecycle.signal.aborted) throw new ApiError(409, 'pending')
    if (mode === 'readonly' && !kind.endsWith('_cancel')) throw new ApiError(503, 'read_only')
    const before = current.current
    const body = commandBody(before, kind, requestId, fields, retries.get(requestId))
    const security = /^(edit|revoke_ledger|material_(revoke|delete)|memory_(grant|correct|delete))$/.test(kind)
    if (kind === 'chat_cancel' || security) invalidate()
    show(undefined)
    const token = epoch.current
    active.set(requestId, { kind, requestId, epoch: token, text: kind === 'chat' ? String(fields.text) : undefined })
    setProblem('')
    setPending([...active.values()])
    try {
      const result = await request<T>(url + '/commands', lifecycle.signal, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      })
      retries.delete(requestId)
      if (lifecycle.signal.aborted) throw new ApiError(404, 'gone')
      if (kind === 'chat') last.current = requestId
      bus.current?.postMessage({ id, security })
      const ticket = serial.current + 1
      const after = await refresh().catch(handle)
      if (kind === 'chat' && after && !lifecycle.signal.aborted && ticket === serial.current && token === epoch.current) {
        show(transientAnswer(before, after, requestId, result))
        const source = (result as { source?: string })?.source
        if (source === 'stale') setProblem('本轮没有可恢复的回复，请核对原话和权限。')
        if (source === 'interrupted') setProblem('本轮已中断，没有生成回复。原话已保存，请重新发送。')
      }
      return result
    } catch (error) {
      if (error instanceof ApiError && error.status === 0 && options?.requestId && !lifecycle.signal.aborted && token === epoch.current) retries.set(requestId, body)
      else retries.delete(requestId)
      if (error instanceof ApiError && [0, 401, 403, 404, 409, 503].includes(error.status)) await refresh().catch(handle)
      handle(error)
      throw error
    } finally {
      active.delete(requestId)
      setPending([...active.values()])
      setProgress(all => { const next = { ...all }; delete next[requestId]; return next })
    }
  }
  function run(kind: string, fields?: Record<string, unknown>, done?: (value: unknown) => void) {
    const requestId = crypto.randomUUID()
    const dismiss = () => { retries.delete(requestId); offer(undefined); setProblem('') }
    const send = () => {
      offer(undefined)
      void command(kind, fields, { requestId }).then(done, () => {
        if (!retries.has(requestId)) return
        const confirmed = kind === 'chat' && current.current.answers.find(a => a.requestId === requestId)
        if (confirmed) { dismiss(); done?.(confirmed) }
        else offer({ requestId, kind, send, dismiss })
      })
    }
    send()
  }
  return { snapshot, persisted: exists.current, ready, pending, progress, command, run, retry, temporary, refresh, deleted, problem, setProblem }
}
