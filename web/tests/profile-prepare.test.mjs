// 剖面准备：账本里的倾向（含未关联路线 id 的倾向原文）、理由和准备卡上补的一两句，整理成 decision_configure 后
// 用后端同一份命令校验（parseDecision）和门槛（gate）复核：补齐后 ready，缺一项就仍不 ready（不放宽门槛）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

const store = new Map()
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null, get length() { return store.size },
  key: index => [...store.keys()][index] ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key),
}
const { createP1AdapterClient } = await import('../src/api/p1Adapter.ts')
const { profileDraft, profileConfig, matchRoute } = await import('../src/api/p1Profile.ts')
const { parseDecision, gate } = await import('../../packages/capabilities/decision/src/index.ts')

const messages = [
  { id: 'u1', version: 1, text: '孩子明年上小学，要不要从北京搬回老家石家庄？' },
  { id: 'u2', version: 1, text: '现在就是两个选择：留在北京想办法上学，还是明年回石家庄。' },
  { id: 'u3', version: 1, text: '我目前更倾向回石家庄，主要是怕孩子在北京上学太折腾。' },
]
// 真实模型实测时的账本形态：倾向只记成原文（没关联路线 id），理由也没归到路线。
const ledger = {
  routes: [
    { id: 'aaaa1111', label: '留在北京想办法上学', status: 'confirmed', lean: false },
    { id: 'bbbb2222', label: '明年回石家庄', status: 'confirmed', lean: false },
  ],
  facts: [{ id: 'f-lean', slot: 'lean', text: '从北京搬回老家石家庄', status: 'confirmed' }],
  reasons: [{ id: 'rs-1', text: '怕孩子在北京上学太折腾', status: 'confirmed' }],
  conditions: [], corrections: [], refusals: [], candidates: [], gaps: [], messageHistory: {},
}

function server(snapshot) {
  const calls = []
  let version = snapshot.version
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  async function fetch(url, init = {}) {
    const path = String(url)
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ path, body })
    if (path === '/api/p1/access') return json(200, { mode: 'open', features: { memory: true, retrieval: true, taskMode: true, decisions: true } })
    if (path === '/api/p1/session') return new Response(null, { status: 204 })
    if (path === '/api/p1/matters') return json(200, { matters: [] })
    if (/^\/api\/p1\/matters\/[^/]+$/.test(path)) return json(200, { ...snapshot, version })
    if (path.endsWith('/commands')) { version++; return json(200, { version }) }
    return json(404, { error: 'not_found' })
  }
  return { fetch, calls }
}
const snap = { matterId: 'm1', topic: 1, version: 5, messages, answers: [], ledger, extensions: { decision: { enabled: true, config: null, values: [], corrections: [], scenarios: [], result: [], versions: [] } } }
const scope = { userId: 'u', matterId: 'm1', topicRevision: 1 }
const latest = { id: 'u3', version: 1 }

test('倾向原文按路线名对上；否定句和说不清的不猜', () => {
  const shop = [{ id: 'go', label: '扩店' }, { id: 'stay', label: '暂不扩店' }]
  assert.equal(matchRoute('我更倾向扩店', shop), 'go')
  assert.equal(matchRoute('我倾向暂不扩店', shop), 'stay')
  assert.equal(matchRoute('我不想扩店', [shop[0], { id: 'x', label: '转做线上' }]), undefined)
  assert.equal(matchRoute('从北京搬回老家石家庄', ledger.routes), 'bbbb2222')
  assert.equal(matchRoute('都可以', ledger.routes), undefined)
  const draft = profileDraft(ledger, null)
  assert.equal(draft.lean, null)
  assert.deepEqual(draft.leanHint, { text: '从北京搬回老家石家庄', routeId: 'bbbb2222' })
  assert.deepEqual(draft.needs, { lean: true, reasons: ['aaaa1111', 'bbbb2222'], assumption: true, condition: true })
  assert.deepEqual(draft.looseReasons.map(r => r.text), ['怕孩子在北京上学太折腾'])
})

