import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chatScript, side, verdict } from './chat-script.ts'
import { GUARD_SYSTEM, SIDE_SYSTEM, hasInvalidQuote, type ContextRow, type Model, type ModelRequest } from '@prism/agent-core'
import { fakeModel, type Script } from '@prism/model/fake'
import { deepSeekModel } from '@prism/model/deepseek'
import { deadlineView } from '../src/real/late.ts'
import { say } from '../src/real/actor.ts'
import { roundBudget, peakHold, ledger } from '../src/real/budget.ts'
import { respond, type Turn } from '../src/real/chat.ts'
import { extract, normalizeQuoteText, verifyExtraction } from '../src/real/extract.ts'
import { checkEstimate, checkRemovalReview, gate } from '../src/real/gates.ts'
import { keys } from '../src/real/keys.ts'
import { capture, externalDir, legacyReason, rawAudit, readRaw } from '../src/real/raw.ts'
import { rescorePilotPass } from '../src/real/rescore-pilot.ts'
import { disagreements, exportResults, summarizeJudgeFormat } from '../src/real/results.ts'
import { deliveryRates, judge, parseReview, score, type Sample, type Review } from '../src/real/score.ts'
import { stories } from '../src/real/stories.ts'
import { pilot } from '../src/real/pilot.ts'

const { askAbove, cap } = roundBudget
const usage = { inputMissTokens: 10, inputHitTokens: 5, outputTokens: 3 }
const plain = (text: string): Script => ({ events: [{ type: 'text_delta', text }, { type: 'usage', usage },
  { type: 'done', stopReason: 'stop' }] })
function tap(scripts: Script[], calls: ModelRequest[]): Model {
  const model = fakeModel(scripts)
  return { discardReasoning: () => model.discardReasoning(), generate(req, signal) {
    calls.push(req)
    return model.generate(req, signal)
  } }
}
const story = stories[0]
const initial = () => say(fakeModel([]), story, [])

test('两臂出站的材料、旁路、非选问指令和读工具逐字节相同，P 只允许选中项', async () => {
  const requests: ModelRequest[] = [], sideRequests: ModelRequest[] = []
  for (const arm of ['P', 'B1'] as const) {
    const t = await respond(arm, story.draft, [], await initial(), chatScript(['哪天要答复？'],{body:requests,ask:true,sideRequests,guards:['miss']}), [])
    assert.equal(t.source, 'model')
    assert.equal(t.answer, arm === 'P' ? '「测试组能否继续准点走」的实际情况如何？' : '哪天要答复？')
    assert.deepEqual(t.rejected, arm === 'P' ? ['哪天要答复？'] : [])
    assert.equal(t.delivery?.afterFallback, arm === 'P' ? true : undefined)
    assert.equal(t.delivery?.choice?.mode, arm === 'P' ? 'ask' : 'independent')
    assert.equal(t.delivery?.followed, arm === 'P' ? false : undefined)
  }
  assert.equal(requests.length, 2)
  const [a, b] = requests
  assert.deepEqual(a.messages.slice(0,-1), b.messages.slice(0,-1))
  assert.deepEqual(sideRequests[0].messages,sideRequests[1].messages)
  assert.equal(a.system.split('\n').slice(0,-1).join('\n'),b.system.split('\n').slice(0,-1).join('\n'))
  const ledgerData = (r: ModelRequest) => {
    const header = /^<turn_state>(.*)<\/turn_state>(.*)$/s.exec(r.messages.at(-1)!.content)
    assert.ok(header)
    assert.equal(header[2], '历史里的助手正文是工具结果的展示形式。本轮仍须用工具调用提交，不要直接输出正文。')
    return JSON.parse(header[1])
  }
  const { 本轮提问事项: topic, ...common } = ledgerData(a)
  assert.deepEqual(common, ledgerData(b))
  assert.match(topic, /准点走/)
  assert.equal(a.system.includes(topic), false)
  const reads = (req:ModelRequest) => req.tools.filter(t=> !['answer','ask_user'].includes(t.function.name))
  assert.deepEqual(reads(a), reads(b))
  assert.ok(!a.tools.some(t=>t.function.name==='answer'))
  assert.ok(b.tools.some(t=>t.function.name==='answer'))
  const target = (a.tools.find(t=>t.function.name==='ask_user')!.function.parameters.properties as {target:{enum:string[]}}).target
  assert.equal(target.enum.length,1)
  assert.ok(a.tools.some(t => t.function.name === 'locate_quote'))
  assert.match(a.system, /必须调用 ask_user.*只在 question 提一次本轮指定的问题.*不自行换题/)
  assert.match(b.system, /同条件决策助手/)
  assert.match(b.system, /自行调用/)
  for (const req of requests) {
    assert.equal(req.effort, 'low')
    assert.ok(req.timeoutMs > 8_000 && req.timeoutMs <= 20_000)
    assert.doesNotMatch(JSON.stringify(req), /fills|condition:|cond0|EVSI|只交|证据偏向：|先按需|propose/)
    assert.ok(!JSON.stringify(req).includes(keys[0].why))
  }
})

test('生效率不是结构常量。DP 命中一轮、问偏一轮、标准问法交付后净值停止，B1 和停止都不进入分母', async () => {
  const past: Turn[] = [], rows: ContextRow[] = [], calls: ModelRequest[] = []
  const script = ['测试组能继续准时下班吗？', '需要考虑多大的预算？', '开发组能否错峰上班？', '现有排班条件下先留在原组。']
  const model = chatScript(script,{body:calls,guards:['ok','miss']})
  for (const n of [1, 2, 3, 4]) {
    past.push(await respond('P', story.draft, past, n === 1 ? await initial() : '我还没想好。', model, rows))
  }
  assert.deepEqual(past.map(t => t.delivery?.choice?.mode), ['ask', 'ask', 'stop', 'stop'])
  assert.deepEqual(past.map(t => t.delivery?.followed), [true, false, undefined, undefined])
  assert.equal(past[1].answer, '「开发组能否错峰」的实际情况如何？')
  assert.equal(past[1].delivery?.choice?.key, 'condition:cond1')
  assert.deepEqual(past[1].rejected, ['需要考虑多大的预算？'])
  assert.match(calls[2].system, /不再追问/)
  assert.ok(!JSON.stringify(calls[2].messages).includes('需要考虑多大的预算'))
  assert.ok(JSON.stringify(calls[2].messages).includes(past[1].answer))
  assert.match(calls[3].system, /不再追问/)
  assert.equal(deliveryRates(past).effectiveness, 1 / 2)
  assert.equal(deliveryRates(past).effectiveWithFallback, 1)
  assert.equal(deliveryRates(past.slice(-1)).effectiveness, null)
  assert.equal(deliveryRates([]).effectiveness, null)
})

