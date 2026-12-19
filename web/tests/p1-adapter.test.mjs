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
  assert.ok(!lab.attrs.has('data-prism-beta-hidden'), '决策已开启时独立开放实验室与时间机器')
  flags.updateBetaFlags({ decisions: false, labCustom: true })
  applyBetaHiding(root)
  assert.ok(lab.attrs.has('data-prism-beta-hidden'))
  assert.ok(hideRules.every(rule => rule.label))
})

test('岔路实验室：先在本地填路线不耗次数，点开始比较才建事项，支持自定义变量与情景命名', async () => {
  flags.updateBetaFlags({ decisions: true })
  const server = fakeServer()
  server.state.access.features.decisions = true
  const initSnap = {
    matterId: 'lab-1',
    topic: 1,
    version: 1,
    messages: [{ id: 'req-init', version: 1, text: '是否换个城市生活？' }],
    answers: [],
    boundaries: [],
    features: { memory: false, retrieval: false, taskMode: false },
    extensions: {
      decision: {
        enabled: true,
        initialQuestionId: 'req-init',
        config: null,
        values: [],
        corrections: [],
        scenarios: [],
        result: [],
        versions: [],
      },
    },
  }
  const origFetch = server.fetch
  let lastConfig = null
  const scenarios = []
  const client = createP1AdapterClient({
    newRequestId: (() => { let n = 0; return () => `id_${++n}` })(),
    fetch: async (url, init) => {
      const path = String(url).replace(/^\/api\/p1/, '')
      if (init?.method === 'POST' && path.endsWith('/commands')) {
        const body = JSON.parse(init.body)
        server.calls.push({ method: 'POST', path, body })
        if (body.kind === 'decision_init' || body.kind === 'decision_configure') {
          lastConfig = body.config
          initSnap.version++
          initSnap.extensions.decision.config = structuredClone(lastConfig)
        } else if (body.kind === 'decision_reset') {
          for (const v of lastConfig.variables ?? []) v.value = v.initial
          initSnap.version++
          initSnap.extensions.decision.config = structuredClone(lastConfig)
        } else if (body.kind === 'decision_freeze') {
          initSnap.version++
          const sc = {
            id: `sc_${scenarios.length + 1}`,
            name: body.name,
            createdAt: 1730000000000,
            archived: Boolean(body.archived),
            config: structuredClone(lastConfig),
            values: [],
            result: lastConfig.routes.map(r => ({ routeId: r.id, lines: [] })),
          }
          scenarios.push(sc)
          initSnap.extensions.decision.scenarios = structuredClone(scenarios)
        }
        return new Response(JSON.stringify({ ok: true, version: initSnap.version }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if ((!init?.method || init.method === 'GET') && path.startsWith('/matters/id_')) {
        return new Response(JSON.stringify(initSnap), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return origFetch(url, init)
    },
  })

  const started = await client.execute({ type: 'start', topic: '是否换个城市生活？', scenario: 'general', entry: 'lab' }, null)
  const id = started.created
  assert.ok(id)
  assert.equal(server.calls.filter(c => c.path.endsWith('/commands')).length, 0, '仅打开实验室未点开始比较时不发后端命令')

  await client.execute({ type: 'route', op: 'add', label: '搬家' }, id)
  await assert.rejects(client.execute({ type: 'route', op: 'add', label: '搬家' }, id), /不同的名称/)
  await client.execute({ type: 'route', op: 'add', label: '留在本地' }, id)
  assert.equal(server.calls.filter(c => c.path.endsWith('/commands')).length, 0, '逐条加路线仍在本地，不扣免费次数')

  await client.execute({ type: 'configure', routeIds: [], conditionIds: [] }, id)
  const cmds = () => server.calls.filter(c => c.path.endsWith('/commands')).map(c => c.body)
  assert.equal(cmds().length, 1)
  assert.equal(cmds()[0].kind, 'decision_init')
  assert.deepEqual(cmds()[0].config.routes.map(r => r.label), ['搬家', '留在本地'])

  const routeA = lastConfig.routes[0].id
  await client.execute({
    type: 'labAdd',
    spec: { label: '能否远程', kind: 'binary', hint: '看公司政策', initial: null, options: ['可以远程', '必须到岗'], rule: { routeIds: [routeA], operator: 'equals', target: 0 } },
  }, id)
  const varId = lastConfig.variables[0].id
  await client.execute({ type: 'labValue', id: varId, value: 0 }, id)
  assert.equal(lastConfig.variables[0].value, 0)
  await client.execute({ type: 'labSaveScenario', name: '远程方案' }, id)
  assert.equal(cmds().at(-1).kind, 'decision_freeze')
  assert.equal(cmds().at(-1).name, '远程方案')
  assert.equal(cmds().at(-1).archived, false)
  await client.execute({ type: 'labReset' }, id)
  assert.equal(lastConfig.variables[0].value, null)
  await client.execute({ type: 'labEdit', id: varId, label: '远程办公许可' }, id)
  assert.equal(lastConfig.variables[0].label, '远程办公许可')
  await client.execute({ type: 'labRemove', id: varId }, id)
  assert.equal(lastConfig.variables, undefined)
})

// ---------- 收口批次（T5）：失败标记、授权卡、联网同意、记住原话 ----------
test('失败标记：每条没拿到回答的原话都留状态与重试；程序兜底算生成失败，前面改过的算旧回答作废', () => {
  const base = snapshot()
  const snap = {
    ...base,
    messages: [base.messages[0], { id: 'u2', version: 2, text: '手上存款大概 5 万' }, { id: 'u3', version: 1, text: '想先实习' }, { id: 'u4', version: 1, text: '年底前要定' }],
    answers: [...base.answers, { requestId: 'u4', runId: 'r4', source: 'program', reply: { name: 'answer', args: { text: '兜底' } } }],
  }
  const failures = new Map([['u3', { kind: 'restart', message: '服务重启打断了这一轮。' }]])
  const matter = snapshotToMatter(snap, 1, { failures })
  const retries = matter.messages.filter(m => m.retry)
  assert.equal(retries.length, 3, '三条未答原话都保留「重试本轮」')
  const kinds = Object.fromEntries(Object.entries(matter.p1Beta.failures).map(([id, f]) => [id, f.kind]))
  assert.deepEqual(kinds, { u2: 'edited', u3: 'restart', u4: 'model' })
  assert.ok(!matter.messages.some(m => m.text === '兜底'), '程序兜底不当成 AI 回答')
  const later = snapshotToMatter({ ...snap, answers: base.answers, messages: [...snap.messages.slice(0, 2), { id: 'u5', version: 1, text: '还在想' }] }, 2)
  assert.equal(later.p1Beta.failures.u5.kind, 'stale')
})

test('授权卡：最后一轮是 request_permission 时给出搜索词与平台；回答后不再提示', () => {
  const base = snapshot()
  const args = { purpose: 'search', reason: '要查学费', search: { queries: ['读研 学费'], sources: ['zhihu'] } }
  const snap = { ...base, answers: [...base.answers, { requestId: 'u2', runId: 'run-9', source: 'model', reply: { name: 'request_permission', args } }] }
  const matter = snapshotToMatter(snap, 1)
  assert.deepEqual(matter.p1Beta.permission, { requestId: 'u2', runId: 'run-9', args })
  assert.equal(snapshotToMatter(base, 1).p1Beta.permission, undefined)
})

function betaServer(replies = {}) {
  const calls = []
  let version = 2
  const snap = () => snapshot({ version, answers: [], messages: [{ id: 'u1', version: 1, text: '我偏好远程办公的岗位' }], memories: [], consentVersion: 1,
    rights: { excerpt: true, retain: true, recommend: true, cite: true, crossDomain: false } })
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  async function fetch(url, init = {}) {
    const path = String(url)
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ path, body })
    if (path === '/api/p1/access') return json(200, { mode: 'open', features: { memory: true, retrieval: true, taskMode: true, decisions: true } })
    if (path === '/api/p1/session') return new Response(null, { status: 204 })
    if (path === '/api/p1/matters') return json(200, { matters: [] })
    if (/^\/api\/p1\/matters\/[^/]+$/.test(path)) return json(200, snap())
    if (path.endsWith('/commands')) {
      version++
      const queue = replies[body.kind]
      return json(200, (Array.isArray(queue) ? queue.shift() : queue) ?? { version })
    }
    return json(404, { error: 'not_found' })
  }
  return { fetch, calls }
}

test('联网同意：带授权卡 runId 发 chat（searchApproval），文本固定，不复制用户原话', async () => {
  const server = betaServer({ chat: { source: 'model', reply: { name: 'answer', args: { text: '好的' } } } })
  const client = createP1AdapterClient({ fetch: server.fetch, newRequestId: () => 'q' + server.calls.length })
  await client.beta.approveSearch('m1', 'run-9')
  const chat = server.calls.find(c => c.body?.kind === 'chat')
  assert.equal(chat.body.searchApproval, 'run-9')
  assert.equal(chat.body.text, '同意，请搜索')
})

const modelReply = (requestId, text) => ({
  requestId, runId: 'run-' + requestId, source: 'model', citations: [], reply: { name: 'answer', args: { text, cites: [] } },
})

test('重试只替换点中的失败卡，在途、连续失败、成功和刷新均不把动作当成原话', async () => {
  const server = betaServer()
  const client = createP1AdapterClient({ fetch: server.fetch })
  const user = { id: 'u1', version: 1, text: RESEND_TEXT }
  const other = { id: 'u2', version: 1, text: '还有一条没回答' }
  const snap = snapshot({ messages: [user, other], answers: [], ledger: undefined })
  await client.beta.retryTurn('m1', user.id)
  const retry = server.calls.find(c => c.body?.kind === 'chat').body
  assert.equal(retry.text, RESEND_TEXT)
  assert.match(retry.requestId, /^[A-Za-z0-9_-]{1,64}$/)
  const pending = { ...retry, streamingText: '正在回答', startedAt: 0 }
  const live = snapshotToMatter(snap, 1, { pending })
  assert.equal(live.messages.at(-1).done, false)
  assert.equal(live.messages.at(-1).text, '正在回答')
  assert.deepEqual(live.messages.filter(m => m.role === 'user').map(m => m.id), [user.id, other.id])
  assert.deepEqual(Object.keys(live.p1Beta.failures), [other.id])
  snap.messages.push({ id: retry.requestId, text: retry.text, version: 1 })
  const failed = snapshotToMatter(snap, 2)
  assert.deepEqual(Object.keys(failed.p1Beta.failures), [other.id, retry.requestId])
  assert.deepEqual(failed.p1Recall.messages, [user, other])
  snap.answers.push(modelReply(retry.requestId, '重新生成的回答'))
  const reload = snapshotToMatter(structuredClone(snap), 3)
  assert.deepEqual(Object.keys(reload.p1Beta.failures), [other.id])
  assert.equal(reload.messages.filter(m => m.retry).length, 1)
  assert.equal(reload.messages.at(-1).text, '重新生成的回答')
  assert.deepEqual(reload.messages.filter(m => m.role === 'user').map(m => m.text), [user.text, other.text])
  assert.deepEqual(reload.p1Recall.messages, [user, other])
  assert.deepEqual(reload.dialogue.map(d => d.answer), [other.text])
  snap.messages[0] = { ...user, version: 2, text: '我改了原话' }
  snap.answers = []
  assert.equal(snapshotToMatter(snap, 4).p1Beta.failures[user.id].kind, 'edited')
})

test('联网同意只隐藏按钮请求，保留手打同文、授权回答和出处，刷新后不再申请', async () => {
  const server = betaServer()
  const client = createP1AdapterClient({ fetch: server.fetch })
  await client.beta.approveSearch('m1', 'run-perm')
  const approval = server.calls.find(c => c.body?.kind === 'chat').body
  const typed = { id: 'typed', text: approval.text, version: 1 }
  const permission = { ...modelReply(typed.id, ''), runId: 'run-perm', reply: { name: 'request_permission', args: { purpose: 'search', reason: '要查资料' } } }
  const snap = snapshot({ messages: [typed], answers: [permission], ledger: undefined })
  const live = snapshotToMatter(snap, 1, { pending: { ...approval, streamingText: '', startedAt: 0 } })
  assert.deepEqual(live.messages.map(m => m.role), ['user', 'ai', 'ai'])
  assert.equal(live.messages.at(-1).done, false)
  const result = { ...modelReply(approval.requestId, '已核实'), search: { requestId: approval.requestId, state: 'done', sources: [{ id: 's1' }] } }
  snap.messages.push({ id: approval.requestId, text: approval.text, version: 1 })
  snap.answers.push(result)
  const reloaded = snapshotToMatter(structuredClone(snap), 2)
  assert.equal(reloaded.p1Beta.permission, undefined)
  assert.deepEqual(reloaded.p1Recall.messages, [typed])
  assert.deepEqual(reloaded.p1Recall.answers, [permission, result])
  assert.deepEqual(reloaded.messages.map(m => m.text), [typed.text, '要查资料', '已核实'])
  assert.deepEqual(reloaded.dialogue, [])
})

test('记住原话：规则抽不出槽位时，用本人点选的整句作值重发一次；其他 NOOP 原样报给页面', async () => {
  const server = betaServer({ memory_save: [
    { action: 'NOOP', reason: 'select-exact-quote', ids: [] },
    { action: 'ADD', ids: ['f1'], consentVersion: 1 },
    { action: 'NOOP', reason: 'unauthorized', ids: [] },
  ] })
  const client = createP1AdapterClient({ fetch: server.fetch })
  const saved = await client.beta.saveMemory('m1', 'u1', '我偏好远程办公的岗位')
  assert.equal(saved.action, 'ADD')
  const saves = server.calls.filter(c => c.body?.kind === 'memory_save')
  assert.equal(saves[0].body.label, undefined)
  assert.deepEqual(saves[1].body.label, { subject: '本人', slot: '原话：我偏好远程办公的岗位', value: '我偏好远程办公的岗位', polarity: 'positive' })
  assert.ok(saves.every(s => s.body.expectedConsentVersion === 1 && s.body.sourceVersion === 1))
  await assert.rejects(client.beta.saveMemory('m1', 'u1', '我偏好远程办公的岗位'), /授权已变化/)
})
