import assert from 'node:assert/strict'
import test from 'node:test'
import { measureWire } from '@prism/model/deepseek'
import { chatRoleLimit } from '../src/budget.ts'
import { chatReview } from '../src/chat-context.ts'
import type { ContextRow } from '../src/context.ts'
import { assess } from '../src/gaps.ts'
import { sameRoute } from '../src/guard-client.ts'
import {
  COVERAGE_WEIGHT, DIMENSIONS, LAMBDA, READINESS_WEIGHT, READY_AT, coverageGain, opCoverage, parseCoverage, saturate, understand,
  type CoverageItem, type CoverageSource, type DimensionKey,
} from '../src/understanding.ts'
import { answer, ask, from, json, plain, play } from './chat-fixture.ts'
import { dropTrailingQuestion } from '../src/run-chat.ts'
import { message, row, scope } from './turn-fixture.ts'

type Msg = { id: string, version: number, text: string }
const msg = (id: string, text: string, version = 1): Msg => ({ id, version, text })
function src(m: Msg, quote: string): CoverageSource {
  const start = m.text.indexOf(quote)
  assert.ok(start >= 0, quote)
  return { id: m.id, version: m.version, start, end: start + quote.length, quote }
}
const cover = (dim: DimensionKey, level: 1 | 2 | 3, m?: Msg, quote?: string, point?: string): CoverageItem =>
  ({ dim, level, ...(point && { point }), ...(m && quote && { source: src(m, quote) }) })
const levelOf = (u: ReturnType<typeof understand>, k: DimensionKey) => u.dimensions.find(d => d.key === k)!.level

const turn = (...items: CoverageItem[]) => ({ items })

test('已说的倾向（待确认或明确没有倾向）都计入倾向维度；同一原话不重复计，没给原话的高等级降级', () => {
  const m1 = msg('a', '我更倾向从北京搬回老家石家庄。')
  const pendingLean = opCoverage({ op: 'set_lean', args: { route: 'r' }, source: src(m1, '倾向从北京搬回老家石家庄') })
  const u1 = understand([turn(...pendingLean)], [m1])
  assert.equal(levelOf(u1, 'lean'), 3)
  const dog = msg('dog', '最不愿牺牲的是它的照顾质量，宁可暂时不养。')
  const explicitChoice = understand([turn(...opCoverage({ op: 'set_lean', args: { route: 'r2' }, source: src(dog, '宁可暂时不养') }))], [dog])
  assert.equal(levelOf(explicitChoice, 'lean'), 3)
  assert.ok(!explicitChoice.missing.some(x => x.includes('倾向')))
  assert.equal(u1.dimensions.find(d => d.key === 'lean')!.score, Math.round(saturate(1) * 1000) / 1000)
  assert.ok(!u1.missing.some(x => x.includes('倾向')))
  const m2 = msg('b', '目前没有倾向，两边都想听听。')
  const none = opCoverage({ op: 'mark', args: { slot: 'lean', status: 'none' }, source: src(m2, '没有倾向') })
  const u2 = understand([turn(...none)], [m2])
  assert.equal(levelOf(u2, 'lean'), 2)
  assert.deepEqual(u2.dimensions.find(d => d.key === 'lean')!.points, ['暂无倾向'])
  // 同一段原话（含重叠片段）在一个维度只计一次、取最高等级。
  const once = understand([turn(cover('values', 2, m1, '搬回老家')), turn(cover('values', 3, m1, '搬回老家石家庄'))], [m1])
  assert.equal(once.dimensions.find(d => d.key === 'values')!.evidence, 1)
  const twice = understand([turn(cover('values', 3, m1, '搬回老家'), cover('values', 3, m1, '从北京'))], [m1])
  assert.equal(twice.dimensions.find(d => d.key === 'values')!.evidence, 2)
  // 饱和：同一维度再多证据，边际增益递减。
  const gain1 = coverageGain({ key: 'values', evidence: 0 }), gain2 = coverageGain({ key: 'values', evidence: 2 })
  assert.ok(gain1 > gain2 && gain2 > 0)
  assert.equal(Math.round(saturate(1) * 1000) / 1000, Math.round((1 - Math.exp(-LAMBDA)) * 1000) / 1000)
})