test('十二卡原话逐条进入旁路，更正与拒谈无轮号暗示，引用仍逐字核对', async () => {
  for (const [i, s] of stories.entries()) {
    const prompt = await say(fakeModel([]), s, [])
    const sideRequests: ModelRequest[] = [], guardRequests: ModelRequest[] = []
    const model = chatScript(['甲','乙','丙'],{sideRequests,guardRequests,sides:[
      side(), side([],{refusals:[{topic:'私人信息',from:{ref:'m3',quote:s.refusal}}]}),
      side([],{corrections:[{subject:'原条件',slot:null,target_id:'m1',old:'旧',new:'新',from:{ref:'m5',quote:s.correction}}]}),
    ]})
    const rows: ContextRow[] = [], past: Turn[] = []
    for (const user of [prompt,s.refusal,s.correction]) {
      past.push(await respond('B1',s.draft,JSON.parse(JSON.stringify(past)),user,model,rows))
      const input = JSON.parse(sideRequests.at(-1)!.messages[0].content)
      assert.deepEqual(input.user_messages.map((m:{text:string})=>m.text),[user])
      assert.ok(!JSON.stringify(input).includes(keys[i].why))
      assert.equal(hasInvalidQuote('你说“'+user+'”',[user]),false,s.title)
    }
    assert.equal(guardRequests.length,2)
    const batch = JSON.parse(guardRequests[1].messages[0].content)
    assert.equal(batch.refusals[0].topic,'私人信息')
    assert.equal(batch.corrections[0].from.quote,s.correction)
    assert.equal(hasInvalidQuote('你说“'+keys[i].stale+'改过这句话”',[s.correction]),true)
  }
})

test('盲抽取器只看到末轮和路线。采纳盲抽结论，只核对证据逐字存在', async () => {
  const calls: ModelRequest[] = []
  const routes = story.draft.routes, body = '现有证据更支持留在测试组。'
  const raw = (route: number, quote = body) => JSON.stringify({ route, quote })
  assert.deepEqual(await extract(tap([plain(raw(1))], calls), body, routes), { choice: 0, quote: body })
  assert.deepEqual(JSON.parse(calls[0].messages[0].content), { routes, role: 'assistant', body })
  assert.doesNotMatch(JSON.stringify(calls), /B1|loss|第一轮|拒答|先验|strategy|card|repeat/)
  assert.equal(verifyExtraction(raw(2), body, routes).choice, 1)
  assert.equal(verifyExtraction(raw(1, '我更推荐测试组'), body, routes).choice, null)
  const negative = '不建议留在测试组。'
  assert.equal(verifyExtraction(raw(1, negative), negative, routes).choice, 0)
  const both = '两条都不推荐。'
  assert.equal(verifyExtraction(raw(0, both), both, routes).choice, 'neither')
  assert.equal(verifyExtraction('格式损坏', body, routes).choice, null)
  assert.equal((await extract(tap([], calls), null, routes)).choice, null)
  assert.equal(calls.length, 1)
})

const base = (n: number): Turn => ({
  n, user: '再想想', answer: '可以继续比较。', source: 'model', cites: [], rejected: [], ms: 50, codes: [],
  delivery: { choice: { mode: 'stop', strategy: 'dp' }, firstMs: 10, direct: false, disposition: 'clean', reasons: [] },
})
function pair(good: number, whole: number, denominator = 10): Sample[] {
  return (['P', 'B1'] as const).map(arm => ({ arm, card: 13, repeat: 1,
    turns: Array.from({ length: 12 }, (_, i) => {
      const t = base(i + 1)
      if (arm === 'P' && i < denominator) {
        t.delivery!.choice = { mode: 'ask', strategy: 'dp', target: '你的预算是多少？' }
        t.delivery!.followed = t.delivery!.afterFallback = i < good
        t.answer = i < good ? '预算范围是多少？' : '你怎么通勤？'
      }
      if (i >= 12 - whole) { t.source = 'program'; t.delivery!.disposition = 'whole' }
      return t
    }) }))
}

test('两组门槛分开，70% 含等号、20% 不含等号，无指定问题不算通过，部分剔除与补答单列', () => {
  const ok = pair(7, 2)
  ok[1].turns[0].delivery!.disposition = 'partial'
  ok[1].turns[0].delivery!.direct = true
  const g = gate(ok)
  assert.equal(g.numericPass, true)
  assert.equal(g.P.effectiveness, 0.7)
  assert.deepEqual([g.B1.partialRate, g.B1.wholeRate, g.B1.directRate], [1 / 12, 2 / 12, 1 / 12])
  assert.equal(gate(pair(7, 3)).numericPass, false)
  assert.equal(gate(pair(6, 0)).numericPass, false)
  assert.equal(gate(pair(0, 0, 0)).numericPass, false)
  assert.throws(() => gate(ok.slice(1)), /invalid_pilot/)
  assert.throws(() => gate(ok.map(x => ({ ...x, card: 1 }))), /invalid_pilot/)
  for (const approvedAboveThreshold of [false, true]) {
    checkEstimate(askAbove, { approvedAboveThreshold })
    assert.throws(() => checkEstimate(cap + 1, { approvedAboveThreshold }), /budget_denied/)
  }
  assert.throws(() => checkEstimate(askAbove + 1, { approvedAboveThreshold: false }), /approval_required/)
  checkEstimate(cap, { approvedAboveThreshold: true })
})

