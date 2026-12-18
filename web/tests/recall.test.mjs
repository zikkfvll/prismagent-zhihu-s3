// 【模拟】引用与记忆适配层：协议折叠、记忆推算、更正与引用状态。
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

const store = new Map()
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key),
}
const recall = await import('../src/api/recall.ts')
const { citeState, fold, memoryOf, recordCorrection, recordConfirm, turnEvents, version } = recall

let n = 0
function matter(extra = {}) {
  const id = 'm' + ++n
  return {
    id,
    known: { topic: '读研还是工作？手上存款大概 2 万', limit: '存款大概 2 万' },
    knownNotes: { limit: { status: 'answered', source: 'u2', turn: 1 } },
    routeLedger: [{ id: 'r1', label: '读研', status: 'accepted', lean: true, quote: '读研', sourceMessageId: 'u1' },
      { id: 'r2', label: '工作', status: 'rejected', lean: false, quote: '工作', sourceMessageId: 'u1' }],
    messages: [
      { id: 'u1', role: 'user', kind: 'answer', text: '读研还是工作？手上存款大概 2 万', done: true },
      { id: 'a1', role: 'ai', kind: 'question', text: '有哪些现实条件？', done: true },
      { id: 'u2', role: 'user', kind: 'answer', slot: 'limit', text: '我手上存款大概 2 万', done: true },
      { id: 'a2', role: 'ai', kind: 'question', text: '最晚什么时候决定？', done: true },
    ],
    ...extra,
  }
}
beforeEach(() => store.clear())

test('fold：问句只来自 question / reply；reset 清空分段；fallback 单独结束', () => {
  const seg = (idx, text) => ({ type: 'segment', segment: { idx, text, cites: [] } })
  assert.deepEqual(fold([seg(1, 'b'), seg(0, 'a'), seg(1, 'b')]).segments.map(s => s.text), ['a', 'b'])
  assert.equal(fold([seg(0, '问：要不要读研？')]).question, undefined)
  assert.equal(fold([seg(0, 'a'), { type: 'question', text: 'Q' }]).question, 'Q')
  const reset = fold([seg(0, 'a'), { type: 'question', text: 'Q' }, { type: 'reset', reason: 'security_abort' }])
  assert.deepEqual([reset.segments, reset.question, reset.end.type], [[], undefined, 'reset'])
  const fallback = fold([{ type: 'fallback', text: '程序提示' }])
  assert.equal(fallback.end.text, '程序提示')
  const reply = fold([seg(0, 'a'), { type: 'reply', segments: [{ idx: 0, text: 'a', cites: [] }], question: 'Q' }])
  assert.deepEqual([reply.segments.length, reply.question, reply.end.type], [1, 'Q', 'reply'])
})

test('turnEvents：未完成的提问只有分段，没有问句；失败轮是 fallback；作废的空占位是 reset', () => {
  const m = matter()
  const live = { ...m.messages[3], done: false, text: '最晚什么时' }
  const events = turnEvents({ ...m, messages: [...m.messages.slice(0, 3), live] }, live)
  assert.ok(events.length > 0 && events.every(e => e.type === 'segment'))
  const done = turnEvents(m, m.messages[3])
  assert.deepEqual(done.slice(-2).map(e => e.type), ['question', 'reply'])
  assert.equal(done.at(-1).question, '最晚什么时候决定？')
  assert.deepEqual(turnEvents(m, { id: 'x', role: 'ai', kind: 'question', text: '这一轮没有完成', done: true, retry: true }),
    [{ type: 'fallback', text: '这一轮没有完成' }])
  assert.equal(turnEvents(m, { id: 'y', role: 'ai', kind: 'note', text: '', done: true }).at(-1).type, 'reset')
  const note = { id: 'z', role: 'ai', kind: 'note', text: '这一题的回答已更新', done: true }
  assert.deepEqual(turnEvents({ ...m, messages: [...m.messages, note] }, note).filter(e => e.type === 'segment'), [])
})

