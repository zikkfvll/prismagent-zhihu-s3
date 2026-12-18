// 线上前端接 /api/p1 的适配层：SSE 帧、错误码、409 重读、版本号、命令映射、开关隐藏与真实引用。
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

const store = new Map()
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null, get length() { return store.size },
  key: index => [...store.keys()][index] ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key),
}
const { P1SseParser, mapP1Error, snapshotToMatter, createP1AdapterClient, RESEND_TEXT } = await import('../src/api/p1Adapter.ts')
const flags = await import('../src/api/p1Flags.ts')
const recall = await import('../src/api/recall.ts')
const { applyBetaHiding, hideRules } = await import('../src/ui/betaHide.ts')

beforeEach(() => flags.resetBetaFlags('p1'))
const enc = text => new TextEncoder().encode(text)

test('SSE：只要求 id/data，不要求 event 字段；兼容 CRLF、注释、分块和多行 data', () => {
  const parser = new P1SseParser()
  assert.deepEqual(parser.push(enc(': ping\r\nid: 7\r\ndata: {"type":"answer_delta",')), [])
  const frames = parser.push(enc('"text":"你"}\r\n\r\ndata: a\ndata: b\n\n'))
  assert.deepEqual(frames, [{ id: '7', data: '{"type":"answer_delta","text":"你"}' }, { id: undefined, data: 'a\nb' }])
  // 多字节字符跨分块
  const bytes = enc('data: 读研\n\n')
  assert.deepEqual([...parser.push(bytes.slice(0, 8)), ...parser.push(bytes.slice(8))], [{ id: undefined, data: '读研' }])
})

test('错误码映射：409 统一为版本冲突，429 读 Retry-After，503 只读与关闭转为规则提示，403 撤权转邀请', () => {
  for (const reason of ['conflict', 'stale', 'stale_version', 'expired', 'grant_mismatch']) {
    const error = mapP1Error(409, { error: reason })
    assert.equal(error.status, 409)
    assert.equal(error.code, 'REVISION_CONFLICT')
    assert.equal(error.details.reason, reason)
  }
  const limited = mapP1Error(429, { error: 'rate_limited' }, 42)
  assert.equal(limited.code, 'RATE_LIMITED')
  assert.equal(limited.details.retryAfterMs, 42_000)
  assert.match(limited.message, /42 秒/)
  assert.equal(mapP1Error(503, { error: 'read_only' }).code, 'RULE_VIOLATION')
  assert.equal(flags.getBetaFlags().readonly, true)
  assert.equal(mapP1Error(503, { error: 'disabled' }).status, 422)
  assert.equal(mapP1Error(503, null).code, 'UNAVAILABLE')
  assert.equal(mapP1Error(403, { error: 'access_revoked' }).details.reason, 'access_revoked')
  assert.equal(mapP1Error(401, null).code, 'UNAUTHENTICATED')
  assert.equal(mapP1Error(404, { error: 'not_found' }).code, 'NOT_FOUND')
})