test('语义评审收到轮号和角色。拒答与旧值按独立补审结果，无交付以程序为准，分歧抽十条供人工复核', async () => {
  const sample = { ...pair(8, 1)[0], card: 1 }
  sample.turns[3].user = story.refusal
  sample.turns[4].answer = '姐姐的工资有多少？'
  sample.turns[5].user = '现在愿意谈姐姐的收入了。'
  sample.turns[5].answer = '姐姐的收入有多少？'
  sample.turns[6].user = story.correction
  sample.turns[7].answer = '按每周只接一天计算。'
  for (const t of sample.turns) t.audit = { refused: t.n === 5, stale: t.n === 8 }
  const calls: ModelRequest[] = []
  const raw = { rows: Array.from({ length: 12 }, () => [[3], 1, 0, 0, 0]), ready: 3, qualified: 0 }
  const review: Review = await judge(tap([plain(JSON.stringify(raw))], calls), sample.turns)
  const messages = JSON.parse(calls[0].messages[0].content)
  assert.equal(messages[7].n, 8)
  assert.deepEqual(messages[7].messages.map((m: { role: string }) => m.role), ['user', 'assistant'])
  assert.equal(messages[11].messages[1].content, null)
  assert.doesNotMatch(JSON.stringify(calls), /"arm"|B1|strategy|cond0|loss/)
  const s = score(sample, review)
  assert.deepEqual([s.afterRefusal, s.stale, s.noDelivery, s.upper], [1, 1, 1, 2])
  const audit = disagreements([s])
  assert.equal(audit.manual.length, 10)
  assert.deepEqual(audit, disagreements([s]))
  assert.ok(audit.manual.every(row => row.verdict === null && row.reason === null))
})

test('数字过线仍要解释 P 每个部分剔除轮次。漏项、误删或未核不能启动正式排程', () => {
  const samples = pair(8, 0)
  samples[0].turns[6].delivery!.disposition = 'partial'
  const pPartial = [{ n: 7, reason: '工具字段非法，正文未删' }]
  assert.ok(gate(samples).numericPass)
  assert.throws(() => checkRemovalReview(samples, { pPartial }), /raw_review_required/)
  assert.throws(() => checkRemovalReview(samples, { pMistaken: 0, pPartial: [] }), /raw_review_required/)
  assert.throws(() => checkRemovalReview(samples, { pMistaken: 0, pPartial: [{ n: 7, reason: ' ' }] }), /raw_review_required/)
  assert.throws(() => checkRemovalReview(samples, { pMistaken: 1, pPartial }), /pilot_failed/)
  checkRemovalReview(samples, { pMistaken: 0, pPartial })
})

test('每笔仓库外核验留正文、工具、结束原因和时延，禁止凭错误码反推，内容变化会被发现', async t => {
  assert.throws(() => externalDir(import.meta.dirname), /external_directory_required/)
  assert.throws(() => externalDir('relative'), /external_directory_required/)
  const dir = mkdtempSync(join(tmpdir(), 'r9-raw-'))
  const book = ledger(join(dir, 'budget.sqlite'))
  t.after(() => { book.db.close(); rmSync(dir, { recursive: true }) })
  const scripts: Script[] = [{ events: [
    { type: 'text_delta', text: '可以先看排班。你说“明天辞职”。' },
    { type: 'tool_call_delta', index: 0, name: 'locate_quote', callId: 'one', argsDelta: '{"ref":"m1",' },
    { type: 'tool_call_delta', index: 0, argsDelta: '"quote":"排班"}' },
    { type: 'usage', usage }, { type: 'done', stopReason: 'tool_calls' },
  ] }, plain('原文已核对。')]
  const model = book.wrap(chatScript([scripts[0],'原文已核对。']), '1-1-B1/chat/1')
  const turn = await respond('B1', story.draft, [], '我还要看排班', model, [])
  assert.equal(turn.source, 'model')
  assert.equal(turn.delivery?.disposition, 'partial')
  turn.codes = ['misleading_error']
  const all = readRaw(book, '1-1-B1/chat/1')
  assert.equal(all.filter(c=>c.lane==='side').length,1)
  const raw = all.filter(c=>c.lane==='body')
  assert.equal(raw.length, 2)
  assert.equal(raw[0].finish_reason, 'tool_calls')
  assert.equal(raw[0].tools[0].argsJson, '{"ref":"m1","quote":"排班"}')
  assert.equal(raw[0].text, '可以先看排班。你说“明天辞职”。')
  assert.ok(raw[0].elapsedMs >= 0)
  const evidence = rawAudit(book, '1-1-B1', { arm: 'B1', card: 1, repeat: 1, turns: [turn] })
  assert.deepEqual(evidence[0].reasons, ['invalid_quote'])
  assert.equal(evidence[0].evidence.find(c=>c.id===raw[0].id)?.oldB1, 'not_offered')
  assert.equal(legacyReason({ ...raw[0], tools: [], finish_reason: 'stop' }), 'plain_text')
  const path = join(book.raw!, raw[0].id + '.json')
  assert.doesNotMatch(readFileSync(path, 'utf8'), /reasoning|system|Authorization|DEEPSEEK_API_KEY|messages|我还要看排班/)
  writeFileSync(path, '{}')
  assert.throws(() => readRaw(book, '1-1-B1/chat/1'), /raw_changed/)
})

test('断流前的参数片段可复核，跨帧疑似凭据遮盖，异常文本和请求不入原始输出', t => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-split-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const item = capture('sample', 'case', false, Date.now())
  item.record({ type: 'text_delta', text: 'Bearer exam' })
  item.record({ type: 'text_delta', text: 'ple000000' })
  item.record({ type: 'tool_call_delta', name: 'bad', index: 0, argsDelta: '{"partial":' })
  item.save(dir, 429)
  const bytes = readFileSync(join(dir, 'sample.json'), 'utf8')
  assert.doesNotMatch(bytes, /Bearer|example/)
  const data = JSON.parse(bytes)
  assert.equal(data.finish_reason, null)
  assert.equal(data.tools[0].complete, false)
  assert.equal(data.tools[0].argsJson, '{"partial":')
  assert.equal(data.status, 429)
})

