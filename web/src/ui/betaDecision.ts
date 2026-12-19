import type { createElement } from 'react'
import type { P1OnlineMatter, createP1AdapterClient } from '../api/p1Adapter.ts'
import { getBetaFlags } from '../api/p1Flags.ts'

type Props = { React: typeof import('react'); H: typeof createElement; matter: P1OnlineMatter;
  commit: ReturnType<typeof createP1AdapterClient>['decisionStep'] }

// 每个按钮对应一次本人确认。草稿、版本和路线仅展示服务器返回的值。
export function BetaDecision({ React, H, matter, commit }: Props) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const flags = getBetaFlags()
  const state = matter.p1Decision
  if (!flags.decisions || !state?.enabled) return null
  const latest = matter.p1Recall?.messages.at(-1)
  const disabled = busy || flags.readonly || !latest || !matter.messages.at(-1)?.done
  const send = async (payload: Record<string, unknown>) => {
    if (disabled) return
    setBusy(true)
    setError('')
    try { await commit(matter, payload) }
    catch (e) { setError(e instanceof Error ? e.message : '保存失败，请重新核对。') }
    finally { setBusy(false) }
  }
  const input = (name: string, label: string, value = '', maxLength = 100, required = true) =>
    H('label', null, label, H('input', { name, defaultValue: value, maxLength, required }))
  const button = (text: string, command?: Record<string, unknown>, secondary = false) => H('button', {
    type: command ? 'button' : 'submit',
    className: secondary ? 'beta-decision-secondary' : 'beta-decision-primary',
    disabled,
    onClick: command ? () => send(command) : undefined,
  }, text)
  const draft = state.draft
  const config = state.config
  const labels = config?.routes ?? matter.p1Recall?.ledger?.routes
  return H('details', { className: 'beta-decision' },
    H('summary', null, '确认路线与保存判断'),
    error && H('p', { role: 'alert' }, error),
    !config || state.gate?.stale ? H('form', { onSubmit: (e: Event) => {
      e.preventDefault()
      const form = new FormData(e.currentTarget as HTMLFormElement)
      const routes = ['a','b'].map(id => ({ id, label: String(form.get(id)).trim(), accepted: true }))
      if (routes.some(r => !r.label) || routes[0].label === routes[1].label) return setError('请填写两条不同的路线。')
      void send({ kind: 'decision_configure', config: config ? { ...config, basis: { messageId: latest!.id, version: latest!.version } } :
        { routes, reasons: [], lean: null, assumption: '', conditions: [], basis: { messageId: latest!.id, version: latest!.version } } })
    } }, config ? H('p', null, '原话有更新，请重新确认以下路线。', config.routes.map(r => r.label).join('、'),
      ...['a','b'].map((name, i) => H('input', { key: name, type: 'hidden', name, value: config.routes[i].label }))) :
      H(React.Fragment, null, input('a', '路线一', labels?.[0]?.label), input('b', '路线二', labels?.[1]?.label)), button('确认路线')) :
      H(React.Fragment, null,
        H('p', { className: 'beta-decision-meta' }, '已确认路线 · ', config.routes.map(r => r.label).join('、')),
        H('form', { onSubmit: (e: Event) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget as HTMLFormElement)
          void send({ kind: 'decision_draft', ...Object.fromEntries(form) })
        } }, input('stance', '我的判断', draft?.stance, 300), input('reason', '理由（选填）', draft?.reason, 1000, false),
          input('next', '下一步（选填）', draft?.next, 300, false), button('保存判断草稿', undefined, !!draft)),
        draft && H('div', { className: 'beta-decision-draft' },
          H('p', null, '服务器草稿 · ', draft.stance, ' ', draft.reason, ' ', draft.next),
          button('确认存版', { kind: 'decision_save' }))),
    ...state.versions.map(v => H('p', { key: v.id, className: 'beta-decision-version' }, `判断第 ${v.number} 版 · ${v.draft?.stance ?? ''} ${v.draft?.reason ?? ''} ${v.draft?.next ?? ''}`)))
}
