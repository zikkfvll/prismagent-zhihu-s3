// 引用点回原话、「我记住了什么」行内状态与更正。定稿页面（电脑版、手机版）经 competition 适配层接入，
// React 与 createElement 由定稿页面传入，和 ledger.ts 的写法一致。数据来自 api/recall.ts（模拟适配层）。
import type { createElement, MouseEvent, ReactNode } from 'react'
import {
  citeState, fold, kindLabels, memoryOf, recallFocus, recordConfirm, recordCorrection, slotLabels, slotOf, statusLabels,
  turnEvents, version, type Cite, type MemoryItem, type RecallMatter, type RecallMessage,
} from '../api/recall'

type Rt = { React: typeof import('react'); H: typeof createElement }
type Run = (command: { type: 'reviseAnswer'; target: string; text: string }) => Promise<unknown>
type Origin = HTMLElement | null

const useFocus = (React: Rt['React']) => React.useSyncExternalStore(recallFocus.subscribe, recallFocus.get, recallFocus.get)
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const jump = (cite: Cite, origin: Origin, stale = false) => recallFocus.set(cite, origin, stale)

function goBack(origin: HTMLElement) {
  recallFocus.set(null)
  origin.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' })
  origin.focus({ preventScroll: true })
}

/** AI 提问前的分段：复述与「已记下」回执，每个引用是一个可点的角标。 */
export function RecallAnswer({ H, matter, message }: Rt & { matter: RecallMatter; message: RecallMessage }) {
  const { segments, end } = fold(turnEvents(matter, message))
  if (end?.type === 'fallback') return H('p', { className: 'prism-recall-system' }, '系统提示 · 程序生成，不是 AI 的回答')
  if (!segments.length) return null
  let n = 0
  const parts = segments.map(segment => {
    const states = segment.cites.map(cite => citeState(matter, cite))
    const old = states.find(state => state.state === 'corrected')
    const reflection = segment.text === message.reflection
    const body = [segment.text,
      segment.cites.map((cite, i) => {
        const { state, quote } = states[i], k = ++n
        return H('button', { key: cite.ref, type: 'button', className: 'prism-cite', 'data-state': state,
          'data-quote': quote ?? '原话已不可用', disabled: state === 'missing',
          'aria-label': `引用 ${k}${state === 'corrected' ? '（已被更正）' : ''}：「${quote ?? '原话已不可用'}」，定位到原话`,
          onClick: (event: MouseEvent<HTMLElement>) => jump(cite, event.currentTarget, state === 'corrected') },
        k, state === 'corrected' && H('span', null, '已被更正'))
      }),
      old && H('span', { className: 'prism-recall-stale' }, '依据已被更正',
        old.now && H('button', { type: 'button', className: 'text-link',
          onClick: (event: MouseEvent<HTMLElement>) => jump(old.now!.source, event.currentTarget) }, '，现为「' + old.now.text + '」'))]
    return reflection
      ? H('p', { key: segment.idx, className: 'ai-text reflection prism-recall-seg', 'data-stale': old ? '' : undefined }, ...body)
      : H('span', { key: segment.idx, className: 'prism-recall-seg', 'data-stale': old ? '' : undefined }, ...body)
  })
  const items = parts.filter((_, i) => segments[i].text !== message.reflection)
  return H('div', { className: 'prism-recall-answer' }, parts.filter((_, i) => segments[i].text === message.reflection),
    items.length > 0 && H('p', { className: 'prism-recall-receipt' }, '已记下：',
      items.flatMap((part, i) => i ? ['、', part] : [part])))
}

/** 用户气泡里的原话：被引用时滚到视野中、精确标出引用的那一段，并能回到引用处。 */
export function RecallText({ React, H, message }: Rt & { message: RecallMessage }) {
  const focus = useFocus(React)
  const hit = focus?.cite.messageId === message.id ? focus : null
  const target = React.useRef<HTMLElement>(null)
  React.useLayoutEffect(() => {
    const element = target.current
    if (!hit || !element) return
    element.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' })
    element.focus({ preventScroll: true })
  }, [hit?.n])
  if (!hit) return H('span', null, message.text)
  const { start, end } = hit.cite
  const exact = version(message.text) === hit.cite.version
  const origin = hit.origin?.isConnected ? hit.origin : null
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && origin) { event.preventDefault(); goBack(origin) }
  }
  return H(React.Fragment, null,
    exact ? H('span', null, message.text.slice(0, start),
      H('mark', { key: hit.n, ref: target, tabIndex: -1, className: 'prism-recall-mark', 'data-stale': hit.stale ? '' : undefined,
        'aria-label': (hit.stale ? '已被更正的原话：' : '被引用的原话：') + message.text.slice(start, end), onKeyDown: keys },
      message.text.slice(start, end)), message.text.slice(end))
      : H('span', { key: hit.n, ref: target, tabIndex: -1, className: 'prism-recall-whole', onKeyDown: keys }, message.text),
    !exact && H('small', { className: 'prism-recall-note' }, '这条原话后来更正过，原来引用的位置已经失效。'),
    origin && H('button', { type: 'button', className: 'text-link prism-recall-back', onClick: () => goBack(origin) }, '回到引用处'))
}