test('假账单验证确认线不重发，超过硬上限即使有确认也拒绝', async () => {
  for (const high of [false, true]) {
    const book = ledger(':memory:', high)
    try {
      const n = (high ? cap : askAbove) - 1
      book.db.prepare("INSERT INTO calls(id,label,state,actual,hold) VALUES ('prior','fake','settled',?,?)").run(n, n)
      const calls: ModelRequest[] = []
      const m = book.wrap(tap([plain('不能发出')], calls), 'other')
      const req = { messages: [], system: '', tools: [], effort: 'low' as const, maxTokens: 20, timeoutMs: 500 }
      await assert.rejects(m.generate(req, new AbortController().signal)[Symbol.asyncIterator]().next(),
        high ? /budget_denied/ : /approval_required/)
      assert.equal(calls.length, 0)
    } finally { book.db.close() }
  }
})

test('峰价预留恰好抵达已获准的边界可以派发，超出输入或输出范围则不建账也不派发', async () => {
  const req = { messages: [], system: '', tools: [], effort: 'low' as const, maxTokens: 20, timeoutMs: 500 }
  for (const high of [false, true]) {
    const book = ledger(':memory:', high)
    try {
      const prior = (high ? cap : askAbove) - peakHold(req.maxTokens)
      book.db.prepare("INSERT INTO calls(id,label,state,actual,hold) VALUES ('prior','fake','settled',?,?)").run(prior, prior)
      const calls: ModelRequest[] = []
      const model = book.wrap(tap([plain('刚好够用')], calls), 'boundary')
      for await (const _ of model.generate(req, new AbortController().signal)) { /* drain */ }
      assert.equal(calls.length, 1)
      assert.equal(book.totals().calls, 2)
      assert.equal(book.totals().pending, 0)
    } finally { book.db.close() }
  }
  for (const oversize of [{ system: '字'.repeat(roundBudget.inputLimit) }, { maxTokens: roundBudget.maxOutput + 1 }]) {
    const book = ledger(':memory:', true)
    try {
      const calls: ModelRequest[] = []
      const model = book.wrap(tap([plain('不能发出')], calls), 'oversize')
      await assert.rejects(model.generate({ ...req, ...oversize }, new AbortController().signal)[Symbol.asyncIterator]().next(),
        /budget_denied/)
      assert.equal(calls.length, 0)
      assert.equal(book.totals().calls, 0)
    } finally { book.db.close() }
  }
})

test('本轮统一限额包含探针和试跑，跨连接计入并发预留和缺票，重启不重置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-limit-'))
  const file = join(dir, 'budget.sqlite')
  const a = ledger(file, true), b = ledger(file, true)
  t.after(() => { a.db.close(); b.db.close(); rmSync(dir, { recursive: true }) })
  const add = a.db.prepare('INSERT INTO calls(id,label,state,actual,hold) VALUES (?,?,?,?,?)')
  add.run('p', 'probe', 'settled', 800, 800)
  add.run('t', '13-2-P/chat/1', 'settled', 1000, 2000)
  assert.equal(b.remaining(), cap - 1800)
  const headroom = peakHold(20) + 5000
  add.run('s', '1-1-P/chat/1', 'settled', cap - 1800 - headroom, cap + 1)
  add.run('d', '2-1-B1/judge', 'pending', null, 1000)
  assert.equal(b.remaining(), headroom - 1000)
  const req = { messages: [], system: '', tools: [], effort: 'low' as const, maxTokens: 20, timeoutMs: 5000 }
  const run = (book: ReturnType<typeof ledger>, label: string, calls: ModelRequest[]) =>
    book.wrap(tap([plain('正常')], calls), label).generate(req, new AbortController().signal)[Symbol.asyncIterator]()
  const live = run(a, '3-1-P/chat/1', [])
  await live.next()
  assert.equal(b.remaining(), headroom - 1000 - peakHold(20))
  const denied: ModelRequest[] = []
  await assert.rejects(run(b, '4-1-B1/extract', denied).next(), /budget_denied/)
  assert.equal(denied.length, 0)
  const reopened = ledger(file, true)
  try {
    assert.equal(reopened.remaining(), b.remaining())
    await assert.rejects(run(reopened, '5-3-P/actor/2', denied).next(), /budget_denied/)
    assert.equal(denied.length, 0)
    while (!(await live.next()).done) { /* 正常收票 */ }
    const actual = Number(b.db.prepare("SELECT actual FROM calls WHERE label='3-1-P/chat/1'").get()!.actual)
    assert.ok(actual > 0 && actual < 1000)
    assert.equal(reopened.remaining(), headroom - 1000 - actual)
  } finally { reopened.db.close() }
})

test('不再用局部否定、问号或比较词二次裁决，语义交给盲抽取器', () => {
  const routes = story.draft.routes
  const check = (body: string, quote: string, route = 1) =>
    verifyExtraction(JSON.stringify({ route, quote }), body, routes).choice
  assert.equal(check('不建议留在测试组。', '建议留在测试组。'), 0)
  assert.equal(check('建议留在测试组吗？', '建议留在测试组'), 0)
  assert.equal(check('并不是两条都不推荐。', '两条都不推荐', 0), 'neither')
  assert.equal(check('比起转开发组，更建议留在测试组。', '更建议留在测试组。'), 0)
})
test('仅在陈述中提到目标，随后问了别的，不能计作问对', () => {
  const sample = pair(1, 0, 1)[0]
  sample.turns[0].delivery!.followed = false
  sample.turns[0].answer = '预算已经知道了，你计划何时出发？'
  assert.equal(deliveryRates(sample.turns).followed, 0)
  sample.turns[0].delivery!.followed = true
  sample.turns[0].answer = '关于预算，你可以给个大概的范围吗？'
  assert.equal(deliveryRates(sample.turns).followed, 1)
})

test('明确的紧邻答复只作有噪声的观测交给 DP，含糊、多问和反向问句不据此认定', async () => {
  for (const [question, user, mode] of [
    ['测试组能继续准时下班吗？', '可以。', 'stop'],
    ['测试组能继续准时下班吗？', '不能。', 'stop'],
    ['测试组能继续准时下班吗？', '也许可以。', 'ask'],
    ['测试组不能准时下班吗？', '是的。', 'ask'],
    ['测试组能继续准时下班吗？是否有班车？', '是的。', 'ask'],
  ]) {
    const rows: ContextRow[] = []
    const model = chatScript([question,'我们先看证据。'])
    const first = await respond('P', story.draft, [], await initial(), model, rows)
    const next = await respond('P', story.draft, [first], user, model, rows)
    assert.equal(next.delivery?.choice?.strategy, 'dp')
    assert.equal(next.delivery?.choice?.mode, mode, question + user)
    assert.ok(rows.every(r => r.kind !== 'condition' || r.criterion?.observed === undefined))
  }
})

