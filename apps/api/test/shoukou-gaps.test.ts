import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql } from 'kysely'
import { connect, migrateDecision, searchLedger } from '@prism/db'
import { fakeProvider } from '@prism/search-mcp'
import { checkAnswerClaims } from '../src/adapters/claim-check.ts'
import { staleYear } from '../src/adapters/search.ts'
import { startApi } from '../src/start.ts'
import { barrier, first, fixture, scripted } from '../testing/wiring.ts'

test('材料列表返回文件名或开头 30 字摘要、字数与加入时间，删除后清理元数据', async t => {
  const { send, snapshot, server } = await fixture(t)
  const pastedText = '这是一段超过三十个字的粘贴材料内容，用于验证列表摘要会被准确截断在三十字以内并统计字数。'
  const pasted = await send({ kind: 'material_add', requestId: 'mat-paste', expectedVersion: 0, text: pastedText })
  // 粘贴回执保持 {id,version}（决策调研直接引用它），元数据看快照列表。
  assert.deepEqual(pasted, { id: 'mat-paste', version: 1 })

  const mdContent = '# 方案对比\n年薪与通勤记录'
  const uploaded = await send({
    kind: 'material_add',
    requestId: 'mat-file',
    expectedVersion: 0,
    filename: 'offers.md',
    contentBase64: Buffer.from(mdContent, 'utf8').toString('base64'),
  })
  assert.equal(uploaded.filename, 'offers.md')
  assert.equal(uploaded.chars, Array.from(mdContent).length)

  const snap = await snapshot()
  assert.equal(snap.materials.length, 2)
  const itemPaste = snap.materials.find((m: { id: string }) => m.id === 'mat-paste')
  const itemFile = snap.materials.find((m: { id: string }) => m.id === 'mat-file')
  assert.equal(itemPaste.filename, undefined)
  assert.equal(Array.from(itemPaste.excerpt).length, 30)
  assert.equal(itemPaste.chars, Array.from(pastedText).length)
  assert.ok(itemPaste.createdAt > 0)
  assert.equal(itemFile.filename, 'offers.md')
  assert.equal(itemFile.chars, Array.from(mdContent).length)
  assert.ok(itemFile.createdAt > 0)

  await send({ kind: 'material_delete', id: 'mat-file', expectedVersion: 0 })
  const metaRows = (await sql`select * from material_meta where source_id='mat-file'`.execute(server.db)).rows
  assert.equal(metaRows.length, 0)
})

test('记住自由文本原话：规则抽不出槽位时直接接受整句，撤权与删除生效', async t => {
  const { send, snapshot } = await fixture(t)
  const sentence = '我在上海工作三年，想考虑回成都发展，但担心薪资落差太大。'
  await send({ ...first, requestId: 'm-free', text: sentence })
  const rights = { excerpt: true, retain: true, recommend: true, cite: true, crossDomain: false }
  await send({ kind: 'memory_grant', expectedVersion: 1, expectedConsentVersion: 0, rights })
  const saved = await send({
    kind: 'memory_save',
    expectedVersion: 1,
    expectedConsentVersion: 1,
    messageId: 'm-free',
    sourceVersion: 1,
    quote: sentence,
    shared: true,
  })
  assert.equal(saved.action, 'ADD')
  const snap = await snapshot()
  assert.equal(snap.memories.length, 1)
  assert.equal(snap.memories[0].slot, '原话')
  assert.equal(snap.memories[0].exactSpan.quote, sentence)

  await send({ kind: 'memory_delete', expectedVersion: 1, expectedConsentVersion: 1, id: saved.ids[0], range: 'all' })
  assert.equal((await snapshot()).memories.length, 0)
})