test('P = 0.7·C + 0.3·R：不足两条路线时只看覆盖；单调平滑，改答使旧原话失效时下降', () => {
  const m = [
    msg('1', '我在北京做运营，月薪一万二，纠结要不要回石家庄。'),
    msg('2', '房租每月四千，存款大概十五万，父母身体还行。'),
    msg('3', '最在意的是职业发展，最怕回去后找不到合适的工作。'),
    msg('4', '我更倾向回去，因为能陪父母，生活成本也低。'),
    msg('5', '前提是石家庄能找到月薪八千以上的运营岗位。'),
    msg('6', '我不确定那边的薪资水平，也不知道远程岗位多不多。'),
  ]
  const turns = [
    { items: [cover('problem', 3, m[0], '纠结要不要回石家庄'), cover('constraints', 3, m[0], '月薪一万二')], value: 3 },
    { items: [cover('constraints', 3, m[1], '存款大概十五万'), cover('constraints', 2, m[1], '房租每月四千')], value: 3 },
    { items: [cover('values', 2, m[2], '最在意的是职业发展'), cover('values', 2, m[2], '最怕回去后找不到合适的工作')], value: 3 },
    { items: [cover('lean', 3, m[3], '我更倾向回去'), cover('values', 2, m[3], '能陪父母')], value: 1 },
    { items: [cover('assumptions', 2, m[4], '石家庄能找到月薪八千以上的运营岗位')], value: 1 },
    // R 的缺口价值回升（新增路线带来新缺口）不会让进度倒退。
    { items: [cover('unknowns', 2, m[5], '不确定那边的薪资水平')], value: 3 },
  ]
  const u = understand(turns, m)
  for (let i = 1; i < u.curve.length; i++) assert.ok(u.curve[i] >= u.curve[i - 1], 'monotonic ' + u.curve)
  assert.equal(u.readiness, 0)
  assert.equal(u.initialValue, 3)
  const c = u.coverage
  assert.ok(Math.abs(c - DIMENSIONS.reduce((s, d) => s + d.weight * u.dimensions.find(x => x.key === d.key)!.score, 0)) < 0.01)
  // 第 4 轮 R = 1 − 1/3。
  const four = understand(turns.slice(0, 4), m)
  assert.equal(four.readiness, 0.667)
  assert.equal(four.progress, Math.round((COVERAGE_WEIGHT * four.coverage + READINESS_WEIGHT * (2 / 3)) * 100))
  // 没有路线时 R 为空，P = C。
  const noRoutes = understand(turns.map(t => ({ items: t.items })), m)
  assert.equal(noRoutes.readiness, null)
  assert.equal(noRoutes.progress, Math.round(noRoutes.coverage * 100))
  // 改答第二条后，引用旧版的证据作废，进度回落。
  const edited = m.map(x => x.id === '2' ? { ...x, version: 2, text: '房租不说了。' } : x)
  assert.ok(understand(turns, edited).progress < u.progress)
  // 补充项按价值排序，大白话展示，不作硬阻断。
  const early = understand(turns.slice(0, 2), m)
  assert.equal(early.ready, false)
  assert.ok(early.missing.length > 0 && early.missing.every(x => x.startsWith('还可以补充：')))
  assert.ok(early.missing[0].includes(DIMENSIONS.find(d => d.key === 'values')!.hint))
  assert.deepEqual(early.blockers, [])
  assert.deepEqual(understand([], []).blockers, ['还没说要决定什么'])
  assert.equal(u.ready, u.progress >= READY_AT)
})

test('侧车道覆盖只认本轮本人消息，原话定位失败降级，未知维度忽略', () => {
  const m = msg('x', '预算两千元，周末才有空。')
  const refs = {
    has: (ref: string) => ref === 'm1',
    locate: (ref: string, quote: string) => {
      if (ref !== 'm1') throw new Error('source_unavailable')
      if (!m.text.includes(quote)) throw new Error('quote_not_found')
      return src(m, quote)
    },
  }
  const items = parseCoverage([
    ['c', 2, 'm1', '预算两千元', '预算两千'],
    ['c', 3, 'm1', '不存在的原话', '周末有空'],
    ['v', 2, 'm9', '预算两千元'],
    ['z', 2, 'm1', '预算两千元'],
    ['l', 5, 'm1', '预算两千元'],
    'bad',
  ], refs)
  assert.deepEqual(items.map(i => [i.dim, i.level, !!i.source, i.point]), [
    ['constraints', 2, true, '预算两千'],
    ['constraints', 2, false, undefined],
  ])
  assert.deepEqual(parseCoverage(undefined, refs), [])
})

