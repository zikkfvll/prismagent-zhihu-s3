/**
 * 【模拟】引用与记忆适配层。
 *
 * D 线的新后端会直接下发「分段 + 字符级引用」「记忆条目」「问句审核事件」（形状见下方类型，按 12/18 草案）。
 * 在它上线前，这里用现有事项数据推算同样形状的数据，页面只认这些类型：
 * - 记忆条目：由 known / knownNotes / 原话推算。AI 整理的条目算「待确认」，原话直接记下的算「已确认」，
 *   跳过的问题算「已拒谈」。引用范围是值在原话里的位置，找不到就引整条原话。
 * - 回答分段：AI 每次提问前先回执「已记下」哪几项（程序生成，不是模型输出），有复述时复述也作为一段。
 *   分段在提问完成时冻结进本机存储，之后原话被更正，旧回执会显示「已被更正」。
 * - 问句：消息 done 之前不发 question 事件（现有接口里 done 即服务端校验完成）。
 * - 更正：走现有的 reviseAnswer 命令；旧值、旧原话和本机确认只记在本机（localStorage），换设备会丢。
 * 新后端（/api/p1）的事项带 p1Recall，走 recallP1.ts 的真实数据，不读写本机存储；旧接口事项仍按上面推算。
 */
import { isP1Matter, p1CiteState, p1MemoryOf, p1TurnEvents } from './recallP1.ts'

export type Cite = { ref: string; messageId: string; version: number; start: number; end: number }
export type Segment = { idx: number; text: string; cites: Cite[] }
export type TurnEvent =
  | { type: 'segment'; segment: Segment }
  | { type: 'question'; text: string; target?: string }
  | { type: 'reply'; segments: Segment[]; question?: string }
  | { type: 'reset'; reason: 'security_abort' | 'cancelled' }
  | { type: 'fallback'; text: string }
export type MemoryItem = {
  id: string
  kind: 'fact' | 'condition' | 'lean' | 'refusal'
  text: string
  status: 'confirmed' | 'pending' | 'corrected' | 'refused'
  source: Cite
  latestPart?: string
  supersededBy?: string
}

export type RecallMessage = {
  id: string; role: string; kind: string; text: string; done?: boolean
  via?: string; slot?: string; reflection?: string; retry?: boolean; version?: number
}
export type RecallMatter = {
  id: string
  topicBasis?: { revision?: number; needsReframe?: boolean }
  known: Partial<Record<string, string>>
  knownNotes?: Partial<Record<string, { status: string; source?: string; turn?: number; carriedFromTopicRevision?: number }>>
  messages: RecallMessage[]
  profiles?: { id: string; text: string; slot?: string }[]
  routeLedger?: { id: string; label: string; status: string; lean: boolean; basedOnOldTopic?: boolean; quote?: string; sourceMessageId?: string }[]
}
type Correction = { revision?: number; slot: string; messageId: string; before: string; oldValue: string }
type Saved = { receipts: Record<string, Segment[]>; corrections: Correction[]; confirmed: string[] }

export const slotLabels: Record<string, string> = {
  topic: '主张', routes: '选项', lean: '倾向', reason: '理由', limit: '限制', deadline: '期限', experience: '经历',
}
export const kindLabels = { fact: '事实', condition: '条件', lean: '倾向', refusal: '拒谈' } as const
export const statusLabels = { confirmed: '已确认', pending: '待确认', corrected: '已更正', refused: '已拒谈' } as const
const kindOf = (slot: string): MemoryItem['kind'] =>
  slot === 'lean' ? 'lean' : slot === 'limit' || slot === 'deadline' ? 'condition' : 'fact'

/** 原话版本：现有接口没有消息版本号，用文字的 FNV-1a 摘要代替；原话被改写后摘要随之变化。 */
export function version(text: string) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}
const span = (message: RecallMessage, value: string, ref = ''): Cite => {
  const at = value ? message.text.indexOf(value) : -1
  return { ref, messageId: message.id, version: version(message.text),
    start: at < 0 ? 0 : at, end: at < 0 ? message.text.length : at + value.length }
}
/** 数组里最后一个满足条件的元素（lib 仍是 ES2022，没有 findLast）。 */
function last<T>(list: T[], test: (item: T) => boolean) {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return list[i]
}
const none: Cite = { ref: '', messageId: '', version: 0, start: 0, end: 0 }
const parts = (text: string) => text.split('；').map(part => part.trim()).filter(Boolean)

// ---------- 本机存储（模拟） ----------
const memo = new Map<string, Saved>()
const prefix = 'prism.recall.v1.'
const key = (matterId: string) => prefix + matterId
const retired = new Set<string>()
const persisted = new Set<string>()
export const deletedWorkspaceKey = 'prismagent.deleted-workspace'
const epoch = () => { try { return localStorage.getItem(deletedWorkspaceKey) } catch { return null } }
const opened = epoch()