test('P2_MAX_ACTIVE_CHATS=1：单用户串行开第二个事项不 429，真并发时仍按限额拒', async t => {
  const gate = barrier()
  const entered = barrier()
  let blockFirst = false
  const env = {
    ...process.env,
    FEATURE_MEMORY_CHAT: 'true',
    FEATURE_RETRIEVAL_CHAT: 'true',
    FEATURE_TASK_MODE: 'true',
    P2_MAX_ACTIVE_CHATS: '1',
  }
  const server = await startApi(env, 0, {
    async beforeModel({ lane }) {
      if (blockFirst && lane === 'body') {
        blockFirst = false
        entered.open()
        await gate.wait
      }
    },
  })
  t.after(server.close)
  const base = server.origin + '/api/p1'
  const sessRes = await fetch(base + '/session', { method: 'POST' })
  assert.equal(sessRes.status, 204)
  const cookie = sessRes.headers.get('set-cookie')!.split(';')[0]
  const post = (matterId: string, body: object) =>
    fetch(`${base}/matters/${matterId}/commands`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: randomUUID(), topic: 1, ...body }),
    })

  // 串行：事项 1 对话结束后，名额立即释放，事项 2 对话成功（200）
  const m1 = randomUUID()
  const m2 = randomUUID()
  const r1 = await post(m1, { kind: 'chat', expectedVersion: 0, text: '方案一和方案二怎么选？' })
  assert.equal(r1.status, 200)
  assert.equal(server.status().activeChats, 0)

  const r2 = await post(m2, { kind: 'chat', expectedVersion: 0, text: '第二个事项：读研还是工作？' })
  assert.equal(r2.status, 200)
  assert.equal(server.status().activeChats, 0)

  // 真并发：事项 1 在途时，事项 2 并发请求应返回 429
  blockFirst = true
  const inflight = post(m1, { kind: 'chat', expectedVersion: 1, text: '继续分析方案一。' })
  await entered.wait
  const concurrent = await post(m2, { kind: 'chat', expectedVersion: 1, text: '并发发第二事项。' })
  assert.equal(concurrent.status, 429)
  gate.open()
  assert.equal((await inflight).status, 200)
  assert.equal(server.status().activeChats, 0)
})

test('主张核查：多引用回答中条件句不误伤无关句子，两数差值不判 contradicted', () => {
  const citations = [
    {
      kind: 'source' as const,
      id: 's1',
      originId: 'mat1',
      version: 1,
      start: 0,
      end: 26,
      quote: '如果选择方案甲，首年年薪62万元，方案乙年薪48万元。',
    },
    {
      kind: 'source' as const,
      id: 's2',
      originId: 'mat1',
      version: 1,
      start: 27,
      end: 42,
      quote: '方案乙通勤时间35分钟。',
    },
  ]
  const text = '方案甲与方案乙年薪相差14万元。方案乙通勤时间35分钟。综合来看，两个方案各有取舍。'
  const summary = checkAnswerClaims(text, citations)
  assert.notEqual(summary.verdict, 'contradicted')
  assert.equal(summary.claims.some(c => c.verdict === 'contradicted'), false)
})

test('决策调研在 FEATURE_WEB_SEARCH=true 且配置搜索源时复用 T3 真实搜索账本', async t => {
  const calls: string[] = []
  const records = [
    { sourceId: 'live1', url: 'https://news.example.com/guide', title: '申请时间公告', snippet: '申请时间以2026年官方通知为准。', siteName: '政务网' },
  ]
  const prev = process.env.FEATURE_WEB_SEARCH
  const prevDec = process.env.FEATURE_DECISIONS
  process.env.FEATURE_WEB_SEARCH = 'true'
  process.env.FEATURE_DECISIONS = 'true'
  const mdb = connect()
  try { await migrateDecision(mdb) } finally { await mdb.destroy() }
  t.after(() => {
    process.env.FEATURE_WEB_SEARCH = prev
    process.env.FEATURE_DECISIONS = prevDec
  })
  const f = await fixture(t, {
    decision: {
      webSearch: {
        providers: () => [
          fakeProvider({
            provider: 'deepseek',
            records,
            respond: async out => {
              if ('query' in out.args) calls.push(`${out.args.query}|${out.args.site}`)
              return 'ok' as const
            },
          }),
        ],
      },
    },
  })
  const init = await f.send({
    kind: 'decision_init',
    expectedVersion: 0,
    text: '是否提交申请？',
    config: {
      routes: [
        { id: 'r1', label: '立即申请', accepted: true },
        { id: 'r2', label: '延后申请', accepted: true },
      ],
      lean: 'r1',
      reasons: [{ id: 're1', routeId: 'r1', text: '赶上本批次时间窗口' }],
      assumption: '本批次名额充足',
      conditions: [{ id: 'c1', label: '时间窗口', options: ['赶得上', '赶不上'], reasonIds: ['re1'] }],
    },
  })
  assert.equal(init.version, 1)
  const run = await f.send({
    kind: 'decision_run',
    expectedVersion: 1,
    purpose: 'research',
    tier: 'quick',
    funding: 'team',
    approvedCostLimit: 200_000,
    research: { query: '申请时间', materials: [], sites: ['alpha.example'], approved: true },
  })
  assert.equal(run.status, 'done')
  assert.ok(calls.length >= 1, '应通过 search.ts 通道发起搜索')
  const owner = (await sql<{ o: string }>`select owner_id o from matter where matter_id=${f.matterId}`.execute(f.server.db)).rows[0].o
  const reqs = (await sql`select * from search_request where owner_id=${owner} and matter_id=${f.matterId}`.execute(f.server.db)).rows
  assert.equal(reqs.length, 1, '决策调研应记入同一 search_request 账本')
  const ledger = await searchLedger(f.server.db).get(owner, 'dec_' + run.runId.slice(0, 56))
  assert.equal(ledger?.state, 'done')
})

