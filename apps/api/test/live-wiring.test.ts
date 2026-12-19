import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { fakeModel } from '@prism/model/fake'
import { connect, migrate } from '@prism/db'
import { liveModel, liveQuote } from '../src/adapters/live-model.ts'
import type { Model } from '@prism/model'
import { maxActiveChats, providerConfig } from '../src/config.ts'
import { Admission } from '../src/isolation/admission.ts'
import { offlineModel } from '../src/decision/model.ts'
import { serve } from '../src/serve.ts'
import { startApi } from '../src/start.ts'
import { base, command, enter, http, pathFor } from '../testing/beta-http.ts'
import { rehearsal } from '../testing/isolation.ts'
import { seededUnderstandingModel } from '../testing/decisions.ts'
import { scenes } from '../testing/linked-decisions.ts'

test('providerConfig 与 maxActiveChats 校验：默认 fake，live 必须带密钥且不回显', () => {
  assert.deepEqual(providerConfig({}), { modelMode: 'fake' })
  assert.deepEqual(providerConfig({ MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' }), { modelMode: 'fake' })
  assert.deepEqual(providerConfig({ MODEL_MODE: 'live', DEEPSEEK_API_KEY: 'dummy-key' }), { modelMode: 'live' })
  assert.throws(() => providerConfig({ MODEL_MODE: 'live' }), /MODEL_MODE.*DEEPSEEK_API_KEY/)
  assert.throws(() => providerConfig({ MODEL_MODE: 'live', DEEPSEEK_API_KEY: '   ' }), /DEEPSEEK_API_KEY/)
  assert.throws(() => providerConfig({ DEEPSEEK_API_KEY: 'secret-val' }), (e: Error) =>
    e.message.includes('DEEPSEEK_API_KEY') && !e.message.includes('secret-val'))
  assert.throws(() => providerConfig({ MODEL_MODE: 'replay' }), /MODEL_MODE/)
  assert.throws(() => providerConfig({ ZHIHU_MODE: 'live' }), /ZHIHU_MODE/)
  assert.throws(() => providerConfig({ ZHIHU_ACCESS_SECRET: 'zh-secret' }), (e: Error) =>
    e.message.includes('ZHIHU_ACCESS_SECRET') && !e.message.includes('zh-secret'))

  assert.equal(maxActiveChats({}), undefined)
  assert.equal(maxActiveChats({ P2_MAX_ACTIVE_CHATS: '' }), undefined)
  assert.equal(maxActiveChats({ P2_MAX_ACTIVE_CHATS: '1' }), 1)
  assert.equal(maxActiveChats({ P2_MAX_ACTIVE_CHATS: '4' }), 4)
  for (const bad of ['0', '5', '-1', 'abc', '1.5']) {
    assert.throws(() => maxActiveChats({ P2_MAX_ACTIVE_CHATS: bad }), /P2_MAX_ACTIVE_CHATS/)
  }
})

test('liveQuote 按北京时间峰谷计价并在节假日与夜间切谷价', () => {
  // 2026-12-16 10:00 +08:00 (周三峰时)
  const peak = liveQuote(Date.parse('2026-12-16T02:00:00Z'))
  assert.deepEqual([peak.period, peak.miss, peak.hit, peak.output], ['peak', 200, 4, 800])
  // 2026-12-16 13:00 +08:00 (午休谷时)
  const noon = liveQuote(Date.parse('2026-12-16T05:00:00Z'))
  assert.deepEqual([noon.period, noon.miss, noon.hit, noon.output], ['offPeak', 100, 2, 400])
  // 2026-12-19 10:00 +08:00 (周六谷时)
  const weekend = liveQuote(Date.parse('2026-12-19T02:00:00Z'))
  assert.equal(weekend.period, 'offPeak')
  // 2026-10-01 10:00 +08:00 (国庆节假日谷时)
  const holiday = liveQuote(Date.parse('2026-10-01T02:00:00Z'))
  assert.equal(holiday.period, 'offPeak')
})

test('内测五条车道与嵌套 fork 的实际请求均关思考，派发前重新检查开关与授权', async t => {
  const requests: Record<string,unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    const frame = { id:'offline', choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
      usage:{prompt_tokens:2,prompt_cache_hit_tokens:0,completion_tokens:1,total_tokens:3} }
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
  })
  const previous = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'offline-test'
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previous
  })
  const signal = new AbortController().signal
  async function run(m: Model) {
    let last
    for await (const event of m.generate({system:'test',messages:[{role:'user',content:'test'}],
      tools:[],maxTokens:32,effort:'high',timeoutMs:1000}, signal)) last = event.type
    return last
  }
  for (const lane of ['body','side','guard','rewrite','task'] as const) {
    let checks = 0, disabled = false, revoked = false
    const m = liveModel({scope:{userId:'u',matterId:'m',topicRevision:1},lane,signal,runId:'r',
      profile:lane === 'task' ? {mode:'task',tier:'quick',funding:'team'} : {mode:'chat',funding:'team'}},
    {async beforeModel(ctx) {
      checks++
      assert.equal(ctx.lane,lane)
      if (revoked) throw Error('revoked')
    }}, () => disabled)
    const fork = m.fork!(), nested = fork.fork!(true)
    const before = requests.length
    for (const model of [m,fork,nested]) assert.equal(await run(model),'done')
    disabled = true
    await assert.rejects(run(fork), /stale_authority/)
    disabled = false
    revoked = true
    await assert.rejects(run(nested), /revoked/)
    assert.equal(checks,5)
    assert.equal(requests.length,before+3)
  }
  for (const req of requests) {
    assert.deepEqual(req.thinking,{type:'disabled'})
    assert.ok(!('reasoning_effort' in req))
  }
})