test('准备卡补齐倾向、两句理由、前提和一个条件后：通过后端命令校验，门槛 ready', async () => {
  const s = server(snap)
  const client = createP1AdapterClient({ fetch: s.fetch })
  await client.beta.prepareProfile('m1', {
    lean: 'bbbb2222', assumption: '爸妈身体还能帮忙接送',
    reasons: { aaaa1111: '北京教育资源好', bbbb2222: '怕孩子在北京上学太折腾' },
    condition: '孩子能在北京正常入学',
  })
  const body = s.calls.find(c => c.body?.kind === 'decision_configure').body
  const parsed = parseDecision(body)
  assert.equal(parsed.config.lean, 'bbbb2222')
  assert.equal(parsed.config.reasons.length, 2)
  const condition = parsed.config.conditions.find(c => c.label === '孩子能在北京正常入学')
  // 条件关联到倾向路线的理由。
  assert.deepEqual(condition.reasonIds, parsed.config.reasons.filter(r => r.routeId === 'bbbb2222').map(r => r.id))
  const g = gate(scope, parsed.config, latest)
  assert.equal(g.ready, true, JSON.stringify(g))
  assert.ok(g.progress >= 60)
})

test('缺一项就仍不 ready：不填条件时 gate 报 variables，不填倾向时报 lean', async () => {
  const silent = { ...snap, ledger: { ...ledger, facts: [] } }
  for (const [input, code, from] of [
    [{ lean: 'bbbb2222', reasons: { aaaa1111: '教育资源好', bbbb2222: '不折腾' } }, 'variables', snap],
    [{ assumption: '爸妈能帮忙', reasons: { aaaa1111: '教育资源好', bbbb2222: '不折腾' }, condition: '能正常入学' }, 'lean', silent],
  ]) {
    const s = server(from)
    const client = createP1AdapterClient({ fetch: s.fetch })
    await client.beta.prepareProfile('m1', input)
    const body = parseDecision(s.calls.find(c => c.body?.kind === 'decision_configure').body)
    const g = gate(scope, body.config, latest)
    assert.equal(g.ready, false)
    assert.ok([...g.blockers, ...g.missing].includes(code), JSON.stringify(g))
  }
})

test('账本已关联路线的倾向、理由与条件直接带入，不必再问；上次整理过的理由不丢', () => {
  const linked = {
    ...ledger,
    facts: [{ id: 'f-lean', slot: 'lean', text: '明年回石家庄', status: 'confirmed', routeId: 'bbbb2222' }],
    reasons: [
      { id: 'rs-1', text: '怕孩子在北京上学太折腾', routeId: 'bbbb2222', status: 'confirmed' },
      { id: 'rs-2', text: '北京教育资源好', routeId: 'aaaa1111', status: 'pending' },
    ],
    conditions: [{ id: 'cd-1', name: '能否拿到北京学籍', values: ['能', '不能'], routes: ['aaaa1111'], status: 'confirmed' }],
  }
  const prev = { routes: [{ id: 'aaaa1111', label: '留在北京想办法上学', accepted: true }, { id: 'bbbb2222', label: '明年回石家庄', accepted: true }],
    lean: null, reasons: [{ id: 'old', routeId: 'aaaa1111', text: '工作机会多' }], assumption: '收入够用', conditions: [] }
  const draft = profileDraft(linked, prev)
  assert.equal(draft.lean, 'bbbb2222')
  assert.deepEqual(draft.needs, { lean: false, reasons: [], assumption: false, condition: false })
  assert.deepEqual(draft.reasons.map(r => r.text), ['工作机会多', '怕孩子在北京上学太折腾', '北京教育资源好'])
  const config = profileConfig(draft, {}, () => 'n1')
  assert.deepEqual(config.conditions[0].reasonIds, ['old', 'rs-2'])
  const g = gate(scope, { ...config, routes: config.routes.map(({ lean: _l, ...r }) => r), basis: { messageId: 'u3', version: 1 } }, latest)
  assert.equal(g.ready, true, JSON.stringify(g))
})