export function localRecallIds() {
  const ids = new Set(memo.keys())
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i)
      if (name?.startsWith(prefix)) ids.add(name.slice(prefix.length))
    }
  } catch { /* 本机存储不可用时仍清除内存 */ }
  return ids
}

/** 收到删除回执或完整目录确认已不可见才清理，旧标签页不能把回执再写回。 */
export function forgetRecall(matterId?: string) {
  for (const id of matterId ? [matterId] : localRecallIds()) {
    retired.add(id)
    memo.delete(id)
    persisted.delete(id)
    try { localStorage.removeItem(key(id)) } catch { /* 本机存储不可用 */ }
  }
  derived = new WeakMap()
  if (focus) recallFocus.set(null)
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key?.startsWith(prefix) && event.newValue === null) forgetRecall(event.key.slice(prefix.length))
})

function saved(matterId: string): Saved {
  let value = memo.get(matterId)
  if (!value) {
    try {
      value = JSON.parse(localStorage.getItem(key(matterId)) ?? 'null') ?? undefined
      if (value) persisted.add(matterId)
    } catch { /* 读不到就从空开始 */ }
    value = { receipts: value?.receipts ?? {}, corrections: Array.isArray(value?.corrections) ? value.corrections : [],
      confirmed: Array.isArray(value?.confirmed) ? value.confirmed : [] }
    memo.set(matterId, value)
  }
  return value
}
function save(matterId: string, change: (value: Saved) => void) {
  if (retired.has(matterId) || epoch() !== opened) return
  const value = saved(matterId)
  try {
    if (persisted.has(matterId) && !localStorage.getItem(key(matterId))) return forgetRecall(matterId)
  } catch { /* 本机存储不可用 */ }
  change(value)
  derived = new WeakMap()
  try {
    localStorage.setItem(key(matterId), JSON.stringify(value))
    persisted.add(matterId)
  } catch { /* 存不下就只在本页有效 */ }
}
export function recordCorrection(matterId: string, correction: Correction) {
  save(matterId, value => { value.corrections.push(correction) })
}
/** 气泡「修改回答」和面板「更正」共用，按改前快照冻结原话及对应条目。 */
export function recordRevision(matter: RecallMatter, messageId: string) {
  if (isP1Matter(matter)) return // 服务端保留改前原文，本机不记。
  const before = matter.messages.find(m => m.id === messageId && m.role === 'user')?.text
  if (!before) return
  const revision = matter.topicBasis?.revision ?? 1
  const items = memoryOf(matter).filter(i => i.id.startsWith('slot:') && i.source.messageId === messageId)
  const changes = items.map(i => ({ slot: slotOf(i), oldValue: i.latestPart ?? i.text }))
  if (!changes.length) changes.push({ slot: '', oldValue: '' })
  save(matter.id, value => {
    for (const change of changes) value.corrections.push({ revision, messageId, before, ...change })
  })
}
const confirmation = (matter: RecallMatter, item: MemoryItem) =>
  [item.id, matter.topicBasis?.revision ?? 1, item.source.messageId, item.source.version, version(item.text)].join(':')
export function recordConfirm(matter: RecallMatter, item: MemoryItem) {
  if (isP1Matter(matter)) return // 新后端还没有本人确认命令，不在本机伪造确认。
  save(matter.id, value => {
    value.confirmed = value.confirmed.filter(stamp => !stamp.startsWith(item.id + ':'))
    value.confirmed.push(confirmation(matter, item))
  })
}

// ---------- 记忆条目 ----------
let derived = new WeakMap<object, MemoryItem[]>()
export function currentUsers(matter: RecallMatter) {
  if (matter.topicBasis?.needsReframe) return []
  const users = matter.messages.filter(m => m.role === 'user' && !m.via)
  if ((matter.topicBasis?.revision ?? 1) === 1) return users
  const opening = last(users, message => message.slot === 'topic')
  return opening ? users.slice(users.indexOf(opening)) : []
}

/** 只允许改当前题尚未变化的普通回答，开题、旧题和已被其他页改过的草稿都不提交。 */
export function canRevise(matter: RecallMatter, before: Pick<RecallMessage, 'id' | 'text'>) {
  return currentUsers(matter).some((m, index) => index > 0 && m.id === before.id && m.text === before.text &&
    (m.kind === 'answer' || m.kind === 'skip'))
}

/** 现行条目的原话：AI 整理的看 knownNotes.source，主张看开场原话，其余找最后一条同槽位或含此值的回答。 */
export function sourceOf(matter: RecallMatter, slot: string, value: string) {
  const answers = currentUsers(matter)
  const note = matter.knownNotes?.[slot]
  if (note) {
    if (!note.source) return undefined
    const source = note.carriedFromTopicRevision ? matter.messages : answers
    return source.find(m => m.id === note.source && m.role === 'user')
  }
  return (slot === 'topic' ? answers[0] : undefined)
    ?? last(answers, m => m.kind === 'answer' && m.slot === slot)
    ?? last(answers, m => m.kind === 'answer' && !!value && m.text.includes(value))
}