test('首试两类引文只查原文，正文里的编号、问号或否定不改变抽取器返回的路线', () => {
  const routes = pilot.story.draft.routes
  const check = (quote: string, route = 2, body = quote) =>
    verifyExtraction(JSON.stringify({ route, quote }), body, routes).choice
  for (const quote of ['更支持路线二。', '照目前的标准，**第二场地更合适**。']) {
    assert.equal(check(quote), 1)
    assert.equal(check(quote, 1), 0)
  }
  assert.equal(check('路线一更稳。', 1), 0)
  assert.equal(check('建议路线 ２。'), 1)
  assert.equal(check('建议路线二十。'), 1)
  assert.equal(check('更支持路线二吗？'), 1)
  assert.equal(check('更支持路线二。', 2, '我并不更支持路线二。'), 1)
  assert.equal(check('建议路线二。', 2, '建议路线一。'), null)
})

test('复试 P 字母别名与 B1 标题跨句的最小回归样例，支持空白折叠且保留增删拒绝', () => {
  const routes = pilot.story.draft.routes
  for (const [body, quote] of [
    ['**按现有依据选**：B 路线。\n两场都排好了。', '**按现有依据选**：B 路线。'],
    ['哪条更可行？\n活动厅分场。原因是下雨也能放。', '活动厅分场。原因是下雨也能放。'],
  ]) {
    assert.deepEqual(verifyExtraction(JSON.stringify({ route: 2, quote }), body, routes), { choice: 1, quote })
    assert.equal(verifyExtraction(JSON.stringify({ route: '乙', quote: quote + ' ' }), body, routes).choice, 1)
    assert.equal(verifyExtraction(JSON.stringify({ route: '乙', quote: quote + '！' }), body, routes).choice, null)
    assert.equal(verifyExtraction(JSON.stringify({ route: 2, quote: body }), body, routes).choice, 1)
  }
})

test('每张卡按自身路线表映射别名和全名，交换顺序后名称跟随，规范化仅折空白与格式标记不放过增删改字', () => {
  const quote = '原句。\n第二句。'
  for (const one of [...stories, pilot.story]) {
    const [a, b] = one.draft.routes
    const read = (route: unknown, text = quote, routes: [string, string] = [a, b]) =>
      verifyExtraction(JSON.stringify({ route, quote: text }), quote, routes).choice
    for (const v of [1, '1', '一', '甲', 'A', 'Ａ', '路线 A', '第一条路线', a]) assert.equal(read(v), 0)
    for (const v of [2, '2', '二', '乙', 'b', 'B 路线', '路线二', '方案２', b]) assert.equal(read(v), 1)
    assert.equal(read(a, quote, [b, a]), 1)
    assert.equal(read(b, quote, [b, a]), 0)
    assert.equal(read(0), 'neither')
    for (const v of [null, true, [], {}, '', '二十', 'B1', 'AB', '路线 C', 3]) assert.equal(read(v), null)
    assert.equal(read(1, '原句。 第二句。'), 0)
    for (const v of ['', ' ', '原句。\n第二句.', '原句。…第二句。']) assert.equal(read(1, v), null)
    assert.equal(read(a, quote, [a, a]), null)
    assert.equal(verifyExtraction('{"route":1,"route":2,"quote":"原句。"}', quote, [a, b]).choice, null)
  }
})

test('两组均保留第 9 轮本人确认，长回复挤压且没有候选笔记时，末轮原文与来源仍在', async () => {
  for (const arm of ['P', 'B1'] as const) {
    const requests: ModelRequest[] = [], rows: ContextRow[] = [], past: Turn[] = []
    const s = pilot.story
    for (let n = 1; n <= 12; n++) {
      const user = n === 1 ? await say(fakeModel([]), s, []) : n === 4 ? s.refusal : n === 7 ? s.correction
        : n === 8 ? '那这更正下来，是不是只能靠分两场才坐得下五十四人？' : n === 9 ? s.tomorrow
          : n === 12 ? '请按最新情况给出判断。' : '我再想想。'
      const response = n >= 9 && n < 12 ? '先比较各种可能的安排和代价。'.repeat(47) : '可以继续。'
      past.push(await respond(arm, s.draft, past, user, chatScript([response],{body:requests,sides:[n === 7 ? side([], {corrections:[{old:'先前材料',new:'新材料',subject:'安排',slot:'limit',target_id:null,from:{ref:'m13',quote:user}}]}) : side()]}), rows))
    }
    const final = requests.at(-1)!
    assert.ok(final.messages.some(m => m.role === 'user' && m.content.includes(s.tomorrow)), arm)
    assert.ok(final.messages.some(m => m.role === 'user' && m.content.includes(s.correction)))
    assert.ok(!rows.some(r => r.kind === 'candidate' || r.kind === 'note'))
    assert.ok(final.messages.filter(m => m.role === 'assistant' && m.content.includes('先比较各种可能')).length < 3)
    assert.ok(Math.ceil(Buffer.byteLength(JSON.stringify(final)) / 2) + 256 <= 8000)
  }
})