const cite = (messageId, version, text, quote) => ({ ref: 'k', messageId, version, start: text.indexOf(quote), end: text.indexOf(quote) + quote.length, quote })
function snapshot(extra = {}) {
  const m1 = { id: 'u1', version: 1, text: '读研还是工作？' }
  const m2 = { id: 'u2', version: 2, text: '手上存款大概 5 万' }
  return {
    matterId: 'm1', topic: 1, version: 6,
    messages: [m1, m2],
    answers: [
      { requestId: 'u1', runId: 'r1', source: 'model', question: '你更倾向哪条？', citations: [{ ...cite('u1', 1, m1.text, '读研'), ref: 'm1', kind: 'message', allowed: true }],
        reply: { name: 'answer', args: { text: '“读研”你更倾向哪条？', cites: ['m1'] } } },
    ],
    ledger: {
      routes: [{ id: 'a', label: '读研', status: 'confirmed', lean: false, source: cite('u1', 1, m1.text, '读研') },
        { id: 'b', label: '工作', status: 'pending', lean: false, source: cite('u1', 1, m1.text, '工作') }],
      facts: [{ id: 'f', slot: 'limit', text: '手上存款大概 5 万', status: 'confirmed', source: cite('u2', 2, m2.text, '手上存款大概 5 万') }],
      reasons: [], conditions: [], refusals: [], candidates: [], gaps: [],
      corrections: [{ id: 'c', slot: 'limit', subject: 'limit', oldValues: ['手上存款大概 2 万'], newValue: '手上存款大概 5 万', status: 'confirmed',
        source: cite('u2', 2, m2.text, '手上存款大概 5 万') }],
      messageHistory: { u2: [{ version: 1, text: '手上存款大概 2 万' }] },
    },
    progress: { understanding: 45, ready: false, blockers: [], missing: [] },
    boundaries: [], features: { memory: false, retrieval: false, taskMode: false },
    ...extra,
  }
}

test('快照转旧 Matter：原话、复述与提问分开，账本进清单，版本号保留，剖面不误报', () => {
  const matter = snapshotToMatter(snapshot(), 3)
  assert.equal(matter.seq, 3)
  assert.equal(matter.p1Version, 6)
  assert.equal(matter.topic, '读研还是工作？')
  assert.equal(matter.understanding, 45)
  assert.equal(matter.generation, undefined)
  assert.equal(matter.known.limit, '手上存款大概 5 万')
  assert.equal(matter.known.routes, '读研；工作')
  const ai = matter.messages.find(m => m.role === 'ai')
  assert.equal(ai.text, '你更倾向哪条？')
  assert.equal(ai.reflection, '“读研”')
  assert.deepEqual(matter.routeLedger.map(r => r.status), ['accepted', 'candidate'])
  // 最后一条原话没有答复（改答后旧答复失效）：给可重试提示，不伪造答复。
  const last = matter.messages.at(-1)
  assert.equal(last.retry, true)
  assert.match(last.text, /原话已更正/)
})

test('流式中的回答：在途原话先上屏，AI 气泡未完成', () => {
  const snap = snapshot({ messages: [{ id: 'u1', version: 1, text: '读研还是工作？' }], answers: [] })
  const matter = snapshotToMatter(snap, 1, { pending: { requestId: 'u9', text: '补充一句', streamingText: '正在', startedAt: 0 } })
  const live = matter.messages.at(-1)
  assert.equal(live.id, 'ai-live:u9')
  assert.equal(live.done, false)
  assert.equal(live.text, '正在')
  assert.ok(matter.messages.some(m => m.id === 'u9' && m.role === 'user'))
})

test('我记住了什么：新后端事项只读真实账本，更正链和引用状态来自服务端历史，不写本机存储', () => {
  store.clear()
  const matter = snapshotToMatter(snapshot(), 1)
  const items = recall.memoryOf(matter)
  const limit = items.find(i => i.id === 'slot:limit')
  assert.equal(limit.text, '手上存款大概 5 万')
  assert.equal(limit.source.version, 2)
  const old = items.find(i => i.status === 'corrected')
  assert.equal(old.text, '手上存款大概 2 万')
  assert.equal(old.supersededBy, 'slot:limit')
  assert.deepEqual([old.source.messageId, old.source.version], ['u2', 1])
  // 旧版本引用 → 已被更正，并指向现值
  const state = recall.citeState(matter, old.source)
  assert.equal(state.state, 'corrected')
  assert.equal(state.quote, '手上存款大概 2 万')
  assert.equal(state.now.id, 'slot:limit')
  assert.equal(recall.citeState(matter, limit.source).state, 'current')
  assert.equal(recall.citeState(matter, { ...limit.source, version: 9 }).state, 'missing')
  const routes = items.find(i => i.id === 'slot:routes')
  assert.equal(routes.status, 'pending')
  assert.equal(routes.latestPart, '工作')
  // 确认与改答记录都不落本机
  recall.recordConfirm(matter, routes)
  recall.recordRevision(matter, 'u2')
  assert.equal(store.size, 0)
})

