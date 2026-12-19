// 引用点回原话、「我记住了什么」行内状态与更正。定稿页面（电脑版、手机版）经 competition 适配层接入，
// React 与 createElement 由定稿页面传入，和 ledger.ts 的写法一致。数据来自 api/recall.ts（模拟适配层）。
import type { createElement, MouseEvent, ReactNode } from 'react'
import {
  canRevise, citeState, fold, kindLabels, memoryOf, recallFocus, recordConfirm, recordRevision, slotLabels, slotOf, statusLabels,
  turnEvents, version, type Cite, type MemoryItem, type RecallMatter, type RecallMessage,
} from '../api/recall'
import type { P1BetaClient, P1OnlineMatter } from '../api/p1Adapter.ts'
import { BetaAnswerExtras, BetaTurnStatus } from './betaFeatures.ts'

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

/** 两端共用同一顺序：复述和回执、原站正文、核查与出处。 */
export function RecallAnswer(props: Rt & { matter: RecallMatter; message: RecallMessage; beta?: P1BetaClient; children?: ReactNode }) {
  const { React, H, matter, message, beta, children } = props
  const p1 = (matter as P1OnlineMatter).p1Beta ? matter as P1OnlineMatter : undefined
  const { segments, end } = fold(turnEvents(matter, message))
  if (end?.type === 'fallback') return H(React.Fragment, null,
    H('p', { className: 'prism-recall-system' }, p1 ? '系统提示 · 不是 AI 的回答' : '系统提示 · 程序生成，不是 AI 的回答'),
    p1 && H(BetaTurnStatus, { React, H, matter: p1, message, beta }), children)
  const extras = p1 && H(BetaAnswerExtras, { key: 'extras', React, H, matter: p1, message, beta })
  if (!segments.length) return H(React.Fragment, null, children, extras)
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
          onClick: (event: MouseEvent<HTMLElement>) => jump(old.now!.source, event.currentTarget) }, (old.now.latestPart ? '，最近一项为「' : '，现为「') + (old.now.latestPart ?? old.now.text) + '」'))]
    return reflection
      ? H('p', { key: segment.idx, className: 'ai-text reflection prism-recall-seg', 'data-stale': old ? '' : undefined }, ...body)
      : H('span', { key: segment.idx, className: 'prism-recall-seg', 'data-stale': old ? '' : undefined }, ...body)
  })
  const items = parts.filter((_, i) => segments[i].text !== message.reflection)
  const lead = H('div', { className: 'prism-recall-answer' }, parts.filter((_, i) => segments[i].text === message.reflection),
    items.length > 0 && H('p', { className: 'prism-recall-receipt' }, '已记下：',
      items.flatMap((part, i) => i ? ['、', part] : [part])))
  return H(React.Fragment, null, lead, children, extras)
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
  const exact = (message.version ?? version(message.text)) === hit.cite.version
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

function Source({ H, matter, cite, close, latest, profile }: Pick<Rt, 'H'> & {
  matter: RecallMatter; cite: Cite; close?: () => void; latest?: boolean; profile?: boolean
}) {
  if (!cite.messageId) return H('small', { className: 'prism-recall-source' }, profile ? '来自个人资料' : '暂无可定位的原话')
  const { state, quote } = citeState(matter, cite)
  return H('button', { type: 'button', className: 'prism-recall-source', disabled: state === 'missing',
    'aria-label': (latest ? '定位到最近原话「' : '定位到原话「') + (quote ?? '') + '」',
    onClick: () => { close?.(); jump(cite, null, state === 'corrected') } }, latest ? '最近原话' : '原话', H('q', null, quote ?? '已不可用'))
}

/** 「我记住了什么」里的一项：现值、种类与状态、原话出处、旧值和更正入口。 */
export function RecallValue({ React, H, matter, slot, text, run, close, update }: Rt & {
  matter: RecallMatter
  slot: string; text: string; run: Run; close: () => void; update: () => void
}) {
  const [edit, setEdit] = React.useState<{ id: string; version: number; text: string } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [, refresh] = React.useState(0)
  const lock = React.useRef(false)
  const memory = memoryOf(matter)
  const item = memory.find(i => i.id === 'slot:' + slot)
  if (!item) return H('p', null, text)
  const olds = memory.filter(i => i.status === 'corrected' && slotOf(i) === slot).reverse()
  const source = matter.messages.find(m => m.id === item.source.messageId)
  const revisable = !!source && canRevise(matter, source)
  const carried = matter.knownNotes?.[slot]?.carriedFromTopicRevision
  // 改答期间如果另一页换了来源或更新了原话，不能把旧草稿写进新回答。
  const draft = edit && edit.id === source?.id && edit.version === item.source.version ? edit.text : null
  const setDraft = (text: string) => setEdit({ id: item.source.messageId, version: item.source.version, text })
  const cancel = () => setEdit(null)
  async function submit(event: Event) {
    event.preventDefault()
    const value = draft?.trim()
    if (!value || !source || lock.current) return
    if (value === source.text) return cancel()
    lock.current = true
    setBusy(true)
    try {
      if (await run({ type: 'reviseAnswer', target: source.id, text: value })) {
        recordRevision(matter, source.id)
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
    item.latestPart && H('small', { key: 'summary' }, '综合整理，仅标出最近一条回答的出处。'),
    carried && H('small', { key: 'carried' }, '含旧题内容'),
    carried && !matter.topicBasis?.needsReframe && H('button', { key: 'update', className: 'ghost', onClick: update }, '更新这项'),
    H('div', { key: 'meta', className: 'prism-recall-meta' },
      H(Source, { H, matter, cite: item.source, close, latest: !!item.latestPart,
        profile: matter.profiles?.some(p => p.slot === slot && p.text === item.text) }),
      item.status === 'pending' && !(matter as { p1Recall?: unknown }).p1Recall && H('button', { type: 'button', className: 'text-link',
        onClick: () => { recordConfirm(matter, item); refresh(n => n + 1) } }, '确认'),
      revisable && draft === null && H('button', { type: 'button', className: 'text-link prism-recall-edit',
        'aria-label': item.latestPart ? '更正最近一条回答「' + source!.text + '」' : '更正「' + item.text + '」',
        onClick: () => setDraft(source!.text) }, item.latestPart ? '更正最近一条' : '更正')),
    ...olds.map(old => H('p', { key: old.id, className: 'prism-recall-old' },
      H('s', null, old.text), H(Badge, { H, item: old }), H(Source, { H, matter, cite: old.source, close }))),
    draft !== null && revisable && H('form', { key: 'form', className: 'prism-recall-form', onSubmit: submit },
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