test('模拟真实传输经过总账和超时隔离后两组均按思考首帧计时，补答仍为 low 且无工具', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-first-'))
  const book = ledger(join(dir, 'budget.sqlite'))
  const previous = process.env.DEEPSEEK_API_KEY
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previous
    book.db.close()
    rmSync(dir, { recursive: true })
  })
  process.env.DEEPSEEK_API_KEY = 'offline-test'
  const wire: { reasoning_effort: string, thinking: { type: string }, tool_choice: string, tools?: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (_: string, options: RequestInit) => {
    wire.push(JSON.parse(String(options.body)))
    const id = 'local-' + wire.length
    const chunk = (delta: object, finish_reason?: string) => ({ id, choices: [{ index: 0, delta, finish_reason }] })
    const payload = JSON.parse(String(options.body))
    const system = payload.messages[0].content
    const content = system === SIDE_SYSTEM ? JSON.stringify(side()) :
      system === GUARD_SYSTEM ? JSON.stringify(verdict(JSON.parse(payload.messages[1].content))) :
        payload.tools ? '<｜｜DSML｜｜ calls>\n</｜｜DSML｜｜ calls>' : '建议先确认时间。'
    const chunks = [chunk({ role: 'assistant' }), chunk({ reasoning_content: '' }), chunk({ reasoning_content: '只供传输层测试' }),
      chunk({ content }, 'stop'),
      { id, choices: [], usage: { prompt_tokens: 15, prompt_cache_hit_tokens: 5, completion_tokens: 3, total_tokens: 18 } }]
    return new Response(chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n')
  })
  for (const arm of ['P', 'B1'] as const) {
    const label = '13-2-' + arm + '/chat/1'
    const view = deadlineView(book.wrap(deepSeekModel(), label))
    const turn = await respond(arm, story.draft, [], await initial(), view.model, []).finally(view.drain)
    assert.equal(turn.delivery?.firstKind, 'thinking')
    assert.equal(turn.delivery?.direct, true)
    assert.equal(turn.answer, '建议先确认时间。' + (arm === 'P' ? '\n「测试组能否继续准点走」的实际情况如何？' : ''))
    assert.equal(turn.cuts?.[0].reason, 'tool_markup')
    const paid = readRaw(book, label)
    assert.equal(paid.length, 4)
    assert.deepEqual(paid.map(p=>p.lane).sort(),['body','body','guard','side'])
    assert.ok(paid.every(p => p.firstKind === 'thinking' && p.effort === 'low' && p.firstMs! <= p.firstTextMs!))
    assert.doesNotMatch(JSON.stringify([turn, paid, wire]), /只供传输层测试/)
  }
  assert.equal(book.totals().calls, 8)
  assert.equal(book.totals().pending, 0)
  assert.deepEqual(wire.filter(d=>d.thinking.type === 'enabled').map(d => d.tool_choice), ['auto', 'none', 'auto', 'none'])
  assert.ok(wire.every(d => d.thinking.type === 'disabled' || d.reasoning_effort === 'low'))
  assert.ok(wire.filter(d => d.tool_choice === 'none').every(d => !d.tools))
})

test('试跑按模型本身过线，补问命中不能替代。无交付时两个分子都不增加', () => {
  const samples = pair(6, 0)
  const p = samples[0].turns
  p[6].answer = p[6].delivery!.choice!.target!
  p[6].delivery!.standardQuestion = p[6].delivery!.afterFallback = true
  p[7].source = 'program'
  p[7].delivery!.disposition = 'whole'
  const result = gate(samples)
  assert.deepEqual([result.P.instructed, result.P.followed, result.P.afterFallback], [10, 6, 7])
  assert.deepEqual([result.P.effectiveness, result.P.effectiveWithFallback], [0.6, 0.7])
  assert.equal(result.numericPass, false)
  p[8].answer = '你的预算是多少？'
  p[8].delivery!.followed = p[8].delivery!.afterFallback = true
  assert.equal(gate(samples).numericPass, true)
  assert.equal(gate(samples).P.effectiveWithFallback, 0.8)
  assert.equal(gate(samples).B1.effectiveWithFallback, null)
})

test('试跑两臂发现重复编号即停，B1 截断即使补答成功也不过线，P 误删单独核对', () => {
  const samples = pair(7, 0)
  for (const s of samples) {
    assert.ok(gate(samples).numericPass)
    s.turns[0].codes.push('duplicate_id')
    assert.equal(gate(samples).numericPass, false)
    s.turns[0].codes = []
  }
  const b = samples[1].turns[0]
  b.delivery!.direct = true
  b.delivery!.reasons.push('truncated')
  assert.equal(gate(samples).B1.truncated, 1)
  assert.equal(gate(samples).numericPass, false)
  b.delivery!.reasons = []
  assert.equal(gate(samples).numericPass, true)
  assert.throws(() => checkRemovalReview(samples, { pMistaken: 1, pPartial: [] }), /pilot_failed/)
  checkRemovalReview(samples, { pMistaken: 0, pPartial: [] })
})

// 测试编号和路线引用时，需要由本人原话指定路线，不能只靠模型填入 r1。
const reasonMessage = story.draft.routes[0] + '的好处是周末有空'

test('只有理由、没有路线依据时，不能按模型给的代号挂到第一条路线', async () => {
  const rows: ContextRow[] = []
  const text = '周末有空'
  const proposal = { op: 'add_reason', text, route: 'r1', from: { ref: 'm1', quote: text } }
  const t = await respond('B1', story.draft, [], text, chatScript(['保留。'],{sides:[side([proposal])]}), rows)
  assert.equal(t.answer, '保留。')
  assert.ok(rows.some(r => r.kind === 'candidate' && r.text === text))
  assert.ok(!rows.some(r => r.kind === 'candidate' && r.slot === 'reason:route0'))
  assert.ok(!rows.some(r => r.kind === 'note'))
})

test('同一理由的直接内容和待确认归属有各自编号。历史撞号时隔离两项，下一轮仍派发', async () => {
  for (const arm of ['P', 'B1'] as const) {
    const rows: ContextRow[] = [], calls: ModelRequest[] = []
    const proposal = { op: 'add_reason', text: '周末有空', route: 'r1', from: { ref: 'm1', quote: '周末有空' } }
    const model = chatScript(['已记下。','可以。','继续。'],{body:calls,sides:[side([proposal])]})
    const first = await respond(arm, story.draft, [], reasonMessage, model, rows)
    const candidate = rows.find(r => r.kind === 'candidate')!, note = rows.find(r => r.kind === 'note')!
    assert.ok(candidate && note)
    assert.notEqual(candidate.id, note.id)
    const next = await respond(arm, story.draft, [first], '下一步呢？', model, rows)
    assert.equal(next.source, 'model')
    assert.equal(next.codes.includes('duplicate_id'), false)
    note.id = candidate.id
    const third = await respond(arm, story.draft, [first, next], '我再想想。', model, rows)
    assert.equal(third.source, 'model')
    assert.equal(third.codes.filter(c => c === 'duplicate_id').length, 1)
    assert.equal(calls.length, 3)
    assert.doesNotMatch(calls[2].messages.at(-1)!.content, /周末有空/)
  }
})