test('更正旧值只定位指定原话中的唯一片段，不借用房租同额、重复文字或多版匹配', () => {
  for (const [texts, expected] of [[['存款两万'], 'missing'], [['存款一万，借款一万'], 'missing'],
    [['存款一万', '存款一万整'], 'missing'], [['存款一万'], 'corrected']]) {
    const s = snapshot()
    s.messages[1].version = 3
    s.messages.push({id:'rent', version:2, text:'押金两万'})
    const correction = s.ledger.corrections[0]
    correction.oldValues = ['一万']
    correction.source.version = 3
    s.ledger.messageHistory = { rent:[{version:1, text:'押金一万'}], u2:texts.map((text,i)=>({version:i+1,text})) }
    const matter = snapshotToMatter(s, 1)
    const old = recall.memoryOf(matter).find(i => i.id === 'old:limit:0')
    assert.equal(old.source.messageId, expected === 'missing' ? '' : 'u2')
    assert.equal(recall.citeState(matter, old.source).state, expected)
  }
})

test('回答分段：复述的角标来自 citations，「已记下」只列本轮原话入账的条目', () => {
  const matter = snapshotToMatter(snapshot(), 1)
  const ai = matter.messages.find(m => m.role === 'ai')
  const { segments, question } = recall.fold(recall.turnEvents(matter, ai))
  assert.equal(question, '你更倾向哪条？')
  assert.equal(segments[0].text, '“读研”')
  assert.deepEqual(segments[0].cites.map(c => [c.messageId, c.version, c.start, c.end]), [['u1', 1, 0, 2]])
  assert.ok(segments.slice(1).some(s => s.text.startsWith('选项（最近一项）「工作」')))
  const retry = matter.messages.at(-1)
  assert.equal(recall.turnEvents(matter, retry)[0].type, 'fallback')
})

function fakeServer() {
  const calls = []
  const snap = snapshot({ answers: [], ledger: undefined, progress: undefined, version: 2, messages: [{ id: 'u1', version: 1, text: '读研还是工作？' }] })
  const state = { snap, conflictOnce: false, access: { mode: 'open', features: { memory: false, retrieval: false, taskMode: false, decisions: false } } }
  const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
  async function fetch(url, init = {}) {
    const path = String(url)
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ path, method: init.method ?? 'GET', body })
    if (path === '/api/p1/access') return json(200, state.access)
    if (path === '/api/p1/session') return new Response(null, { status: 204 })
    if (path === '/api/p1/matters') return json(200, { matters: [{ matterId: 'm1', topic: 1, version: state.snap.version, title: '读研还是工作？', messageCount: 1, updatedAt: 1, versionCount: 0 }] })
    if (/^\/api\/p1\/matters\/[^/]+$/.test(path)) return json(200, state.snap)
    if (path.endsWith('/commands')) {
      if (state.conflictOnce) { state.conflictOnce = false; state.snap = { ...state.snap, version: state.snap.version + 1 }; return json(409, { error: 'stale_version' }) }
      if (body.kind === 'chat') return json(429, { error: 'rate_limited' }, { 'retry-after': '7' })
      state.snap = { ...state.snap, version: state.snap.version + 1 }
      return json(200, { version: state.snap.version })
    }
    return json(404, { error: 'not_found' })
  }
  return { fetch, calls, state }
}