test('搜索词偏旧年份：早于今年且本人没提过的年份不出授权卡、不外发；本人提过的年份照常', async t => {
  const now = Date.UTC(2026, 11, 19)
  assert.equal(staleYear(['2024年 公积金 新政'], now, ['公积金新政']), '2024')
  assert.equal(staleYear(['2023 考研 分数线'], now, ['我2023年考过一次']), undefined)
  assert.equal(staleYear(['2026 考研 分数线', '考研 报录比'], now, []), undefined)
  assert.equal(staleYear(['电话 13020241234'], now, []), undefined)

  const prev = process.env.FEATURE_WEB_SEARCH
  process.env.FEATURE_WEB_SEARCH = 'true'
  t.after(() => { process.env.FEATURE_WEB_SEARCH = prev })
  const calls: string[] = []
  const year = new Date(Date.now() + 8 * 3_600_000).getUTCFullYear()
  let queries = [`${year - 2}年 博物馆周六`]
  const f = await fixture(t, {
    modelFor: ({ lane }) => lane === 'body' ? scripted(() => ({ name: 'request_permission', args: { request: {
      purpose: 'search', reason: '是否同意联网搜索这些词？', search: { queries, platforms: ['web'] } } } })) : undefined,
    webSearch: { providers: () => [fakeProvider({ provider: 'deepseek', records: [], respond: async () => { calls.push('x'); return 'ok' as const } })], now: () => Date.now() },
  })
  const stale = await f.send(first)
  assert.notEqual(stale.reply.name, 'request_permission')
  assert.equal(calls.length, 0)
  queries = [`${year}年 博物馆周六`]
  const fresh = await f.send({ ...first, requestId: 'fresh', expectedVersion: 1, text: '帮我查一下博物馆周六开不开' })
  assert.equal(fresh.reply.name, 'request_permission')
  assert.deepEqual(fresh.reply.args.search.queries, queries)
  assert.equal(calls.length, 0)
})

test('整轮主张核查汇总：任一句冲突才冲突；全为偏好/支持不判依据不足；有未核实事实句才依据不足', () => {
  const quote = '方案乙通勤时间35分钟。'
  const src = [{ id: 's2', version: 1, quote, start: 0, end: quote.length }]
  const mixed = checkAnswerClaims('方案乙通勤时间35分钟。综合来看，两个方案各有取舍。', src)
  assert.deepEqual(mixed.claims.map(c => c.verdict), ['supported', 'preference'])
  assert.equal(mixed.verdict, 'supported')
  assert.equal(checkAnswerClaims('建议先列预算。综合来看，两个方案各有取舍。', []).verdict, 'preference')
  assert.equal(checkAnswerClaims('方案乙通勤时间35分钟。公司明年起提供住房补贴。', src).verdict, 'insufficient')
  assert.equal(checkAnswerClaims('方案乙通勤时间50分钟。综合来看，两个方案各有取舍。', src).verdict, 'contradicted')
})