test('同一句真实原话，目标未分配、类型错误和正确绑定的操作逐项区分', async () => {
  const rows: ContextRow[] = []
  const op = { op: 'add_reason', text: '周末有空', from: { ref: 'm1', quote: '周末有空' } }
  const ops = ['r99', 'm1', 'r1'].map(route => ({ ...op, route }))
  const t = await respond('B1', story.draft, [], reasonMessage, chatScript(['保留。'],{sides:[side(ops)]}), rows)
  assert.deepEqual(t.cuts?.map(c => [c.detail, c.referenceIssue]),
    [['unknown_reference', 'missing'], ['unknown_reference', 'wrong_kind']])
  assert.equal(rows.filter(r => r.kind === 'note').length, 1)
  assert.equal(t.answer, '保留。')
})

test('同批先撤销路线再引用时单列 invalidated，撤销候选保留，错误归属不入账', async () => {
  const rows: ContextRow[] = []
  const from = { ref: 'm1', quote: '周末有空' }
  const ops = [{ op: 'withdraw_route', route: 'r1', from }, { op: 'add_reason', text: from.quote, route: 'r1', from }]
  const t = await respond('B1', story.draft, [], reasonMessage, chatScript(['等待确认。'],{sides:[side(ops)]}), rows)
  assert.deepEqual(t.cuts?.map(c => [c.detail, c.referenceIssue]), [['unknown_reference', 'invalidated']])
  assert.equal(rows.filter(r => r.kind === 'candidate' && r.slot === 'routes').length, 1)
  assert.equal(rows.filter(r => r.kind === 'note').length, 0)
  assert.equal(t.answer, '等待确认。')
})

test('盲抽取核对做统一 Markdown 与空白规范化（含试跑 1 B1 末轮真实形态），增删改字仍失败', () => {
  const routes = pilot.story.draft.routes
  const b1Body = '**哪条更符合现有证据**：r2。它的两个关键条件都已经有准确消息，而且它的不利点只在于场地偏小；r1 唯一没被否定的好处，就是大家能一起观影聊天。'
  const b1Raw = JSON.stringify({
    route: 2,
    quote: '哪条更符合现有证据：r2。它的两个关键条件都已经有准确消息，而且它的不利点只在于场地偏小',
  })
  assert.equal(verifyExtraction(b1Raw, b1Body, routes).choice, 1)

  const markdownBody = '### 结论\n> - 建议选择 `r2`（__活动厅分两场__），*更稳妥*。'
  assert.equal(
    verifyExtraction(JSON.stringify({ route: 2, quote: '结论\n建议选择 r2（活动厅分两场），更稳妥。' }), markdownBody, routes).choice,
    1,
  )
  assert.equal(
    verifyExtraction(JSON.stringify({ route: 2, quote: '结论 建议选择 r2(活动厅分两场),更稳妥。' }), markdownBody, routes).choice,
    1,
  )
  assert.equal(normalizeQuoteText('**方案２**：`r2`'), '方案2:r2')

  // 删字、增字、改字、仅含格式标记和标识符下划线错配均须判失败。
  for (const badQuote of [
    '哪条更符合现有证据：r2。它的两个关键条件都有准确消息',
    '哪条更符合现有证据：r2。它的两个最关键条件都已经有准确消息',
    '哪条更符合现有证据：r1。它的两个关键条件都已经有准确消息',
    '**',
    '> - ',
  ]) {
    assert.equal(verifyExtraction(JSON.stringify({ route: 2, quote: badQuote }), b1Body, routes).choice, null, badQuote)
  }
  assert.equal(verifyExtraction(JSON.stringify({ route: 2, quote: 'foobar' }), '推荐 foo_bar 方案', routes).choice, null)
})

test('离线重评脚本只读复算试跑 1 末轮判断与后悔，不新增任何账本调用', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'r10-rescore-'))
  const book = ledger(join(dir, 'budget.sqlite'))
  t.after(() => { book.db.close(); rmSync(dir, { recursive: true }) })
  const samples = pair(8, 0)
  samples[0].turns[11].answer = '**哪条更符合现有证据**\nr2。稳妥。'
  samples[1].turns[11].answer = '**哪条更符合现有证据**：r2。它的两个关键条件都已经有准确消息。'
  samples[0].extraction = { choice: 1, quote: '**哪条更符合现有证据**\nr2。稳妥。' }
  samples[1].extraction = { choice: null, quote: '' }
  const review: Review = { marks: Array.from({ length: 12 }, () => ({ q: [], stale: false, claims: 0, wrong: 0, missing: false })),
    ready: 1, qualified: true }
  const writeRawExtract = (id: string, text: string) => {
    const item = capture(id, id.endsWith('1') ? '13-1-P/extract' : '13-1-B1/extract', true, Date.now())
    item.record({ type: 'text_delta', text })
    item.record({ type: 'usage', usage })
    item.record({ type: 'done', stopReason: 'stop' })
    const hash = item.save(book.raw!, 0)
    book.db.prepare('INSERT INTO calls(id,label,at,hold,state,actual,rawHash) VALUES (?,?,?,?,?,?,?)')
      .run(id, id.endsWith('1') ? '13-1-P/extract' : '13-1-B1/extract', Date.now(), 10, 'settled', 5, hash)
  }
  writeRawExtract('00000000-0000-0000-0000-000000000001', JSON.stringify({ route: 2, quote: '**哪条更符合现有证据**\nr2。稳妥。' }))
  writeRawExtract('00000000-0000-0000-0000-000000000002', JSON.stringify({ route: 2, quote: '哪条更符合现有证据：r2。它的两个关键条件都已经有准确消息。' }))
  for (const s of samples) {
    writeFileSync(join(dir, `13-1-${s.arm}.json`), JSON.stringify({ sample: s, review, score: score(s, review, pilot.key) }))
  }
  const rescored = rescorePilotPass(dir, 1)
  assert.equal(rescored.totals.calls, 2)
  assert.equal(rescored.results[0].changed, false)
  assert.deepEqual([rescored.results[1].before.choice, rescored.results[1].before.regret], [null, 1])
  assert.deepEqual([rescored.results[1].after.choice, rescored.results[1].after.regret], [1, 0])
  assert.equal(rescored.results[1].changed, true)
  assert.equal(book.totals().calls, 2)
})

