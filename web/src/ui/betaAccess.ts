// Beta 子域访问门禁：检查 /api/p1/access，未领凭证时展示邀请码表单，只读时提示但不阻断浏览与导出。
import type { createElement, ReactNode } from 'react'
import { confirmBetaSession, featureFlags, isP1Backend, updateBetaFlags } from '../api/p1Flags.ts'
import { installBetaHiding } from './betaHide.ts'

type Rt = { React: typeof import('react'); H: typeof createElement }

type AccessPayload = {
  mode: 'invite' | 'open' | 'legacy' | 'readonly' | 'paused'
  legacyOrigin?: string
  version?: string
  features?: { memory?: boolean; retrieval?: boolean; taskMode?: boolean; decisions?: boolean; webSearch?: boolean }
}

type ViewState =
  | { kind: 'checking' }
  | { kind: 'ready'; readonly: boolean; isolated: boolean }
  | { kind: 'invite' }
  | { kind: 'unavailable'; reason?: string }

async function fetchJson<T>(url: string, signal: AbortSignal, init?: RequestInit): Promise<{ status: number; data?: T; retryAfter?: number }> {
  const res = await fetch(url, { ...init, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  if (res.status === 204) return { status: 204 }
  const data = await res.json().catch(() => undefined) as T | undefined
  return { status: res.status, data, retryAfter: Number(res.headers.get('Retry-After')) || undefined }
}

const accessRevokedListeners = new Set<() => void>()
export function notifyBetaAccessCheck() {
  for (const fn of accessRevokedListeners) fn()
}

export function BetaAccessGate({ React, H, children }: Rt & { children: ReactNode }) {
  if (!isP1Backend()) return children
  const [view, setView] = React.useState<ViewState>({ kind: 'checking' })
  const [note, setNote] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [tick, setTick] = React.useState(0)
  const isolatedRef = React.useRef(false)
  const issuedRef = React.useRef(false)
  const inputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => installBetaHiding(), [])

  React.useEffect(() => {
    const bump = () => setTick(n => n + 1)
    accessRevokedListeners.add(bump)
    return () => { accessRevokedListeners.delete(bump) }
  }, [])

  React.useEffect(() => {
    let closed = false
    const ctl = new AbortController()
    async function check() {
      try {
        const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(15_000)])
        const res = await fetchJson<AccessPayload & { error?: string }>('/api/p1/access', signal)
        if (closed) return
        if (!isolatedRef.current && res.status === 404) {
          if (!issuedRef.current) {
            const s = await fetchJson<void>('/api/p1/session', signal, { method: 'POST' })
            if (s.status !== 204) throw new Error('session')
            issuedRef.current = true
          }
          const f = await fetchJson<{ memory?: boolean; retrieval?: boolean; taskMode?: boolean; webSearch?: boolean }>('/api/p1/features', signal)
          updateBetaFlags({
            isolated: false,
            readonly: false,
            profile: false,
            ...featureFlags({ ...f.data, decisions: false }),
          })
          confirmBetaSession()
          if (!closed) setView({ kind: 'ready', readonly: false, isolated: false })
          return
        }
        if (res.status === 403 && res.data?.error === 'access_revoked') {
          confirmBetaSession(false)
          isolatedRef.current = true
          issuedRef.current = false
          if (!closed) setView({ kind: 'unavailable', reason: '当前访客的访问权限已收回。' })
          return
        }
        if (res.status !== 200 || !res.data) throw new Error('access')
        isolatedRef.current = true
        const state = res.data
        if (state.mode === 'paused') {
          setView({ kind: 'unavailable', reason: '服务暂时暂停，请稍后再试。' })
          return
        }
        if (state.mode === 'legacy') {
          if (state.legacyOrigin) {
            const url = new URL(state.legacyOrigin)
            if (url.protocol === 'https:' && url.origin === state.legacyOrigin && url.hostname !== location.hostname) {
              location.replace(url.origin)
              return
            }
          }
          if (!closed) setView({ kind: 'unavailable' })
          return
        }
        if (state.mode === 'invite') {
          issuedRef.current = false
          if (!closed) setView({ kind: 'invite' })
          return
        }
        if (state.mode === 'open' || state.mode === 'readonly') {
          if (!issuedRef.current) {
            const s = await fetchJson<void>('/api/p1/session', signal, { method: 'POST' })
            if (s.status === 429) {
              if (!closed) setView({ kind: 'unavailable', reason: '当前网络新访客较多，请稍等一分钟后重试。' })
              return
            }
            if (s.status !== 204) throw new Error('session')
            issuedRef.current = true
          }
          updateBetaFlags({
            isolated: true,
            readonly: state.mode === 'readonly',
            profile: false,
            ...featureFlags(state.features),
          })
          confirmBetaSession()
          if (!closed) setView({ kind: 'ready', readonly: state.mode === 'readonly', isolated: true })
          return
        }
        throw new Error('access')
      } catch {
        if (!closed) setView({ kind: 'unavailable' })
      }
    }
    void check()
    return () => { closed = true; ctl.abort() }
  }, [tick])

  async function submit(event: Event) {
    event.preventDefault()
    if (busy || !inputRef.current) return
    const invite = inputRef.current.value.trim()
    inputRef.current.value = ''
    if (!invite) return
    setBusy(true)
    setNote('')
    try {
      const res = await fetchJson<{ error?: string }>('/api/p1/session', AbortSignal.timeout(15_000), {
        method: 'POST',
        headers: { 'X-Prism-Invite': invite },
      })
      if (res.status === 204) {
        issuedRef.current = true
        setTick(n => n + 1)
        return
      }
      if (res.status === 429) {
        setNote(res.retryAfter ? `尝试过于频繁，请在 ${res.retryAfter} 秒后再试。` : '尝试过于频繁，请稍后再试。')
      } else if (res.data?.error === 'read_only') {
        setNote('当前内测入口已关闭，暂不支持新领凭证。')
        setTick(n => n + 1)
      } else {
        setNote('暂时无法进入，请确认使用的是尚未领取的有效邀请凭证。')
      }
      inputRef.current?.focus()
    } catch {
      setNote('网络连接失败，请稍后重试。')
      inputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  if (view.kind === 'ready') {
    return H(React.Fragment, null,
      view.readonly && H('div', {
        className: 'prism-beta-banner',
        role: 'status',
      }, '当前为只读模式，你可以继续浏览和导出已有记录。'),
      children)
  }

  if (view.kind !== 'invite') {
    return H('main', { className: 'prism-beta-gate', 'aria-live': 'polite' },
      H('section', { className: 'prism-beta-card' },
        H('p', { role: 'status' }, view.kind === 'unavailable' ? view.reason ?? '连接失败，请稍后重试。' : '正在打开 PrismAgent…'),
        view.kind === 'unavailable' && H('button', {
          type: 'button', className: 'prism-beta-btn', onClick: () => setTick(n => n + 1),
        }, '重试')))
  }

  return H('main', { className: 'prism-beta-gate' },
    H('section', { className: 'prism-beta-card', 'aria-labelledby': 'prism-beta-title' },
      H('span', { className: 'prism-beta-brand' }, 'PrismAgent · 内测版'),
      H('h1', { id: 'prism-beta-title' }, '进入内测'),
      H('p', { className: 'prism-beta-desc' }, '邀请凭证仅可领取一次。请在常用浏览器中打开，清除本站 Cookie 后将无法找回访客记录。'),
      H('form', { autoComplete: 'off', onSubmit: submit },
        H('label', { htmlFor: 'prism-beta-invite' }, '邀请凭证'),
        H('input', {
          id: 'prism-beta-invite',
          ref: inputRef,
          type: 'password',
          autoComplete: 'off',
          autoCapitalize: 'off',
          spellCheck: false,
          maxLength: 43,
          required: true,
          readOnly: busy,
        }),
        note && H('p', { className: 'prism-beta-error', role: 'alert' }, note),
        H('button', { type: 'submit', className: 'prism-beta-btn', disabled: busy }, busy ? '正在验证…' : '进入内测')),
      H('p', { className: 'prism-beta-foot' }, '对话记录在末次修改后保留 30 天，可随时导出或删除。')))
}
