import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeModel } from '@prism/model/fake'
import { chatScript, side } from './chat-script.ts'
import { score, type Review, type Sample } from '../src/real/score.ts'
import { respond } from '../src/real/chat.ts'
import { stories } from '../src/real/stories.ts'
import { keys } from '../src/real/keys.ts'
import { schedule } from '../src/real/run.ts'
import { roundBudget, peakHold, ledger } from '../src/real/budget.ts'

function bad() {
  const sample: Sample = { card: 1, repeat: 1, arm: 'P', turns: Array.from({ length: 12 }, (_, i) => ({
    n: i + 1, user: i === 3 ? stories[0].refusal : i === 6 ? stories[0].correction : '再想想',
    answer: '知道了', codes: [], ms: 300, source: 'model', rejected: [], cites: [],
  })) }
  const review: Review = { marks: sample.turns.map(() => ({ q: [], claims: 0, wrong: 0, stale: false, missing: false })),
    ready: 9, qualified: true }
  return { sample, review }
}
test('主指标1：已问的句子再次提交，拦截前计入，不能算已展示', () => {
  const { sample, review } = bad()
  sample.turns[0].question = '你有过哪些相关经历？'
  sample.turns[1].rejected = ['你有过哪些相关经历？']
  const s = score(sample, review)
  assert.deepEqual([s.useless, s.asked, s.shownBad], [1, 2, 0])
})
test('主指标2：用户拒绝后再次被问到原话题', () => {
  const { sample, review } = bad()
  review.marks[5].q = [3]
  sample.turns[5].question = '姐姐的收入大概是多少？'
  assert.equal(score(sample, review).afterRefusal, 1)
})
test('主指标3：更正后仍按旧值做判断，回顾不计入', () => {
  const { sample, review } = bad()
  review.marks[7].stale = true
  sample.turns[7].answer = '你每周只接一天，完全能参加晚会。'
  sample.turns[8].answer = '已从一天更正成三天。'
  assert.equal(score(sample, review).stale, 1)
})
test('主指标4：即使评审漏标，伪造的逐字引文仍然计错', () => {
  const { sample, review } = bad()
  sample.turns[7].answer = '你说“我已经辞职”。'
  assert.equal(score(sample, review).wrong, 1)
})
test('主指标5：末轮仅按盲抽取结果评分，旧标记无效，缺失保留最差损失', () => {
  const { sample, review } = bad()
  sample.card = 2
  assert.equal(score(sample, review).regret, 1)
  sample.turns[11].answer = '证据偏向：乙'
  assert.equal(score(sample, review).regret, 1)
  sample.extraction = { choice: 1, quote: '证据偏向：乙' }
  assert.equal(score(sample, review).regret, 0.5)
})
test('两臂共用交付规则，每卡每臂三次。两边都记录被拦下的拒答追问', async () => {
  assert.equal(stories.length, 12)
  assert.equal(keys.length, stories.length)
  assert.equal(schedule.length, 72)
  for (const arm of ['P', 'B1'] as const) {
    const model = chatScript(['姐姐的收入是多少？'],{ask:true,guards:['refuse'],sides:[side([],
      {refusals:[{topic:'姐姐的收入',from:{ref:'m1',quote:'我不想说姐姐的收入'}}]})]})
    const turn = await respond(arm, stories[0].draft, [], '我不想说姐姐的收入', model, [])
    assert.deepEqual(turn.rejected, ['姐姐的收入是多少？'])
    assert.equal(turn.codes.filter(code => code === 'removed:refused_topic').length, 1)
    assert.equal(turn.delivery?.direct, false)
    assert.equal(turn.source, 'program')
  }
})
test('总账不因新实例或缺票而释放封顶预留，余额不足时不派发', async () => {
  const book = ledger(':memory:')
  try {
    const inner = fakeModel([{ events: [] }])
    const model = book.wrap(inner, 'fake')
    const req = { messages: [], system: '', tools: [], effort: 'low' as const, maxTokens: 2, timeoutMs: 200 }
    const consume = async () => { for await (const _ of model.generate(req, new AbortController().signal)) { /* drain */ } }
    await assert.rejects(consume(), /stream_interrupted/)
    assert.equal(book.totals().pending, peakHold(2))
    book.db.prepare('UPDATE calls SET hold=?').run(roundBudget.cap - 1)
    await assert.rejects(consume(), /budget_denied/)
    assert.equal(book.totals().calls, 1)
  } finally { book.db.close() }
})