const route = (id: string, text: string): ContextRow => ({ ...row, id, kind: 'route', text, pending: true })
const dims = (evidence: Partial<Record<DimensionKey, number>>, initialValue: number | null = 3) => ({ initialValue,
  dimensions: DIMENSIONS.map(d => {
    const e = evidence[d.key] ?? 0
    return { key: d.key, label: d.label, level: (e >= 0.7 ? 2 : e ? 1 : 0) as 0 | 1 | 2, evidence: e, score: saturate(e), points: [], quotes: [] }
  }) })

test('维度缺口进入选问：倾向已讲清时不再问倾向，规则问题问完后仍瞄准低分维度', () => {
  const rows = [route('r1', '回石家庄'), route('r2', '留在北京')]
  const plain = assess(rows)
  assert.equal(plain.next?.key, 'lean')
  const known = assess(rows, { understanding: dims({ problem: 1.7, lean: 1 }) })
  assert.equal(known.open.some(g => g.key === 'lean'), false)
  assert.notEqual(known.next?.key, 'lean')
  // 所有规则问题都问过一次（暂停）后，选问落到权重高、得分低的维度上。
  const asked = ['lean', 'reason:r1', 'reason:r2', 'limit', 'deadline', 'experience', 'routes']
  const later = assess(rows, { suppressed: asked, understanding: dims({ problem: 1.7, lean: 1, constraints: 1.7 }) })
  assert.equal(later.next?.key, 'dim:values')
  assert.equal(later.next?.action, 'ask')
  // 维度缺口不影响旧门槛、阻断与最大影响值。
  const base = assess(rows, { suppressed: asked })
  assert.deepEqual(later.blockers, base.blockers)
  assert.deepEqual(later.missing, base.missing)
  assert.equal(later.maxImpact, base.maxImpact)
  assert.equal(later.progress, base.progress)
  // 各维都讲过但证据薄时，只细问一次，不再问原题。
  const thin = dims({problem: 1.7, constraints: 1.7, lean: 1, values: 0.7, assumptions: 2, unknowns: 2})
  assert.equal(assess(rows, {suppressed: asked, understanding: thin}).next?.key, 'detail:values')
  assert.equal(assess(rows, {suppressed: [...asked, 'detail:values'], understanding: thin}).next, undefined)
  // 六个维度都饱和后没有维度可问。
  const full = assess(rows, { suppressed: asked, understanding: dims(Object.fromEntries(DIMENSIONS.map(d => [d.key, 12]))) })
  assert.equal(full.open.some(g => g.key.startsWith('dim:')), false)
})

test('维度问题只冷却最近两轮，规则问题问过就不再问；后期仍有可问的缺口', () => {
  const user = (id: string, text: string): ContextRow => ({ ...row, id, kind: 'message', role: 'user', text })
  const bot = (id: string, askedKey: string): ContextRow => ({ ...row, id, kind: 'message', role: 'assistant', text: '好的。', askedKey })
  const data = [
    user('u1', '回石家庄还是留在北京？'), bot('a1', 'lean'),
    user('u2', '更倾向回去。'), bot('a2', 'dim:values'),
    user('u3', '怕找不到工作。'), bot('a3', 'dim:constraints'),
    user('u4', '存款十五万。'), bot('a4', 'dim:assumptions'),
    user('u5', '前提是能找到工作。'),
  ]
  const fixed = [route('r1', '回石家庄'), route('r2', '留在北京')]
  const options = { suppressed: ['reason:r1', 'reason:r2', 'limit', 'deadline', 'experience'],
    understanding: dims({ problem: 1.7, lean: 1, constraints: 0.3, values: 0.3, assumptions: 0.3 }) }
  const { ask, review } = chatReview(data, fixed, options)
  assert.ok(ask, 'still asks')
  assert.ok(!['lean', 'dim:constraints', 'dim:assumptions'].includes(ask!.key), ask!.key)
  assert.equal(ask!.key, 'dim:values')
  assert.equal(review.open.find(g => g.key === 'dim:constraints')?.status, undefined)
})