test('只靠对话原话就能凑出最小结构：缺前提和另一条路线的理由也能生成；完全没有理由时不能', async () => {
  const { profileEnough } = await import('../src/api/p1Profile.ts')
  const { profileReady } = await import('../../packages/capabilities/decision/src/index.ts')
  const said = { ...ledger, facts: [...ledger.facts, { id: 'f-limit', slot: 'limit', text: '家庭年收入会降到20万', status: 'confirmed' }] }
  const s = server({ ...snap, ledger: said })
  await createP1AdapterClient({ fetch: s.fetch }).beta.prepareProfile('m1', {})
  const { config } = parseDecision(s.calls.find(c => c.body?.kind === 'decision_configure').body)
  assert.deepEqual(config.reasons.map(r => [r.routeId, r.text]), [['bbbb2222', '怕孩子在北京上学太折腾']])
  assert.equal(config.conditions[0].label, '家庭年收入会降到20万')
  // 本人说过更倾向哪条，就按原话记下，不再写成「待补充」。
  assert.equal(config.lean, 'bbbb2222')
  assert.equal(profileReady(config, gate(scope, config, latest), true), true)
  assert.equal(profileEnough(profileConfig(profileDraft({ ...said, reasons: [] }, null), {}, () => 'n')), false)
})

test('剖面条件优先用本人说过的前提和没把握的事，最多补到三个；换了说法才重复', () => {
  const said = [{ key: 'assumptions', quotes: ['我爱人也能在石家庄找到合适的工作'] }, { key: 'unknowns', quotes: ['入学政策我也没弄清楚'] }]
  const base = { ...ledger, facts: [...ledger.facts, { id: 'f-limit', slot: 'limit', text: '年收入45万', status: 'confirmed' }, { id: 'f-d', slot: 'deadline', text: '明年三月', status: 'confirmed' }] }
  let n = 0
  const draft = profileDraft(base, null, said), config = profileConfig(draft, {}, () => 'n' + n++)
  assert.equal(config.assumption, '我爱人也能在石家庄找到合适的工作')
  assert.deepEqual(config.conditions.map(c => c.label), ['我爱人也能在石家庄找到合适的工作', '入学政策我也没弄清楚', '年收入45万'])
  const again = profileConfig(profileDraft(base, { ...config, routes: config.routes }, said), {}, () => 'n' + n++)
  assert.equal(again.conditions.length, 3)
})

test('同一件事的两种说法只补成一个条件', () => {
  const said = [{ key: 'assumptions', quotes: ['公司别总加班', '前提是公司别总加班'] }]
  const config = profileConfig(profileDraft(ledger, null, said), {}, () => 'n' + Math.random())
  assert.deepEqual(config.conditions.map(c => c.label), ['公司别总加班'])
})

test('要去问的打算和已经发生的经历不当成可变条件；只剩它们时才用来兜底', () => {
  const said = [{ key: 'assumptions', quotes: ['花店开了三年', '招得到会做咖啡的兼职'] }, { key: 'unknowns', quotes: ['这两点都要先问清楚', '不知道房东是否同意续租'] }]
  const config = profileConfig(profileDraft(ledger, null, said), {}, () => 'n' + Math.random())
  assert.deepEqual(config.conditions.map(c => c.label), ['招得到会做咖啡的兼职', '不知道房东是否同意续租'])
  const only = profileConfig(profileDraft(ledger, null, [{ key: 'assumptions', quotes: ['花店开了三年'] }]), {}, () => 'n')
  assert.deepEqual(only.conditions.map(c => c.label), ['花店开了三年'])
})