function Badge({ H, item }: Pick<Rt, 'H'> & { item: MemoryItem }) {
  return H('span', { className: 'prism-recall-badge', 'data-status': item.status }, kindLabels[item.kind] + ' · ' + statusLabels[item.status])
}

function Source({ H, matter, cite, close }: Pick<Rt, 'H'> & { matter: RecallMatter; cite: Cite; close?: () => void }) {
  if (!cite.messageId) return H('small', { className: 'prism-recall-source' }, '来自个人资料')
  const { state, quote } = citeState(matter, cite)
  return H('button', { type: 'button', className: 'prism-recall-source', disabled: state === 'missing',
    'aria-label': '定位到原话「' + (quote ?? '') + '」',
    onClick: () => { close?.(); jump(cite, null, state === 'corrected') } }, '原话', H('q', null, quote ?? '已不可用'))
}

/** 「我记住了什么」里的一项：现值、种类与状态、原话出处、旧值和更正入口。 */
export function RecallValue({ React, H, matter, slot, text, run, close, update }: Rt & {
  matter: RecallMatter & { topicBasis?: { needsReframe?: boolean }; knownNotes?: Record<string, { carriedFromTopicRevision?: number } | undefined> }
  slot: string; text: string; run: Run; close: () => void; update: () => void
}) {
  const [draft, setDraft] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [, refresh] = React.useState(0)
  const lock = React.useRef(false)
  const memory = memoryOf(matter)
  const item = memory.find(i => i.id === 'slot:' + slot)
  if (!item) return H('p', null, text)
  const olds = memory.filter(i => i.status === 'corrected' && slotOf(i) === slot).reverse()
  const source = matter.messages.find(m => m.id === item.source.messageId)
  const first = matter.messages.find(m => m.role === 'user' && !m.via)
  const revisable = !!source && source !== first && source.role === 'user' && !source.via && (source.kind === 'answer' || source.kind === 'skip')
  const carried = (matter.knownNotes?.[slot] as { carriedFromTopicRevision?: number } | undefined)?.carriedFromTopicRevision
  const cancel = () => setDraft(null)
  async function submit(event: Event) {
    event.preventDefault()
    const value = draft?.trim()
    if (!value || !source || lock.current) return
    if (value === source.text) return cancel()
    lock.current = true
    setBusy(true)
    const before = source.text
    try {
      if (await run({ type: 'reviseAnswer', target: source.id, text: value })) {
        recordCorrection(matter.id, { slot, messageId: source.id, before, oldValue: item!.text })
        cancel()
      }
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const children: ReactNode[] = [
    H('p', { key: 'value', className: 'prism-recall-value', title: item.status === 'pending' ? 'AI 根据你的回答整理，还没经你确认' : undefined },
      H('span', null, item.text), H(Badge, { H, item })),
    carried && H('small', { key: 'carried' }, '含旧题内容'),
    carried && !matter.topicBasis?.needsReframe && H('button', { key: 'update', className: 'ghost', onClick: update }, '更新这项'),
    H('div', { key: 'meta', className: 'prism-recall-meta' },
      H(Source, { H, matter, cite: item.source, close }),
      item.status === 'pending' && H('button', { type: 'button', className: 'text-link',
        onClick: () => { recordConfirm(matter.id, slot); refresh(n => n + 1) } }, '确认'),
      revisable && draft === null && H('button', { type: 'button', className: 'text-link prism-recall-edit',
        'aria-label': '更正「' + item.text + '」', onClick: () => setDraft(source!.text) }, '更正')),
    ...olds.map(old => H('p', { key: old.id, className: 'prism-recall-old' },
      H('s', null, old.text), H(Badge, { H, item: old }), H(Source, { H, matter, cite: old.source, close }))),
    draft !== null && H('form', { key: 'form', className: 'prism-recall-form', onSubmit: submit },
      // 更正改写的是整条回答，所以预填这条回答的原话。
      H('input', { 'aria-label': '把回答「' + source!.text + '」更正为', value: draft, autoFocus: true, disabled: busy,
        onChange: (event: { target: HTMLInputElement }) => setDraft(event.target.value),
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          cancel()
        } }),
      H('button', { className: 'primary sm', disabled: busy || !draft.trim() }, busy ? '保存中' : '保存'),
      H('button', { type: 'button', className: 'ghost sm', onClick: cancel }, '取消')),
  ]
  return H(React.Fragment, null, ...children)
}

/** 还没记下的一项：跳过过的显示为「已拒谈」并能点回那次跳过，其余照旧显示「还没聊到」。 */
export function RecallMissing({ React, H, matter, slot, close }: Rt & { matter: RecallMatter; slot: string; close: () => void }) {
  const item = memoryOf(matter).find(i => i.id === 'skip:' + slot)
  if (!item) return H('p', { className: 'muted' }, '还没聊到')
  return H(React.Fragment, null,
    H('p', { className: 'prism-recall-value' }, H('span', null, '暂不回答' + (slotLabels[slot] ? '' : '：' + item.text)), H(Badge, { H, item })),
    H('div', { className: 'prism-recall-meta' }, H(Source, { H, matter, cite: item.source, close })))
}