test('同义路线不重复入账，已有两条路线时只有明说「还有」才新增', async () => {
  for (const [a, b, same] of [['现在就辞', '现在辞', true], ['暂不现在就辞', '现在就辞', false], ['卖掉车', '卖车', true],
    ['日语班', '法语班', false], ['回老家石家庄', '从北京搬回老家石家庄', true]] as const) assert.equal(sameRoute(a, b), same, a + '/' + b)
  const ledger = [route('route-a', '现在就辞'), route('route-b', '暂不现在就辞')]
  const text = '你直接告诉我，现在辞还是再干一年攒钱？'
  const f = await play([...ledger, message(text)], [answer('先算清存款能撑多久。')], { input: { riskStreaming: true },
    side: json({ boundaries: { corrections: [], refusals: [], reopened: [], stop_asking: false }, ops: [
      { op: 'add_route', label: '现在辞', from: from('现在辞') },
      { op: 'add_route', label: '再干一年攒钱', from: from('再干一年攒钱') },
    ], cov: [['p', 2, 'm1', '现在辞还是再干一年攒钱', '辞职时机'], ['c', 2, 'm1', '不存在', '存款']] }) })
  const [entry] = await f.runs.chatHistory(scope)
  assert.deepEqual(entry.ops.filter(o => o.op === 'add_route'), [])
  // 侧车道的覆盖随游标落库，原话找不到的降为提到且不带来源。
  assert.deepEqual(entry.coverage?.map(c => [c.dim, c.level, !!c.source]), [['problem', 2, true], ['constraints', 1, false]])
  const g = await play([...ledger, message('还有一个选择是先请长假试试。')], [answer('可以先算假期成本。')], { input: { riskStreaming: true },
    side: json({ boundaries: { corrections: [], refusals: [], reopened: [], stop_asking: false }, ops: [
      { op: 'add_route', label: '先请长假试试', from: from('还有一个选择是先请长假试试') },
    ] }) })
  assert.deepEqual((await g.runs.chatHistory(scope))[0].ops.map(o => o.args.label), ['先请长假试试'])
})

test('紧邻的单路线理由答复补待确认归属，不按偏好推断，不把理由误当表态', async () => {
  const ledger = [route('r-a', '买房'), route('r-b', '租房')]
  const lean: ContextRow = {...row,kind:'fact',id:'lean',slot:'lean',state:'known',text:'买房',routeId:'r-a'}
  for (const [askedKey, text, expected] of [
    ['reason:r-b', '方便以后换城市', 'r-b'],
    ['reason:r-b', '两个方案都有风险', undefined],
    ['reason:r-b', '买房可以方便落户', undefined],
    ['dim:values', '方便以后换城市', undefined],
  ] as const) {
    const previous: ContextRow = {...row,id:'bot',kind:'message',role:'assistant',text:'你看重什么？',askedKey}
    const f = await play([...ledger,lean,previous,message(text)], [answer('先考虑工作变动。')], {input:{riskStreaming:true},
      side:json({boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false},
        ops:[{op:'add_reason',text,from:from(text,'m2')}],cov:[['l',2,'m2',text,'理由']]})})
    const [entry] = await f.runs.chatHistory(scope)
    assert.equal(entry.ops[0].args.route, expected, text)
    if (expected) {
      assert.equal(entry.ops[0].effects?.find(e => e.part === 'assignment')?.mode, 'confirm')
      assert.equal(entry.coverage?.[0].dim, 'values')
    }
  }
})

test('长回复和旁路失败后能补查：只裁可选历史，保留上一问和未核验的本人原话', async () => {
  const prior = message('之前核对过的背景。'.repeat(90))
  const first = await play([prior], [answer('收到。')], {input:{riskStreaming:true}})
  assert.equal((await first.runs.chatHistory(scope)).length, 1)
  const old = {...message('我更倾向先租房。' + '我还得把租金和通勤成本放在一起比较。'.repeat(15)), id:'old'}
  const failed = await play([prior, old], [answer('请先核实。')], { database:first.database,
    input:{currentId:'old',riskStreaming:true}, side:plain('invalid') })
  const question = '你最担心的是哪项开销？'
  const bot: ContextRow = {...row,id:'bot',kind:'message',role:'assistant',text:'先比较两条路线的成本。'.repeat(110) + '\n' + question}
  const next = {...message('最怕每个月房租涨价。'),id:'next'}
  const f = await play([prior,old,bot,next], [answer('先看合同。')], {database:failed.database,
    input:{currentId:'next',riskStreaming:true}, side:json({boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false},ops:[],
      cov:[['l',3,'m2','更倾向先租房','倾向租房'],['v',2,'m3','最怕每个月房租涨价','担心租金']]})})
  assert.equal(f.sent.side.length, 1)
  const req = f.sent.side[0], payload = JSON.parse(req.messages[0].content)
  assert.ok(measureWire(req) <= chatRoleLimit(101)!.inputLimit)
  assert.equal(payload.last_assistant, question)
  assert.deepEqual(payload.prior, [])
  assert.deepEqual(payload.user_messages.map((x:{text:string}) => x.text), [old.text,next.text])
  const entry = (await f.runs.chatHistory(scope)).at(-1)!
  assert.deepEqual(entry.coverage?.map(x => x.source?.id), ['old','next'])
  assert.deepEqual(entry.checkedMessageIds, {old:1,next:1})
})