test('Admission 支持全局 maxActiveChats=1：第二个并发访客立返 429', () => {
  const gate = new Admission({ maxActiveChats: 1 })
  const releaseA = gate.command('visitor-a', '192.0.2.1', 'chat')!
  assert.equal(gate.activeChats, 1)
  assert.throws(() => gate.command('visitor-b', '192.0.2.2', 'chat'), { statusCode: 429, code: 'rate_limited' })
  // 非对话手动命令仍可放行
  assert.equal(gate.command('visitor-b', '192.0.2.2', 'edit'), undefined)
  releaseA()
  assert.equal(gate.activeChats, 0)
  const releaseB = gate.command('visitor-b', '192.0.2.2', 'chat')!
  assert.equal(gate.activeChats, 1)
  releaseB()
  assert.equal(gate.activeChats, 0)
})

test('MODEL_MODE=live 放行手动决策命令、阻断模型专家、注入模型并按 1 并发限流', async t => {
  const setup = await rehearsal()
  t.after(() => setup.close())
  const env = {
    ...setup.env,
    MODEL_MODE: 'live',
    DEEPSEEK_API_KEY: 'test-key-never-sent',
    ZHIHU_MODE: 'fake',
    FEATURE_DECISIONS: 'true',
    FEATURE_TASK_MODE: 'true',
    P2_MAX_ACTIVE_CHATS: '1',
  }
  let resolveEntered!: () => void
  let resolveRelease!: () => void
  const entered = new Promise<void>(r => { resolveEntered = r })
  const release = new Promise<void>(r => { resolveRelease = r })
  let heldOnce = false
  let holdChat = false
  const lanes: string[] = []
  const usage = () => ({ type: 'usage' as const, providerRequestId: randomUUID(), usage: { inputMissTokens: 50, inputHitTokens: 0, outputTokens: 15 } })
  const api = await startApi(env, 0, {
    decision: { expertModel: role => offlineModel(role, {}) },
    async beforeModel(ctx) {
      lanes.push(ctx.lane)
      if (ctx.lane === 'body' && holdChat && !heldOnce) {
        heldOnce = true
        resolveEntered()
        await release
      }
    },
    modelFor(ctx) {
      if (ctx.lane === 'side') return seededUnderstandingModel(true)
      if (ctx.lane === 'guard') {
        return fakeModel(Array.from({ length: 3 }, () => ({ events: [{ type: 'text_delta' as const, text: JSON.stringify({ s: [], q: { st: 0, sr: 'ok', rf: 0, rr: 'ok', ot: 1, na: 1, qr: 'ok' }, fq: null, ro: [] }) }, usage(), { type: 'done' as const, stopReason: 'stop' as const }] })))
      }
      // 本人已经答过预选的缺口时会换题再问一次，同一条车道可能连续调用。
      return fakeModel(Array.from({ length: 3 }, () => ({ events: [{ type: 'tool_call' as const, index: 0, callId: randomUUID(), name: 'ask_user', argsJson: JSON.stringify({ target: 'g1', segments: [], question: '你最看重哪一点？' }) }, usage(), { type: 'done' as const, stopReason: 'tool_calls' as const }] })))
    },
  })
  t.after(() => api.close())

  // 健康检查报告 live，排空接口仅允许回环直接访问
  const health = await (await fetch(api.origin + '/api/health')).json()
  assert.deepEqual(health, { status: 'ok', database: 'ready', providers: 'live' })
  assert.equal((await fetch(api.origin + '/api/internal/drain', { headers: { 'x-forwarded-for': '192.0.2.9' } })).status, 404)

  const guestA = await enter(api.origin, setup.tokens[0], '2001:db8::101')
  const guestB = await enter(api.origin, setup.tokens[1], '2001:db8::102')

  // 手动决策命令与 AI 专家 decision_run 在 MODEL_MODE=live 且 FEATURE_TASK_MODE=true 下均可贯通
  const decId = randomUUID()
  const decPath = pathFor(decId)
  const { text, config } = scenes[0]
  const initRes = await http(api.origin, decPath + '/commands', { ...guestA, body: command('decision_init', 0, { text, config }) })
  assert.equal(initRes.status, 200, initRes.body?.error)
  const latestId=randomUUID()
  const seeded=await http(api.origin,decPath+'/commands',{...guestA,body:command('chat',1,{requestId:latestId,text:'我只有七周。担心导师反馈不及时。'})})
  assert.equal(seeded.status,200,seeded.body?.error)
  const snap = await http(api.origin, decPath, guestA)
  assert.equal(snap.status, 200)
  assert.ok(snap.body.progress.understanding>=60 && snap.body.progress.ready)
  const configured=await http(api.origin,decPath+'/commands',{...guestA,body:command('decision_configure',snap.body.version,{config:{...config,basis:{messageId:latestId,version:1}}})})
  assert.equal(configured.status,200,configured.body?.error)
  assert.equal(snap.body.extensions.decision.enabled, true)
  const runRes = await http(api.origin, decPath + '/commands', {
    ...guestA,
    body: command('decision_run', configured.body.version, { purpose: 'profile', tier: 'quick', funding: 'team', approvedCostLimit: 200_000 }),
  })
  assert.equal(runRes.status, 200, runRes.body?.error)
  assert.equal(runRes.body.status, 'done')
  const afterProfile = await http(api.origin, decPath, guestA)
  assert.equal(afterProfile.body.extensions.decision.board.layers.length, 5)
  // 1 并发：guestA 对话在途时，guestB 的对话收到 429，/api/internal/drain 报告 activeChats=1
  holdChat=true
  const chatA = http(api.origin, pathFor(randomUUID()) + '/commands', {
    ...guestA,
    body: command('chat', 0, { text: '先读研还是先工作？' }),
  })
  await entered
  const drainBusy = await (await fetch(api.origin + '/api/internal/drain')).json()
  assert.equal(drainBusy.activeChats, 1)

  const chatB = await http(api.origin, pathFor(randomUUID()) + '/commands', {
    ...guestB,
    body: command('chat', 0, { text: '去上海还是留在杭州？' }),
  })
  assert.equal(chatB.status, 429)
  assert.equal(chatB.body.error, 'rate_limited')

  resolveRelease()
  const resultA = await chatA
  assert.equal(resultA.status, 200, resultA.body?.error)
  assert.ok(lanes.includes('body'))
  const drainIdle = await (await fetch(api.origin + '/api/internal/drain')).json()
  assert.equal(drainIdle.activeChats, 0)
  assert.equal(drainIdle.inflight, 0)
  // verify base constant used
  assert.equal(base, '/api/p1')
})

test('serve.ts 生产入口按 P1_API_PORT 启动并可优雅停机', async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrate(db)
  const port = 18790 + Math.floor(Math.random() * 500)
  const server = await serve({ ...process.env, P1_API_PORT: String(port), MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' })
  t.after(() => server.stop())
  const res = await fetch(`http://127.0.0.1:${port}/api/health`)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { status: 'ok', database: 'ready', providers: 'fake' })
  await server.stop()
})