export function memoryOf(matter: RecallMatter): MemoryItem[] {
  const hit = derived.get(matter)
  if (hit) return hit
  if (isP1Matter(matter)) {
    const items = p1MemoryOf(matter)
    derived.set(matter, items)
    return items
  }
  const { corrections, confirmed } = saved(matter.id)
  const items: MemoryItem[] = []
  for (const [slot, value] of Object.entries(matter.known)) {
    if (!value) continue
    const note = matter.knownNotes?.[slot]
    const source = sourceOf(matter, slot, value)
    const text = note?.status === 'none' ? '没有' : note?.status === 'unsure' ? '还不确定' : value
    // 后端给多段背景的来源只覆盖末段，整项可以展示，引用和改答只针对最近的原话。
    const entries = note && ['limit', 'deadline', 'experience'].includes(slot) ? parts(value) : []
    const latestPart = entries.length > 1 ? entries.at(-1) : undefined
    const item: MemoryItem = { id: 'slot:' + slot, kind: kindOf(slot), text, status: 'confirmed',
      source: source ? span(source, latestPart ?? value) : none, ...(latestPart && { latestPart }) }
    if (note && slot !== 'topic' && !confirmed.includes(confirmation(matter, item))) item.status = 'pending'
    items.push(item)
    // 同一槽位的更正链：只列出已从现值里消失的那几段（后端合并的三项背景按「；」分段，别的回答的内容仍在现值里），
    // 旧值依次指向更新的值，最后指向现行条目。
    const kept = new Set(parts(value))
    const chain = corrections.filter(c => c.slot === slot && (c.revision ?? 1) === (matter.topicBasis?.revision ?? 1))
      .map(c => ({ ...c, oldValue: parts(c.oldValue).filter(part => !kept.has(part)).join('；') })).filter(c => c.oldValue)
    chain.forEach((c, i) => {
      const at = c.before.indexOf(c.oldValue)
      items.push({ id: `old:${slot}:${i}`, kind: kindOf(slot), text: c.oldValue, status: 'corrected',
        supersededBy: i + 1 < chain.length ? `old:${slot}:${i + 1}` : 'slot:' + slot,
        source: { ref: '', messageId: c.messageId, version: version(c.before),
          start: at < 0 ? 0 : at, end: at < 0 ? c.before.length : at + c.oldValue.length } })
    })
  }
  // 路线台账自带原话摘录：候选算待确认，认可的算已确认；标了倾向的再记一条倾向。
  for (const route of matter.routeLedger ?? []) {
    if (route.basedOnOldTopic || route.status !== 'accepted' && route.status !== 'candidate') continue
    const message = matter.messages.find(m => m.id === route.sourceMessageId)
    const source = message ? span(message, route.quote || route.label) : none
    const status = route.status === 'accepted' ? 'confirmed' : 'pending'
    items.push({ id: 'route:' + route.id, kind: 'fact', text: route.label, status, source })
    if (route.lean) items.push({ id: 'lean:' + route.id, kind: 'lean', text: route.label, status, source })
  }
  for (const m of currentUsers(matter)) {
    if (m.kind === 'skip' && m.slot && !matter.known[m.slot] && !items.some(i => i.id === 'skip:' + m.slot)) {
      items.push({ id: 'skip:' + m.slot, kind: 'refusal', text: slotLabels[m.slot] ?? m.slot, status: 'refused', source: span(m, '') })
    }
  }
  derived.set(matter, items)
  return items
}
export const slotOf = (item: MemoryItem) => item.id.split(':')[1]
/** 回执和面板里的条目名称。 */
export function labelOf(item: MemoryItem) {
  const [prefix, slot] = item.id.split(':')
  return prefix === 'route' ? '选项' : prefix === 'lean' ? '倾向' : prefix === 'skip' ? '暂不回答' : slotLabels[slot] ?? kindLabels[item.kind]
}
const short = (text: string) => (text.length > 24 ? text.slice(0, 22) + '…' : text)

// ---------- 引用状态 ----------
export type CiteState = { state: 'current' | 'corrected' | 'missing'; now?: MemoryItem; quote?: string }

