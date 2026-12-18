/**
 * 新后端（/api/p1）的引用与「我记住了什么」：全部取自快照里的真实数据，不写本机存储。
 * - 记忆条目：快照 ledger（事实、路线、理由、更正、拒谈），引用是服务端核过的字符区间。
 * - 回答分段：answers[].citations 与 reply.args.cites，外加本轮原话对应的账本条目作「已记下」回执。
 * - 已被更正：引用的原话版本低于现行版本时，用 ledger.messageHistory 取当时的原文。
 * 形状和 recall.ts 的模拟层一致，界面组件不用区分两套来源。
 */
import type { Cite, CiteState, MemoryItem, RecallMatter, RecallMessage, Segment, TurnEvent } from './recall.ts'

type P1Cite = { ref: string; messageId: string; version: number; start: number; end: number; quote?: string }
type P1Answer = {
  requestId: string
  runId: string
  source: 'model' | 'program'
  question?: string
  citations: (P1Cite & { kind?: string })[]
  reply: { name: string; args: { text?: string; reason?: string; cites?: string[] } }
}
type Status = 'confirmed' | 'pending' | 'none' | 'unsure'
export type P1Recall = {
  messages: { id: string; version: number; text: string }[]
  answers: P1Answer[]
  ledger?: {
    routes: { id: string; label: string; status: 'confirmed' | 'pending'; lean: boolean; source?: P1Cite }[]
    facts: { id: string; slot: string; text: string; status: Status; source?: P1Cite }[]
    reasons: { id: string; text: string; status: 'confirmed' | 'pending'; source?: P1Cite }[]
    corrections: { id: string; slot?: string; subject: string; oldValues: string[]; newValue: string; source: P1Cite }[]
    refusals: { id: string; topic: string; quote: string; source?: P1Cite }[]
    messageHistory: Record<string, { version: number; text: string }[]>
  }
}
export type P1RecallMatter = RecallMatter & { p1Recall?: P1Recall }

const none: Cite = { ref: '', messageId: '', version: 0, start: 0, end: 0 }
const slotNames: Record<string, string> = {
  topic: '主张', routes: '选项', lean: '倾向', reason: '理由', limit: '限制', deadline: '期限', experience: '经历',
}
const kindOf = (slot: string): MemoryItem['kind'] =>
  slot === 'lean' ? 'lean' : slot === 'limit' || slot === 'deadline' ? 'condition' : 'fact'
const cite = (c: P1Cite | undefined, ref = ''): Cite =>
  c ? { ref: ref || c.ref, messageId: c.messageId, version: c.version, start: c.start, end: c.end } : none
const whole = (m: { id: string; version: number; text: string }): Cite =>
  ({ ref: '', messageId: m.id, version: m.version, start: 0, end: m.text.length })

export const isP1Matter = (matter: RecallMatter): matter is P1RecallMatter & { p1Recall: P1Recall } =>
  !!(matter as P1RecallMatter).p1Recall

/** 页面上原话的版本：新后端给整数版本号；旧接口没有，由调用方回退到文字摘要。 */
export function messageVersion(message: RecallMessage & { version?: unknown }): number | undefined {
  return typeof message.version === 'number' ? message.version : undefined
}

function aggregate(id: string, slot: string, rows: { text: string; status: MemoryItem['status']; source: Cite }[]): MemoryItem | undefined {
  if (!rows.length) return undefined
  const lastRow = rows[rows.length - 1]
  return {
    id, kind: kindOf(slot), text: rows.map(r => r.text).join('；'),
    status: rows.some(r => r.status === 'pending') ? 'pending' : 'confirmed',
    source: lastRow.source,
    ...(rows.length > 1 && { latestPart: lastRow.text }),
  }
}

/** 只接受更正所指原话中唯一的历史片段；同值不能证明是同一件事。 */
function oldSource(recall: P1Recall, value: string, source?: P1Cite): Cite {
  if (!source || !value.trim()) return none
  const { messageId, version, start, end, quote } = source
  const current = recall.messages.find(m => m.id === messageId && m.version === version)
  if (!current || !quote || start < 0 || end > current.text.length || current.text.slice(start, end) !== quote) return none
  const history = recall.ledger?.messageHistory[messageId]
  if (!Array.isArray(history)) return none
  let match: Cite | undefined
  for (const row of history) {
    if (row.version >= version) continue
    const at = row.text.indexOf(value)
    if (at < 0) continue
    if (match || row.text.lastIndexOf(value) !== at) return none
    match = { ref: '', messageId, version: row.version, start: at, end: at + value.length }
  }
  return match ?? none
}

