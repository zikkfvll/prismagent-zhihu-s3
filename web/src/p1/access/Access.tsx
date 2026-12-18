import { useEffect, useRef, useState } from 'react'
import { ApiError, request } from '../client'
import type { AccessProps, Features } from '../ports'
import './access.css'

type AccessState = { mode: 'invite' | 'open' | 'legacy' | 'readonly', legacyOrigin: string, features: Features }
type View = AccessState | { mode: 'checking' | 'unavailable' | 'standard' }

// Only the original non-isolated API can omit this route. Losing a previously
// established isolation check never enables the standard session path.
export function Access({ startSession, revision, children }: AccessProps) {
  const [view, setView] = useState<View>({ mode: 'checking' })
  const [note, setNote] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const isolated = useRef(false)
  const issued = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    let closed = false, running = false
    const changed = new AbortController()
    async function check() {
      if (closed || running) return
      running = true
      try {
        const signal = AbortSignal.any([changed.signal, AbortSignal.timeout(15_000)])
        const state = await request<AccessState>('/api/p1/access', signal).catch(error => {
          if (!isolated.current && error instanceof ApiError && error.status === 404) return undefined
          throw error
        })
        if (closed) return
        if (!state) {
          if (!issued.current) await startSession()
          issued.current = true
          if (!closed) setView({ mode: 'standard' })
          return
        }
        isolated.current = true
        if (state.mode === 'legacy') {
          const url = new URL(state.legacyOrigin)
          if (url.protocol !== 'https:' || url.origin !== state.legacyOrigin || url.hostname === location.hostname) throw new Error()
          // Never forward a fragment, a draft, a credential or a request.
          location.replace(url.origin)
          return
        }
        if (state.mode === 'invite') issued.current = false
        else if (state.mode !== 'open' && state.mode !== 'readonly') throw new Error()
        else if (!issued.current) {
          await startSession()
          issued.current = true
        }
        if (!closed) setView(state)
      } catch {
        if (!closed) setView({ mode: 'unavailable' })
      } finally { running = false }
    }
    void check()
    function active() {
      if (!document.hidden && isolated.current) void check()
    }
    const timer = window.setInterval(active, 15_000)
    document.addEventListener('visibilitychange', active)
    return () => {
      closed = true
      changed.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', active)
    }
  }, [revision, refresh, startSession])

  async function submit() {
    if (busy || !field.current) return
    const value = field.current.value.trim()
    field.current.value = ''
    setBusy(true)
    setNote('')
    try {
      await startSession(value)
      issued.current = true
      setRefresh(n => n + 1)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'read_only') setRefresh(n => n + 1)
      setNote(error instanceof ApiError && error.status === 429 ? error.message :
        '暂时无法进入。请确认使用的是尚未领取的邀请凭证。')
      field.current?.focus()
    } finally { setBusy(false) }
  }

  if (view.mode === 'standard') return children('normal', false)
  if (view.mode === 'open' || view.mode === 'readonly') return children(view.mode === 'open' ? 'normal' : 'readonly', true, view.features)
  if (view.mode !== 'invite') return <main className="p1-access">
    <section>
      <p role="status">{view.mode === 'unavailable' ? '暂时无法确认访问权限。' : '正在确认访问权限…'}</p>
      {view.mode === 'unavailable' && <button onClick={() => setRefresh(n => n + 1)}>重试</button>}
    </section>
  </main>
  return <main className="p1-access">
    <section aria-labelledby="p1-access-title">
      <span>Prism</span>
      <h1 id="p1-access-title">进入内测</h1>
      <p>凭证只能领取一次。请在常用的浏览器中打开，清除本站 Cookie 后将无法找回访客记录。</p>
      <form autoComplete="off" onSubmit={event => { event.preventDefault(); void submit() }}>
        <label htmlFor="p1-invite">邀请凭证</label>
        <input type="password" autoComplete="off" autoCapitalize="off" spellCheck={false}
          id="p1-invite" ref={field} maxLength={43} required readOnly={busy} />
        {note && <div role="alert">{note}</div>}
        <button type="submit" className="p1-primary" disabled={busy}>{busy ? '正在验证…' : '进入内测'}</button>
      </form>
      <p className="p1-expiry">事项在最后一次修改后保留 30 天，可提前导出。临时材料与任务结果保留 7 天。</p>
    </section>
  </main>
}