/** 引用当前是否仍是现行依据。原话被更正（摘要对不上且本机有更正记录）或落在已更正条目上，都算「已被更正」。 */
export function citeState(matter: RecallMatter, cite: Cite): CiteState {
  if (isP1Matter(matter)) return p1CiteState(matter, cite, memoryOf(matter))
  const message = matter.messages.find(m => m.id === cite.messageId)
  if (!message || !Number.isInteger(cite.start) || !Number.isInteger(cite.end) || cite.start < 0 || cite.start >= cite.end) return { state: 'missing' }
  const memory = memoryOf(matter)
  const current = (slot: string) => memory.find(i => i.id === 'slot:' + slot)
  if (version(message.text) !== cite.version) {
    const fixes = saved(matter.id).corrections.filter(c => c.messageId === cite.messageId && version(c.before) === cite.version)
    const before = fixes.at(-1)?.before
    if (!before || cite.end > before.length) return { state: 'missing' }
    const quote = before.slice(cite.start, cite.end)
    const fix = fixes.length === 1 ? fixes[0] : last(fixes, c => c.oldValue === quote)
    const now = fix && (fix.revision ?? 1) === (matter.topicBasis?.revision ?? 1) ? current(fix.slot) : undefined
    return { state: 'corrected', now, quote }
  }
  if (cite.end > message.text.length) return { state: 'missing' }
  const quote = message.text.slice(cite.start, cite.end)
  const hits = memory.filter(i => i.source.messageId === cite.messageId && i.source.start < cite.end && cite.start < i.source.end)
  if (hits.length && hits.every(i => i.status === 'corrected')) return { state: 'corrected', now: current(slotOf(hits[0])), quote }
  return { state: 'current', quote }
}

// ---------- 回答分段与事件 ----------
function receipts(matter: RecallMatter, message: RecallMessage): Segment[] {
  const index = matter.messages.indexOf(message)
  const answer = last(matter.messages.slice(0, index), m => m.role === 'user' && !m.via)
  if (!answer) return []
  const segments: Segment[] = []
  let n = 0
  if (message.reflection) segments.push({ idx: 0, text: message.reflection, cites: [{ ...span(answer, ''), ref: 'c' + ++n }] })
  const items = memoryOf(matter).filter(i => i.source.messageId === answer.id && i.status !== 'corrected')
  // 每记下一项是一段，角标紧跟在这一项后面。
  for (const i of items) segments.push({ idx: segments.length, text: `${labelOf(i)}${i.latestPart ? '（最近一项）' : ''}「${short(i.latestPart ?? i.text)}」`, cites: [{ ...i.source, ref: 'c' + ++n }] })
  return segments
}

/** 把一条 AI 消息翻译成新协议的事件序列。分段在提问完成时冻结。 */
export function turnEvents(matter: RecallMatter, message: RecallMessage): TurnEvent[] {
  if (isP1Matter(matter)) return p1TurnEvents(matter, message, memoryOf(matter), labelOf)
  if (message.role !== 'ai' || message.via) return []
  if (message.retry) return [{ type: 'fallback', text: message.text }]
  const asks = ['question', 'limit', 'complete'].includes(message.kind)
  const store = saved(matter.id)
  // 回执只跟在提问前面；系统说明（note）不带回执。
  let segments = asks ? store.receipts[message.id] : []
  if (!segments) {
    segments = receipts(matter, message)
    if (message.done && segments.length) save(matter.id, value => { value.receipts[message.id] = segments! })
  }
  const events: TurnEvent[] = segments.map(segment => ({ type: 'segment', segment }))
  if (!message.done) return events
  if (message.kind === 'note' && !message.text) return [...events, { type: 'reset', reason: 'cancelled' }]
  const question = asks ? message.text : undefined
  return [...events, ...(question ? [{ type: 'question' as const, text: question }] : []), { type: 'reply', segments, question }]
}

/** 折叠事件：问句只来自 question / reply；reset 清掉已显示的分段；fallback 是程序提示。 */
export function fold(events: TurnEvent[]) {
  let segments: Segment[] = [], question: string | undefined, end: TurnEvent | undefined
  for (const e of events) {
    if (end?.type === 'reset' || end?.type === 'fallback') break
    if (e.type === 'segment') segments = [...segments.filter(s => s.idx !== e.segment.idx), e.segment].sort((a, b) => a.idx - b.idx)
    else if (e.type === 'question') question = e.text
    else if (e.type === 'reply') { segments = e.segments; question = e.question ?? question; end = e }
    else { segments = []; question = undefined; end = e }
  }
  return { segments, question, end }
}

// ---------- 定位原话（页面内共享的一个焦点） ----------
export type Focus = { cite: Cite; origin: HTMLElement | null; stale: boolean; n: number }
let focus: Focus | null = null
const listeners = new Set<() => void>()
function notify() { for (const l of listeners) l() }
export const recallFocus = {
  get: () => focus,
  subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l) } },
  set(cite: Cite | null, origin: HTMLElement | null = null, stale = false) {
    focus = cite && { cite, origin, stale, n: (focus?.n ?? 0) + 1 }
    notify()
  },
}