test('未达门槛时按维度缺口出问句，到门槛后提示一次可以生成剖面', async () => {
  const rows = [route('r1', '回石家庄'), route('r2', '留在北京'), message('我还是想再想想。')]
  const review = { suppressed: ['lean', 'reason:r1', 'reason:r2', 'limit', 'deadline', 'experience', 'routes'],
    understanding: dims({ problem: 1.7, lean: 1, constraints: 1.7 }) }
  const f = await play(rows, [ask('你最在意的是什么？', 'g1', '先别急着定。')], { input: { riskStreaming: true, independent: false, review } })
  assert.equal(f.out.source, 'model')
  assert.equal(f.stats?.choice?.key, 'dim:values')
  assert.ok(f.body.endsWith('你最在意的是什么？'), f.body)
  const ready = await play(rows, [answer('先别急着定。')], { input: { riskStreaming: true, review, profileReady: true } })
  assert.match(ready.sent.body[0].system, /已可以去生成认知剖面/)
  // 达标之后仍可继续了解，问题变成可选，不是从此不问。
  const more = await play(rows, [ask('你最在意的是什么？', 'g1', '先别急着定。')], { input: { riskStreaming: true, independent: false, review, profileReady: true,
    previewProgress: () => ({ ready: true, answered: [], announce: false }) } })
  assert.ok(more.body.endsWith('你最在意的是什么？'), more.body)
  const onlyAsk = await play(rows, [ask('你最在意的是什么？', 'g1')], { input: { riskStreaming: true, independent: false, review,
    previewProgress: () => ({ ready: true, answered: [], announce: true }) } })
  assert.equal(onlyAsk.out.source, 'model')
  assert.match(onlyAsk.body, /^我已经大致了解你的情况，现在已可以生成认知剖面/)
  assert.equal(onlyAsk.sent.body.length, 1)
  const notYet = await play(rows, [answer('先别急着定。')], { input: { riskStreaming: true, review } })
  assert.doesNotMatch(notYet.sent.body[0].system, /认知剖面/)
})

test('补答末尾的问话被删掉，改由程序备用问句补上，未达门槛时这一轮仍有问题', async () => {
  const rows = [route('r1', '回石家庄'), route('r2', '留在北京'), message('我还是想再想想。')]
  const review = { suppressed: ['lean', 'reason:r1', 'reason:r2', 'limit', 'deadline', 'experience', 'routes'],
    understanding: dims({ problem: 1.7, lean: 1, constraints: 1.7 }) }
  const f = await play(rows, [plain('先把底线列清楚。\n\n你最在意什么？'), plain('先把底线列清楚。\n\n你最在意什么？')],
    { input: { riskStreaming: true, independent: false, review } })
  assert.equal(f.out.source, 'model')
  assert.equal(f.stats?.direct, true)
  const question = DIMENSIONS.find(d => d.key === 'values')!.question
  assert.equal(f.body, '先把底线列清楚。\n' + question)
  assert.equal(dropTrailingQuestion('可以问店主：“何时补货？”'), '可以问店主：“何时补货？”')
})

test('同轮预判：跨线撤掉预选问并告知，未跨线则换到尚未回答的候选，停问不能被备用问覆盖', async () => {
  const rows = [route('r1', '读研'), route('r2', '工作'), message('目前还在比较。')]
  const review = { suppressed: ['lean', 'reason:r1', 'reason:r2', 'limit', 'deadline', 'experience'],
    understanding: dims({ problem: 1.7, lean: 1, constraints: 1.7 }) }
  for (const state of ['ready', 'continue', 'stop']) {
    const f = await play(rows, [ask('你最在意的是什么？', 'g1', '先别急着定。')], {
      input: { riskStreaming: true, independent: false, review,
        previewProgress: () => ({ready:state === 'ready', answered:['dim:values'], announce:state === 'ready'}) },
      side: json({ boundaries: { corrections: [], refusals: [], reopened: [], stop_asking:state === 'stop' }, ops: [] }),
    })
    assert.equal(f.out.source, 'model')
    assert.doesNotMatch(f.body, /最在意/)
    if (state === 'ready') assert.match(f.body, /已可以生成认知剖面/)
    if (state === 'continue') assert.match(f.body, /必须先成立？$/)
    else assert.doesNotMatch(f.body, /[?？]/)
  }
})