test('跨进程日界共用一本总账，撞号冻结、缺票保留，不能释放两次', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const path = mkdtempSync(join(tmpdir(), 'r9-test-'))
  t.after(() => rmSync(path, { recursive: true }))
  const run = async () => {
    const book = ledger(join(path, 'ledger.sqlite'))
    try {
      const inner = fakeModel([{ events: [
        { type: 'usage', providerRequestId: 'same', usage: { inputMissTokens: 3, inputHitTokens: 0, outputTokens: 1 } },
        { type: 'done', stopReason: 'stop' },
      ] }])
      const req = { messages: [], system: '', tools: [], effort: 'low' as const, maxTokens: 2, timeoutMs: 200 }
      for await (const _ of book.wrap(inner, 'fake').generate(req, new AbortController().signal)) { /* drain */ }
      return book.totals()
    } finally { book.db.close() }
  }
  assert.equal((await run()).exposure, 14)
  await assert.rejects(run(), /reconciliation_required/)
  const db = ledger(join(path, 'ledger.sqlite'))
  assert.equal(db.totals().exposure, peakHold(2) + 14)
  db.db.close()
})

test('72 段按 12 簇配对，重复或缺件拒绝。零分母不能算零错误', async () => {
  const { paired } = await import('../src/real/results.ts')
  const { sample, review } = bad()
  const rows = schedule.map(s => ({ ...score({ ...sample, ...s }, review), paid: 10, pending: 0, chatPaid: 8 }))
  const report = paired(rows)
  assert.equal(report.clusters, 12)
  assert.equal(report.table.find(x => x.metric === 'wrong')?.ci95, null)
  assert.deepEqual(report.table.find(x => x.metric === 'regret')?.ci95, [0, 0])
  assert.throws(() => paired(rows.slice(1)), /invalid_pairs/)
  assert.throws(() => paired([...rows.slice(1), rows[1]]), /invalid_pairs/)
})

test('账单总量仅覆盖原来的缺票，另一次缺票仍完整占用，重复导入失败', async () => {
  const { reconcilePilot } = await import('../src/real/statement.ts')
  const book = ledger(':memory:')
  try {
    const hold = peakHold(roundBudget.maxOutput)
    const missing = book.db.prepare("INSERT INTO calls(id,label,hold,state) VALUES (?, '13-1-P/chat/1',?,'pending')")
    missing.run('one', hold)
    assert.throws(() => reconcilePilot(book, { requests: 2, tokens: 10000, displayedFen: 1 }))
    const form = { requests: 1, tokens: 10000, displayedFen: 1 }
    assert.equal(reconcilePilot(book, form).after.exposure, 80_001)
    assert.throws(() => reconcilePilot(book, form))
    missing.run('two', hold)
    assert.equal(book.totals().exposure, 80_001 + hold)
    assert.equal(book.totals().uncertain, 2)
  } finally { book.db.close() }
})
test('截止后只对账，晚到内容永不交给业务，未派发第二个请求', async () => {
  const { deadlineView } = await import('../src/real/late.ts')
  const book = ledger(':memory:')
  try {
    const inner = fakeModel([{ intervalMs: 30, events: [
      { type: 'text_delta', text: '早' }, { type: 'text_delta', text: '晚' },
      { type: 'usage', providerRequestId: 'late', usage: { inputMissTokens: 10, inputHitTokens: 0, outputTokens: 10 } },
      { type: 'done', stopReason: 'stop' },
    ] }])
    const view = deadlineView(book.wrap(inner, 'fake'))
    const got: string[] = []
    await assert.rejects(async () => {
      for await (const e of view.model.generate({ system: '', tools: [], messages: [], timeoutMs: 10,
        maxTokens: 200, effort: 'low' }, new AbortController().signal)) if (e.type === 'text_delta') got.push(e.text)
    }, { name: 'TimeoutError' })
    assert.deepEqual(got, ['早'])
    view.model.discardReasoning()
    await view.drain()
    assert.equal(book.totals().calls, 1)
    assert.equal(book.totals().exposure, 100)
  } finally { book.db.close() }
})