test('建事项：前端生成事项号，首条 chat 带 topic=1、expectedVersion=0；429 立即报给页面并带等待秒数', async () => {
  const server = fakeServer()
  let n = 0
  const client = createP1AdapterClient({ fetch: server.fetch, newRequestId: () => 'id' + ++n })
  await assert.rejects(client.execute({ type: 'start', topic: '读研还是工作？', scenario: 'research' }, null), error => error.status === 429 && /7 秒/.test(error.message))
  const chat = server.calls.find(c => c.body?.kind === 'chat')
  assert.deepEqual({ ...chat.body }, { kind: 'chat', requestId: 'id2', topic: 1, expectedVersion: 0, text: '读研还是工作？' })
  assert.equal(chat.path, '/api/p1/matters/id1/commands')
})

test('改答：带 sourceVersion 和事项版本；409 后原话未变就按新版本自动重试一次，变了就交给页面', async () => {
  const server = fakeServer()
  let n = 0
  const client = createP1AdapterClient({ fetch: server.fetch, newRequestId: () => 'r' + ++n })
  server.state.conflictOnce = true
  await client.execute({ type: 'reviseAnswer', target: 'u1', text: '读研还是直接工作？' }, 'm1')
  const edits = server.calls.filter(c => c.body?.kind === 'edit')
  assert.equal(edits.length, 2)
  assert.deepEqual(edits.map(e => e.body.expectedVersion), [2, 3])
  assert.ok(edits.every(e => e.body.messageId === 'u1' && e.body.sourceVersion === 1))
  assert.notEqual(edits[0].body.requestId, edits[1].body.requestId, '重发换新请求号')
  // 原话已被别处改过：不再自动重试
  server.state.conflictOnce = true
  const original = server.state.snap
  const realFetch = server.fetch
  let flipped = false
  const client2 = createP1AdapterClient({ fetch: async (url, init) => {
    const res = await realFetch(url, init)
    if (res.status === 409 && !flipped) { flipped = true; server.state.snap = { ...original, messages: [{ id: 'u1', version: 2, text: '别处改了' }] } }
    return res
  } })
  await assert.rejects(client2.execute({ type: 'reviseAnswer', target: 'u1', text: '再改' }, 'm1'), { status: 409 })
})

test('开关：新后端缺的命令返回 422 规则提示；实验室开关关着时决策命令不发出', async () => {
  const server = fakeServer()
  const client = createP1AdapterClient({ fetch: server.fetch })
  await assert.rejects(client.execute({ type: 'board' }, 'm1'), { status: 422 })
  await assert.rejects(client.execute({ type: 'labReset' }, 'm1'), { status: 422 })
  assert.ok(!server.calls.some(c => c.body?.kind?.startsWith('decision_')))
  assert.equal(RESEND_TEXT.includes('读研'), false)
})

test('隐藏规则：开关关着时入口加隐藏标记，打开后移除（剖面入口在浏览器验收里核对）', () => {
  const elements = []
  const make = (selector, text) => {
    const attrs = new Map()
    const el = { selector, textContent: text, setAttribute: k => attrs.set(k, ''), removeAttribute: k => attrs.delete(k), hasAttribute: k => attrs.has(k), getAttribute: () => null, attrs }
    elements.push(el)
    return el
  }
  const lab = make('button', '岔路实验室'), keep = make('button', '认知勘探'), api = make('.personal-model', '自定义 API')
  const root = { querySelectorAll: selector => elements.filter(e => selector.split(',').map(s => s.trim()).includes(e.selector)), querySelector: () => null }
  applyBetaHiding(root)
  assert.ok(lab.attrs.has('data-prism-beta-hidden'))
  assert.ok(api.attrs.has('data-prism-beta-hidden'))
  assert.ok(!keep.attrs.has('data-prism-beta-hidden'))
  flags.updateBetaFlags({ decisions: true, personalApi: true })
  applyBetaHiding(root)
  assert.ok(lab.attrs.has('data-prism-beta-hidden'), '手动判断不解锁旧实验室')
  flags.updateBetaFlags({ labCustom: true })
  applyBetaHiding(root)
  assert.ok(!lab.attrs.has('data-prism-beta-hidden'))
  assert.ok(hideRules.every(rule => rule.label))
})