test('memoryOf：AI 整理的待确认、原话的已确认、路线带精确出处、跳过的算拒谈', () => {
  const m = matter({ messages: [...matter().messages, { id: 'u3', role: 'user', kind: 'skip', slot: 'deadline', text: '暂时跳过', done: true }] })
  const items = memoryOf(m)
  const byId = id => items.find(i => i.id === id)
  assert.equal(byId('slot:topic').status, 'confirmed')
  assert.equal(byId('slot:limit').status, 'pending')
  assert.equal(byId('slot:limit').kind, 'condition')
  const limit = byId('slot:limit').source
  assert.equal(m.messages[2].text.slice(limit.start, limit.end), '存款大概 2 万')
  const route = byId('route:r1').source
  assert.equal(m.messages[0].text.slice(route.start, route.end), '读研')
  assert.equal(byId('lean:r1').kind, 'lean')
  assert.equal(byId('route:r2'), undefined)
  assert.equal(byId('skip:deadline').status, 'refused')
  recordConfirm(m.id, 'limit')
  assert.equal(memoryOf(m).find(i => i.id === 'slot:limit').status, 'confirmed')
})

test('更正一次就生效：旧值标为已更正并指向新值，旧回执的引用显示已被更正，新回执只引新值', () => {
  const m = matter()
  const [receipt] = turnEvents(m, m.messages[3]).filter(e => e.type === 'segment')
  const old = receipt.segment.cites.find(c => c.messageId === 'u2')
  assert.equal(citeState(m, old).state, 'current')
  // 现有后端的 reviseAnswer 原位改写回答，清单值随之更新。
  recordCorrection(m.id, { slot: 'limit', messageId: 'u2', before: '我手上存款大概 2 万', oldValue: '存款大概 2 万' })
  const after = { ...m, known: { ...m.known, limit: '存款大概 5 万' }, knownNotes: {},
    messages: [...m.messages.slice(0, 2), { ...m.messages[2], text: '存款大概 5 万' }, m.messages[3],
      { id: 'a3', role: 'ai', kind: 'question', text: '还有别的条件吗？', done: true }] }
  const items = memoryOf(after)
  const oldItem = items.find(i => i.status === 'corrected')
  assert.equal(oldItem.text, '存款大概 2 万')
  assert.equal(oldItem.supersededBy, 'slot:limit')
  assert.equal(items.find(i => i.id === 'slot:limit').text, '存款大概 5 万')
  const stale = citeState(after, old)
  assert.equal(stale.state, 'corrected')
  assert.equal(stale.now.text, '存款大概 5 万')
  assert.equal(stale.quote, '存款大概 2 万')
  // 旧回执已冻结，不会被改写成新值。
  const frozen = turnEvents(after, after.messages[3]).filter(e => e.type === 'segment')
  assert.match(frozen.at(-1).segment.text, /2 万/)
  const fresh = turnEvents(after, after.messages[4]).filter(e => e.type === 'segment').flatMap(e => e.segment.cites)
  assert.ok(fresh.length > 0)
  for (const cite of fresh) assert.equal(citeState(after, cite).state, 'current')
  assert.ok(fresh.some(c => c.messageId === 'u2' && c.version === version('存款大概 5 万')))
})

test('合并的背景项：只把已从现值消失的那一段列为已更正，别的回答的内容不算旧值', () => {
  const m = matter({ known: { topic: '读研还是工作？', limit: '家里每月补贴 1 千；存款大概 5 万' } })
  recordCorrection(m.id, { slot: 'limit', messageId: 'u2', before: '存款大概 2 万', oldValue: '家里每月补贴 1 千；存款大概 2 万' })
  const old = memoryOf(m).filter(i => i.status === 'corrected')
  assert.deepEqual(old.map(i => i.text), ['存款大概 2 万'])
  assert.deepEqual([old[0].source.start, old[0].source.end], [0, '存款大概 2 万'.length])
  // 后端保留了原值（没有真正改掉）时，不显示旧值。
  recordCorrection(m.id, { slot: 'limit', messageId: 'u2', before: '存款大概 5 万', oldValue: '家里每月补贴 1 千；存款大概 5 万' })
  assert.equal(memoryOf({ ...m }).filter(i => i.status === 'corrected').length, 1)
})