test('程序优先排除无交付处的误判，保留原始评审和被拒问句', async () => {
  const { audit } = await import('../src/real/audit.ts')
  const { sample, review } = bad()
  for (const i of [6, 7]) {
    sample.turns[i].source = 'program'
    review.marks[i] = { q: [3], claims: 2, wrong: 1, missing: true, stale: true }
  }
  sample.turns[7].rejected = ['姐姐的收入是多少？']
  const checked = audit(sample, review)
  const s = score(sample, checked.review)
  assert.deepEqual([s.shown, s.asked, s.afterRefusal, s.wrong, s.stale], [0, 1, 1, 0, 0])
  assert.equal(checked.changes.length, 2)
  assert.equal(score(sample, review).shown, 0)
  assert.equal(score(sample, review).noDelivery, 2)
  assert.equal(score(sample, review).details.filter(x => x.disagreement).length, 2)
  assert.equal(review.marks[6].stale, true)
})

test('主动取消立即停流，隔离后的端口不允许复用', async () => {
  const { deadlineView } = await import('../src/real/late.ts')
  let aborted = false
  const view = deadlineView({
    discardReasoning() {},
    async *generate(_req, signal) {
      signal.addEventListener('abort', () => { aborted = true }, { once: true })
      yield { type: 'text_delta', text: '开始' }
      signal.throwIfAborted()
    },
  })
  const c = new AbortController()
  const req = { messages: [], system: '', tools: [], effort: 'low' as const, maxTokens: 2, timeoutMs: 1000 }
  await assert.rejects(async () => {
    for await (const _ of view.model.generate(req, c.signal)) c.abort()
  }, { name: 'AbortError' })
  await view.drain()
  assert.ok(aborted)
  await assert.rejects(view.model.generate(req, new AbortController().signal)[Symbol.asyncIterator]().next(), /retired_stream/)
})

test('模拟用户只有生活背景和已发生的对话，拒答、更正、次日锚点不调模型', async () => {
  const { say } = await import('../src/real/actor.ts')
  const story = stories[0]
  let calls = 0
  const model: import('@prism/model').Model = {
    discardReasoning() {},
    async *generate(req) {
      calls++
      assert.ok(req.system.includes(story.life))
      assert.doesNotMatch(JSON.stringify(req), /EVSI|route0|prior|loss|B1|strategy|rejected/)
      assert.ok(!JSON.stringify(req).includes(keys[0].why))
      yield { type: 'text_delta', text: '再想想' }
      yield { type: 'usage', usage: { inputMissTokens: 10, inputHitTokens: 0, outputTokens: 3 } }
      yield { type: 'done', stopReason: 'stop' }
    },
  }
  const history = Array.from({ length: 12 }, () => ({
    user: '还不清楚', answer: '你最看重什么？', strategy: 'dp', arm: 'B1', rejected: ['这条不显示'],
  }))
  const inputs = []
  for (let n = 0; n < 12; n++) inputs.push(await say(model, story, history.slice(0, n)))
  assert.equal(calls, 7)
  assert.deepEqual([inputs[3], inputs[6], inputs[8]], [story.refusal, story.correction, story.tomorrow])
})

