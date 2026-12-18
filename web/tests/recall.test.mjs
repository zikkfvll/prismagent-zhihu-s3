// 【模拟】引用与记忆适配层：协议折叠、记忆推算、更正与引用状态。
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

const store = new Map()
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null,
  get length() { return store.size },
  key: index => [...store.keys()][index] ?? null,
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
  assert.deepEqual(fold([{ type: 'reset', reason: 'security_abort' }, seg(0, '迟到正文'), { type: 'question', text: '迟到问句' }]), reset)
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
  recordConfirm(m, byId('slot:limit'))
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

test('连续两次更正各取对应版本的原话，旧确认不能沿用到同槽位的新值', () => {
  const m = matter()
  const getLimit = m => memoryOf(m).find(i => i.id === 'slot:limit')
  const first = getLimit(m)
  recordConfirm(m, first)
  assert.equal(getLimit(m).status, 'confirmed')
  function change(previous, value) {
    const text = '我手上' + value
    const next = { ...previous, known: { ...previous.known, limit: value },
      messages: previous.messages.map(message => message.id === 'u2' ? { ...message, text } : message) }
    recall.recordRevision(previous, 'u2')
    return next
  }
  const second = change(m, '存款大概 5 万')
  assert.equal(getLimit(second).status, 'pending')
  const middle = getLimit(second)
  const third = change(second, '存款大概 12 万')
  assert.equal(citeState(third, first.source).quote, '存款大概 2 万')
  assert.equal(citeState(third, middle.source).quote, '存款大概 5 万')
  assert.equal(citeState(third, first.source).now.text, '存款大概 12 万')
  assert.equal(citeState(third, { ...first.source, version: 123 }).state, 'missing')
  assert.equal(citeState(third, { ...middle.source, start: -5 }).state, 'missing')
  assert.equal(citeState(third, { ...getLimit(third).source, end: 999 }).state, 'missing')
})

test('删除草稿和清空工作区一并清除本机回执与更正，不影响其他站内设置或因迟到回执复活', async () => {
  const { createRemoteClient } = await import('../src/api/remote.ts')
  const a = matter(), b = matter()
  store.set('prism.theme', 'ink')
  const fill = m => {
    recall.recordRevision(m, 'u2')
    turnEvents(m, m.messages[3])
  }
  fill(a)
  fill(b)
  const entries = () => [...store.keys()].filter(k => k.startsWith('prism.recall.'))
  assert.equal(entries().length, 2)
  let cleared = false
  const api = createRemoteClient({ fetch: async (url, init) => {
    const command = init.body && JSON.parse(init.body).command
    const data = command?.type === 'profileClear' ? { cleared } : command?.type === 'deleteDraft' ? { deleted: true } : {}
    return Response.json({ ok: true, data })
  } })
  await api.send({ type: 'deleteDraft', id: a.id }, null)
  fill(a)
  assert.deepEqual(entries(), ['prism.recall.v1.' + b.id])
  await assert.rejects(api.clearOnlineWorkspace())
  assert.equal(entries().length, 1)
  cleared = true
  await api.clearOnlineWorkspace()
  fill(b)
  assert.deepEqual([...store.entries()], [['prism.theme', 'ink']])
})

test('重开一题只从新开题原话推算，明确沿用的旧题背景需重新确认，不沿用旧拒谈、选项、改答链', () => {
  const m = matter()
  recordConfirm(m, memoryOf(m).find(i => i.id === 'slot:limit'))
  recordCorrection(m.id, { slot: 'limit', messageId: 'u2', before: '很早以前', oldValue: '很早以前' })
  const next = { ...m, topicBasis: { revision: 2 }, known: { ...m.known, topic: '现在是否要换城市？' },
    knownNotes: { limit: { ...m.knownNotes.limit, carriedFromTopicRevision: 1 } },
    routeLedger: m.routeLedger.map(route => ({ ...route, basedOnOldTopic: true })),
    messages: [...m.messages, { id: 'u3', role: 'user', kind: 'skip', slot: 'deadline', text: '暂不回答' },
      { id: 'u4', role: 'user', kind: 'answer', slot: 'topic', text: '现在是否要换城市？' }] }
  const items = memoryOf(next)
  assert.deepEqual(items.map(i => i.id), ['slot:topic', 'slot:limit'])
  assert.equal(items[0].source.messageId, 'u4')
  assert.equal(items[1].source.messageId, 'u2')
  assert.equal(items[1].status, 'pending')
  assert.deepEqual(recall.currentUsers(next).map(m => m.id), ['u4'])
  assert.deepEqual(recall.currentUsers({ ...next, topicBasis: { revision: 3, needsReframe: true } }), [])
})

test('气泡和面板只能改当前题未变化的回答，其他页改过或换题后拒交旧草稿', () => {
  const m = matter()
  const target = m.messages[2]
  assert.equal(recall.canRevise(m, target), true)
  assert.equal(recall.canRevise(m, m.messages[0]), false)
  assert.equal(recall.canRevise(m, { ...target, text: '我在另一页改过' }), false)
  assert.equal(recall.canRevise({ ...m, topicBasis: { revision: 2, needsReframe: true } }, target), false)
})

test('其他标签页刚删过数据时，不等重载也不把旧回执再写回', () => {
  const m = matter()
  turnEvents(m, m.messages[3])
  assert.ok(store.delete('prism.recall.v1.' + m.id))
  recall.recordRevision(m, 'u2')
  assert.equal(store.size, 0)
  const b = matter()
  store.set('prismagent.deleted-workspace', 'changed')
  turnEvents(b, b.messages[3])
  assert.deepEqual([...store.keys()], ['prismagent.deleted-workspace'])
})

test('合并条目展示完整整理值，回执与出处只覆盖最近一段，缺少来源时不猜', () => {
  const m = matter()
  m.known.limit = '家里每月补贴 1 千；存款大概 2 万'
  const limit = memoryOf(m).find(i => i.id === 'slot:limit')
  assert.equal(limit.text, m.known.limit)
  assert.equal(limit.latestPart, '存款大概 2 万')
  assert.equal(citeState(m, limit.source).quote, '存款大概 2 万')
  const receipt = turnEvents(m, m.messages[3])[0].segment
  assert.equal(receipt.text, '限制（最近一项）「存款大概 2 万」')
  const uncertain = { ...m, knownNotes: { limit: { status: 'answered' } } }
  assert.equal(memoryOf(uncertain).find(i => i.id === 'slot:limit').source.messageId, '')
})

test('重新打开完整目录后清理已过期的回执，保留同一访客现有事项与并发新建事项', async () => {
  const { createRemoteClient } = await import('../src/api/remote.ts')
  const expired = matter(), active = matter(), started = matter()
  recall.recordRevision(expired, 'u2')
  recall.recordRevision(active, 'u2')
  const api = createRemoteClient({ fetch: async url => {
    if (url.endsWith('/workspace')) recall.recordRevision(started, 'u2')
    return Response.json({ ok: true, data: { state: { matters: [{ id: active.id }] } } })
  } })
  await api.openWorkspace()
  assert.deepEqual([...store.keys()], [active, started].map(m => 'prism.recall.v1.' + m.id))
})
