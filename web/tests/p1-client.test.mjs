import test from 'node:test'
import assert from 'node:assert/strict'
import { advance, blank, citedMessage, commandBody, matterUrl, request, transientAnswer } from '../src/p1/client.ts'

test('同源前缀和事项白名单隔离旧站与其他地址，默认不授予记忆和任务权限', async () => {
  assert.equal(matterUrl('ab-c_1'), '/api/p1/matters/ab-c_1')
  for (const id of ['', '../other', 'a/b', 'a?b', 'x'.repeat(65)]) assert.throws(() => matterUrl(id))
  for (const url of ['/api/session', '/api/p1/../session', '/api/p1/%2E%2E/session', 'https://other.invalid']) await assert.rejects(request(url, new AbortController().signal), { status: 400 })
  const snapshot = blank('m')
  assert.ok(!Object.values(snapshot.features).some(Boolean))
  assert.ok(!Object.values(snapshot.rights).some(Boolean))
})

test('引文按 UTF-16 位置匹配版本、原文和权限，不把材料和另一事项内容跳转到同文消息', () => {
  const view = blank('m')
  const message = { id: 'u', version: 3, text: '📆周三上午' }
  view.messages.push(message)
  const cite = { kind: 'message', messageId: 'u', version: 3, start: 2, end: 4, quote: '周三', allowed: true }
  assert.equal(citedMessage(view, cite), message)
  assert.equal(citedMessage(view, { ...cite, kind: 'memory', local: true }), message)
  for (const changes of [{ kind: 'source' }, { kind: 'memory', local: false }, { allowed: false }, { version: 1 },
    { quote: '周四' }, { start: 1 }, { start: 1, end: 2, quote: message.text.slice(1, 2) }, { local: false }, { end: 99 }, { messageId: 'other' }]) assert.equal(citedMessage(view, { ...cite, ...changes }), undefined)
})

test('阅读材料不算首字，跨运行或终止后的迟到增量无效，终答刷新前保留已显示正文', () => {
  const delta = { type: 'answer_delta', requestId: 'a', runId: 'r', text: '已核' }
  const reading = { ...delta, type: 'reading_material', text: '进度' }
  const first = advance(reading, delta)
  assert.equal(first.text, '已核')
  const next = advance(first, { ...delta, text: '对' })
  assert.equal(next.text, '已核对')
  for (const wrong of [{ runId: 'late' }, { requestId: 'other' }]) assert.equal(advance(next, { ...delta, ...wrong }), next)
  const reset = advance(next, { ...delta, type: 'reset' })
  assert.equal(reset.text, undefined)
  assert.equal(advance(reset, delta), reset)
  const reply = advance(next, { ...delta, type: 'reply' })
  assert.equal(reply.text, next.text)
  assert.equal(advance(reply, delta), reply)
})

test('同键重试只发初始请求，不替换为新快照版本，也不能换命令或内容', () => {
  const before = blank('id'), now = { ...before, version: 8, topic: 2 }
  const body = commandBody(before, 'chat', 'req', { text: '原话' })
  assert.throws(() => commandBody(now, 'chat', '__prism_internal', {}), { status: 400 })
  assert.equal(commandBody(now, 'chat', 'req', { text: '原话' }, body), body)
  assert.throws(() => commandBody(now, 'edit', 'req', { text: '原话' }, body), { status: 409 })
  assert.throws(() => commandBody(now, 'chat', 'req', { text: '不同' }, body), { status: 409 })
})

test('本页只临时保留本轮终答，不复活已持久化、已撤权、跨题、已改版或取消的回复', () => {
  const before = { ...blank('m'), version: 2 }
  const message = { id: 'q', version: 1, text: '资料' }
  const after = { ...before, version: 3, messages: [message] }
  const answer = { requestId: 'q', source: 'program', reply: { name: 'answer' }, citations: [] }
  assert.equal(transientAnswer(before, after, 'q', answer), answer)
  const model = { ...answer, source: 'model', citations: [{ kind: 'message', messageId: 'q', version: 1, allowed: true, quote: '资', start: 0, end: 1 }] }
  assert.equal(transientAnswer(before, after, 'q', model), model)
  for (const changes of [{ answers: [model] }, { version: 4 }, { topic: 2 }, { matterId: 'x' },
    { messages: [{ ...message, text: '其他' }] }, { messages: [{ ...message, version: 2 }] }, { consentVersion: 7 }])
    assert.equal(transientAnswer(before, { ...after, ...changes }, 'q', model), undefined)
  for (const changes of [{ source: 'cancelled' }, { source: 'stale' }, { requestId: 'x' },
    { citations: [{ kind: 'memory', allowed: true }] }, { citations: [{ kind: 'source', local: false, allowed: true }] }])
    assert.equal(transientAnswer(before, after, 'q', { ...model, ...changes }), undefined)
})