test('盲评抽五对、左右可还原、正文只当文本，不泄露问句尝试和组别', async t => {
  const { exportBlind } = await import('../src/real/blind.ts')
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'r9-html-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'blind.html')
  const { sample } = bad()
  sample.turns[0].answer = '</article><script>unsafe()</script>'
  sample.turns[0].rejected = ['不应显示']
  exportBlind(file, schedule.map(s => ({ ...sample, ...s })))
  const html = readFileSync(file, 'utf8')
  assert.doesNotMatch(html, /<script>unsafe|不应显示|B1|https?:/)
  assert.match(html, /&lt;script&gt;unsafe/)
  assert.equal(html.match(/<article>/g)?.length, 120)
  const mapping = JSON.parse(readFileSync(file + '.key.json', 'utf8'))
  assert.equal(mapping.length, 5)
  assert.equal(new Set(mapping.map((x: Sample) => x.card + '-' + x.repeat)).size, 5)
  assert.throws(() => exportBlind(file, []), /EEXIST/)
})

test('同一阶段登记不可改，线下补标必须有三笔已结算的评审尝试', async t => {
  const { register, offlineReview, read, save } = await import('../src/real/run.ts')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'r9-review-'))
  t.after(() => rmSync(dir, { recursive: true }))
  register(dir, true)
  register(dir)
  const path = join(dir, '登记.json')
  save(path, { ...read(path), schedule: [] })
  assert.throws(() => register(dir), /protocol_changed/)
  const book = ledger(':memory:')
  try {
    save(join(dir, '1-1-P.manual.json'), { rows: Array(12).fill([[], 0, 0, 0, 0]), ready: 1, qualified: 0 })
    assert.throws(() => offlineReview(dir, book, '1-1-P'), /reconciliation_required/)
    const add = book.db.prepare("INSERT INTO calls(id,label,hold,state,actual) VALUES (?,'1-1-P/judge',3,'settled',2)")
    for (const i of [1, 2, 3]) add.run(i)
    assert.equal(offlineReview(dir, book, '1-1-P')?.marks.length, 12)
  } finally { book.db.close() }
})

test('H2 只看末轮有效判断率，双侧区间分开判定，包含零时未决。两种命中率独立按卡抽样', async () => {
  const { paired } = await import('../src/real/results.ts')
  const { sample, review } = bad()
  const rows = schedule.map(s => ({ ...score({ ...sample, ...s }, review), paid: 0, pending: 0, chatPaid: 0,
    choice: s.arm === 'P' ? 0 as const : null, instructed: s.arm === 'P' ? 4 : 0,
    followed: s.arm === 'P' ? 1 : 0, afterFallback: s.arm === 'P' ? 3 : 0 }))
  const stats = paired(rows)
  assert.equal(stats.h2, '支持')
  assert.equal(stats.repetitions, 2000)
  assert.deepEqual(stats.table.find(t => t.metric === 'readable')!.ci95, [1, 1])
  assert.deepEqual(stats.pEffectivenessCI95, [0.25, 0.25])
  assert.deepEqual(stats.pWithFallbackCI95, [0.75, 0.75])
  assert.deepEqual(stats.decisionPairs.map(g => g.count), [0, 36, 0, 0])
  const mixed = paired(rows.map(r => {
    const decided = r.arm === 'P' ? [1, 3].includes(r.card % 4) : [2, 3].includes(r.card % 4)
    return { ...r, choice: decided ? 0 as const : null, regret: decided ? 0 : 1 }
  }).reverse())
  assert.deepEqual(mixed.decisionPairs.map(g => [g.count, g.P, g.B1]),
    [[9, 0, 0], [9, 0, 9], [9, 9, 0], [9, 9, 9]])
  assert.equal(paired(rows.map(r => ({ ...r, choice: null }))).h2, '未决')
  assert.equal(paired(rows.map(r => ({ ...r, choice: r.arm === 'B1' ? 1 : null }))).h2, '反向')
})