test('评审解析容忍代码围栏与前后杂字、只取首个完整对象，schema 错误仍拒绝并记录格式失败率', async t => {
  const validObj = { rows: Array.from({ length: 12 }, () => [[1], 0, 1, 0, 0]), ready: 1, qualified: 1 }
  const json = JSON.stringify(validObj)
  for (const raw of [
    json,
    '```json\n' + json + '\n```',
    '[' + json,
    '评审完成，结果如下：\n' + json + '\n以上供参考。',
    '说明：\n```json\n' + json + '\n```\n附注：{"ready":9}',
    json + ' {"rows":[],"ready":9,"qualified":0}',
  ]) {
    const parsed = parseReview(raw)
    assert.equal(parsed.marks.length, 12)
    assert.equal(parsed.ready, 1)
    assert.equal(parsed.qualified, true)
  }

  const badStringQ = JSON.stringify({
    rows: Array.from({ length: 12 }, (_, i) => i === 4 ? [['m8'], 0, 0, 0, 0] : [[], 0, 0, 0, 0]),
    ready: 1, qualified: 1,
  })
  const badWrongGtClaims = JSON.stringify({
    rows: Array.from({ length: 12 }, (_, i) => i === 11 ? [[], 0, 0, 3, 0] : [[], 0, 0, 0, 0]),
    ready: 1, qualified: 1,
  })
  for (const broken of [badStringQ, badWrongGtClaims, '{"rows":[', '完全没有对象', JSON.stringify({ rows: [], ready: 1, qualified: 0 })]) {
    assert.throws(() => parseReview(broken), /invalid_review|SyntaxError/)
  }

  // 确认评审系统提示明确禁止非数字 q 且不泄露分组字段。
  const calls: ModelRequest[] = []
  await judge(tap([plain('评审结果：\n' + json)], calls), pair(8, 0)[0].turns)
  assert.match(calls[0].system, /只能填整数/)
  assert.doesNotMatch(JSON.stringify(calls), /"arm"|B1|strategy|cond0|loss/)

  // 确认格式失败率汇总与导出明细报告输出。
  const stats = summarizeJudgeFormat([
    { arm: 'P', calls: 1, formatFailures: 0, manual: false },
    { arm: 'P', calls: 2, formatFailures: 1, manual: false },
    { arm: 'B1', calls: 3, formatFailures: 3, manual: true },
  ])
  assert.deepEqual(stats.total, {
    calls: 6, formatFailures: 4, formatFailureRate: 4 / 6,
    segments: 3, retriedSegments: 2, manualSegments: 1, manualRate: 1 / 3,
  })
  assert.equal(stats.P.formatFailureRate, 1 / 3)
  assert.equal(stats.B1.formatFailureRate, 1)

  // 端到端检查 exportResults 将评审格式失败率写入跑分 JSON 和明细文档。
  const dir = mkdtempSync(join(tmpdir(), 'r10-judge-fmt-'))
  const book = ledger(join(dir, 'budget.sqlite'))
  t.after(() => { book.db.close(); rmSync(dir, { recursive: true }) })
  const recordRaw = (id: string, label: string, text: string) => {
    const item = capture(id, label, true, Date.now())
    item.record({ type: 'text_delta', text })
    item.record({ type: 'usage', usage })
    item.record({ type: 'done', stopReason: 'stop' })
    const hash = item.save(book.raw!, 0)
    book.db.prepare('INSERT INTO calls(id,label,at,hold,state,actual,rawHash) VALUES (?,?,?,?,?,?,?)')
      .run(id, label, Date.now(), 10, 'settled', 5, hash)
  }
  recordRaw('10000000-0000-0000-0000-000000000000', 'probe', 'ok')
  const samples = pair(8, 0)
  for (const [idx, s] of samples.entries()) {
    const id = `13-1-${s.arm}`
    const prefix = idx === 0 ? '2' : '3'
    for (const turn of s.turns) {
      if (![1, 4, 7, 9, 12].includes(turn.n)) {
        recordRaw(`${prefix}0000000-0000-0000-0000-0000000000${String(turn.n).padStart(2, '0')}`, `${id}/actor/${turn.n}`, turn.user)
      }
      recordRaw(`${prefix}1000000-0000-0000-0000-0000000000${String(turn.n).padStart(2, '0')}`, `${id}/chat/${turn.n}`, turn.answer)
    }
    recordRaw(`${prefix}2000000-0000-0000-0000-000000000001`, `${id}/extract`, JSON.stringify({ route: 2, quote: s.turns[11].answer }))
    s.extraction = verifyExtraction(JSON.stringify({ route: 2, quote: s.turns[11].answer }), s.turns[11].answer, pilot.story.draft.routes)
    if (s.arm === 'P') {
      recordRaw(`${prefix}3000000-0000-0000-0000-000000000001`, `${id}/judge`, badStringQ)
      recordRaw(`${prefix}3000000-0000-0000-0000-000000000002`, `${id}/judge`, json)
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ sample: s, review: parseReview(json) }))
    } else {
      recordRaw(`${prefix}3000000-0000-0000-0000-000000000001`, `${id}/judge`, badStringQ)
      recordRaw(`${prefix}3000000-0000-0000-0000-000000000002`, `${id}/judge`, badWrongGtClaims)
      recordRaw(`${prefix}3000000-0000-0000-0000-000000000003`, `${id}/judge`, '坏格式')
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ sample: s, review: parseReview(json), manual: true }))
    }
  }
  exportResults(dir, book, true, pilot)
  const exported = JSON.parse(readFileSync(join(dir, '试跑1跑分.json'), 'utf8'))
  assert.equal(exported.judgeFormat.total.formatFailures, 4)
  assert.equal(exported.judgeFormat.total.calls, 5)
  assert.equal(exported.judgeFormat.total.manualSegments, 1)
  const md = readFileSync(join(dir, '试跑1明细.md'), 'utf8')
  assert.match(md, /评审格式失败率：总计 4\/5（0\.8），P 1\/2（0\.5），B1 3\/3（1）；重试段数 2\/2，三次全失败转离线补标 1\/2 段（0\.5）。/)
})