export function p1MemoryOf(matter: RecallMatter & { p1Recall: P1Recall }): MemoryItem[] {
  const recall = matter.p1Recall
  const ledger = recall.ledger
  const items: MemoryItem[] = []
  const first = recall.messages[0]
  if (first) items.push({ id: 'slot:topic', kind: 'fact', text: first.text, status: 'confirmed', source: whole(first) })
  if (!ledger) return items

  const routes = ledger.routes.map(r => ({ text: r.label, status: r.status, source: cite(r.source) } as const))
  const routeItem = aggregate('slot:routes', 'routes', routes)
  if (routeItem) items.push(routeItem)
  const reasons = ledger.reasons.map(r => ({ text: r.text, status: r.status, source: cite(r.source) } as const))
  const reasonItem = aggregate('slot:reason', 'reason', reasons)
  if (reasonItem) items.push(reasonItem)
  for (const f of ledger.facts) {
    const text = f.status === 'none' ? '没有' : f.status === 'unsure' ? '还不确定' : f.text
    items.push({ id: 'slot:' + f.slot, kind: kindOf(f.slot), text, status: f.status === 'pending' ? 'pending' : 'confirmed', source: cite(f.source) })
  }
  for (const r of ledger.routes) {
    items.push({ id: 'route:' + r.id, kind: 'fact', text: r.label, status: r.status === 'pending' ? 'pending' : 'confirmed', source: cite(r.source) })
    if (r.lean) items.push({ id: 'lean:' + r.id, kind: 'lean', text: r.label, status: 'confirmed', source: cite(r.source) })
  }
  // 更正链：旧值按记录顺序依次指向更新的值，最后指向现行条目。
  const chains = new Map<string, MemoryItem[]>()
  for (const c of ledger.corrections) {
    const slot = c.slot ?? ''
    if (!slot) continue
    const list = chains.get(slot) ?? []
    for (const value of c.oldValues) {
      if (!value || value === c.newValue) continue
      list.push({ id: `old:${slot}:${list.length}`, kind: kindOf(slot), text: value, status: 'corrected',
        source: oldSource(recall, value, c.source) })
    }
    chains.set(slot, list)
  }
  for (const [slot, list] of chains) {
    list.forEach((item, i) => { item.supersededBy = i + 1 < list.length ? list[i + 1].id : 'slot:' + slot })
    items.push(...list)
  }
  for (const r of ledger.refusals) {
    const slot = Object.keys(slotNames).find(key => key !== 'topic' && r.topic.includes(slotNames[key]))
    items.push({ id: slot ? 'skip:' + slot : 'refusal:' + r.id, kind: 'refusal', text: r.topic, status: 'refused', source: cite(r.source) })
  }
  return items
}

export function p1CiteState(matter: RecallMatter & { p1Recall: P1Recall }, c: Cite, memory: MemoryItem[]): CiteState {
  const recall = matter.p1Recall
  const message = recall.messages.find(m => m.id === c.messageId)
  if (!message || !Number.isInteger(c.start) || !Number.isInteger(c.end) || c.start < 0 || c.start >= c.end) return { state: 'missing' }
  const current = (messageId: string) => memory.find(i => i.status !== 'corrected' && i.id.startsWith('slot:') && i.source.messageId === messageId)
  if (c.version !== message.version) {
    const before = recall.ledger?.messageHistory[c.messageId]?.find(row => row.version === c.version)?.text
    if (!before || c.end > before.length) return { state: 'missing' }
    return { state: 'corrected', now: current(c.messageId), quote: before.slice(c.start, c.end) }
  }
  if (c.end > message.text.length) return { state: 'missing' }
  const quote = message.text.slice(c.start, c.end)
  const hits = memory.filter(i => i.source.messageId === c.messageId && i.source.version === c.version && i.source.start < c.end && c.start < i.source.end)
  if (hits.length && hits.every(i => i.status === 'corrected')) return { state: 'corrected', now: current(c.messageId), quote }
  return { state: 'current', quote }
}

const short = (text: string) => (text.length > 24 ? text.slice(0, 22) + '…' : text)

/** AI 消息 id 形如 ai:<requestId>:<runId>；requestId 即本轮用户原话的 id。 */
export function p1TurnEvents(
  matter: RecallMatter & { p1Recall: P1Recall }, message: RecallMessage, memory: MemoryItem[], label: (item: MemoryItem) => string,
): TurnEvent[] {
  if (message.role !== 'ai' || message.via) return []
  if (message.retry) return [{ type: 'fallback', text: message.text }]
  const [, requestId, runId] = message.id.split(':')
  const answer = message.id.startsWith('ai:') ? matter.p1Recall.answers.find(a => a.requestId === requestId && a.runId === runId) : undefined
  if (!message.done || !answer) return []
  const segments: Segment[] = []
  let n = 0
  if (message.reflection) {
    const wanted = new Set(answer.reply.args.cites ?? [])
    const cites = answer.citations.filter(c => (c.kind ?? 'message') === 'message' && (!wanted.size || wanted.has(c.ref)))
      .map(c => ({ ...cite(c), ref: 'c' + ++n }))
    segments.push({ idx: 0, text: message.reflection, cites })
  }
  for (const item of memory) {
    if (item.status === 'corrected' || item.status === 'refused' || item.source.messageId !== requestId || !item.id.startsWith('slot:')) continue
    if (item.id === 'slot:topic') continue
    const text = item.latestPart ?? item.text
    segments.push({ idx: segments.length, text: `${label(item)}${item.latestPart ? '（最近一项）' : ''}「${short(text)}」`, cites: [{ ...item.source, ref: 'c' + ++n }] })
  }
  const question = message.text || undefined
  return [...segments.map(segment => ({ type: 'segment' as const, segment })),
    ...(question ? [{ type: 'question' as const, text: question }] : []), { type: 'reply', segments, question }]
}
