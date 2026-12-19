import assert from 'node:assert/strict'
import test from 'node:test'
import { buildContext, memoryRead, type ContextRow } from '../src/context.ts'
import type { NativeCall, RunProfile } from '../src/ports.ts'
import { bindTurn, checkActions } from '../src/check-actions.ts'
import { answer, ask, authority, call, message, options, row, scope } from './turn-fixture.ts'

const chat: RunProfile = { mode: 'chat', funding: 'team' }
const input = { ...options, scope, grantVersion: 1, nowMs: 1, invocation: 'once', tools: [], capability: '' }
const quote = (text: string) => ({ ref: 'm1', quote: text })
const proposal = (...ops: unknown[]) => call('propose', { ops })
async function prepare(rows: ContextRow[], profile: RunProfile = chat) {
  const access = authority()
  const context = await buildContext(memoryRead(rows), input)
  const turn = bindTurn(context, profile, 1, () => access, () => 1)
  const check = (calls: NativeCall[], retry = false) =>
    checkActions(turn, { invocation: 'once', calls: calls.map((c, index) => ({ ...c, index, callId: 'call' + index })) }, { retry })
  return { access, turn, check }
}

test('E08 同批声明没有倾向再追问，副本拦截且原清单不变', async () => {
  const { turn, check } = await prepare([message('暂时不偏向任何一方')])
  const before = structuredClone(turn.context.askable)
  const mark = { op: 'mark', slot: 'lean', status: 'none', from: quote('不偏向任何一方') }
  await assert.rejects(check([proposal(mark), ask('g2', '你倾向哪个？')]), /已知|not_askable/)
  assert.deepEqual(turn.context.askable, before)
  const batch = await check([proposal(mark), ask('g3', '有哪些不能突破的限制？')])
  assert.equal(batch.update.actions.length, 2)
  assert.equal(batch.end?.name, 'ask_user')
})

test('结构和理由归属走确认，原话文字可直接记录，来源带真实版本和偏移', async () => {
  const { check } = await prepare([
    { ...row, kind: 'route', id: 'real-route', text: '访谈' }, message('因为可以追问，另一条是问卷'),
  ])
  const result = await check([proposal(
    { op: 'add_reason', text: '可以追问', route: 'r1', from: quote('可以追问') },
    { op: 'add_route', label: '问卷', from: quote('问卷') },
  ), answer(['r1', 'm1'])])
  const first = result.update.actions[0]
  assert.ok(first.kind === 'propose')
  assert.deepEqual(first.ops[0], { op: 'add_reason', text: '可以追问', route: 'real-route',
    source: { id: 'original', version: 1, quote: '可以追问', start: 2, end: 6 },
    effects: [{ part: 'content', mode: 'direct' }, { part: 'assignment', mode: 'confirm' }] })
  assert.deepEqual(first.ops[1], { op: 'add_route', label: '问卷', effects: [{ part: 'content', mode: 'confirm' }],
    source: { id: 'original', version: 1, quote: '问卷', start: 11, end: 13 } })
  assert.equal(result.end?.name, 'answer')
  assert.deepEqual(result.end.args.cites, ['real-route', 'original'])
})

test('错误工具、身份字段、重复键、多个结束、纯提案和伪造代号都不能进账', async () => {
  const { check } = await prepare([message('原句')])
  const p = proposal({ op: 'add_note', text: '原句', from: quote('原句') })
  for (const batch of [[p], [p, answer(), answer()], [call('finish', {})], [answer(['m2'])],
    [call('answer', { text: 'x', cites: [], next: [], userId: 'other' })],
    [{ ...answer(), argsJson: '{"cites":[],"text":"x","te\\u0078t":"y","next":[]}' }],
    [proposal({ op: 'add_note', text: '原句', from: { ...quote('原句'), grantVersion: 1 } }), answer()]]) {
    await assert.rejects(check(batch))
  }
})

test('逐字核对、重复原话、材料冒充用户和跨调用重编号均拒绝', async () => {
  const rows: ContextRow[] = [message('答答答，Ａ'), { ...row, id: 's', kind: 'source', purpose: 'decision', allowed: true, text: '材料' }]
  const { turn, check } = await prepare(rows)
  const note = (q: string, ref = 'm1') => proposal({ op: 'add_note', text: q, from: { ref, quote: q } })
  await assert.rejects(check([note('答答'), answer()]), /quote_ambiguous/)
  await assert.rejects(check([note('A'), answer()]), /quote_not_found/)
  await assert.rejects(check([note('材料', 's1'), answer()]), /source_unavailable/)
  await assert.rejects(checkActions(turn, { invocation: 'new', calls: [answer()] }), /invocation/)
  rows.push({ ...message('答答答，Ａ'), version: 2 })
  await assert.rejects(check([answer(['m1'])]), /stale|source_unavailable/)
})

test('问题借用其他 fills 时第一次拒绝，第二次只使用标准问法；用途拒绝不能靠换词规避', async () => {
  const { check, access } = await prepare([message('我想做一个决定')])
  const lie = ask('g3', '你更倾向哪条路线？')
  await assert.rejects(check([lie]), /question_mismatch/)
  const { end } = await check([lie], true)
  assert.equal(end?.name, 'ask_user')
  assert.equal(end.args.question, '有哪些不能突破的限制？')
  assert.equal(end.args.fills, 'limit')
  access.denied = ['search']
  await assert.rejects(check([call('request_permission', { request: { purpose: 'search', reason: '核对',
    search: { queries: ['另一种说法'], platforms: ['web'] } } })]), /denied/)
})

test('否定句、挂到另一条路线和旧事实冲突只生成确认；明确原话直录', async () => {
  for (const [sentence, q, mode] of [
    ['我不倾向访谈', '倾向访谈', 'confirm'],
    ['我倾向问卷，访谈太慢', '我倾向问卷，访谈太慢', 'confirm'],
    ['我倾向访谈', '我倾向访谈', 'direct'],
    ['我宁愿选访谈', '宁愿选访谈', 'direct'],
    ['更愿意选择访谈', '更愿意选择访谈', 'direct'],
    ['别人更愿意选访谈', '更愿意选访谈', 'confirm'],
    ['我不太愿意选访谈，但他宁可选访谈', '宁可选访谈', 'confirm'],
  ]) {
    const { check } = await prepare([{ ...row, id: 'r', kind: 'route', text: '访谈' }, message(sentence)])
    const batch = await check([proposal({ op: 'set_lean', from: quote(q), route: 'r1' }), answer()])
    assert.match(JSON.stringify(batch.update), new RegExp('"mode":"' + mode + '"'))
  }
  const { check } = await prepare([{ ...row, id: 'limit', kind: 'fact', slot: 'limit', state: 'known', text: '100' }, message('200')])
  const batch = await check([proposal({ op: 'set_fact', slot: 'limit', value: '200', from: quote('200') }), answer()])
  assert.match(JSON.stringify(batch.update), /confirm/)
})

test('撤回中的路线不能继续引用，新疑问本次不能分配代号或越过新增上限', async () => {
  const { check } = await prepare([{ ...row, id: 'r', kind: 'route', text: '访谈' }, message('访谈需要多久')])
  await assert.rejects(check([proposal({ op: 'withdraw_route', route: 'r1', from: quote('访谈') }), answer(['r1'])]), /unknown_reference/)
  const gap = (question: string) => ({ op: 'add_gap', kind: 'vague', about: ['r1'], question, basis: quote('访谈') })
  await assert.rejects(check([proposal(gap('时长？')), ask('g7', '时长？')]), /not_askable/)
  await assert.rejects(check([proposal(gap('时长？'), gap('频次？'), gap('地点？')), answer()]), /gap_limit/)
})

test('投影后待确认路线阻止再次提问，重试也不能让关闭的目标复活', async () => {
  const { check } = await prepare([message('我准备访谈')])
  const add = proposal({ op: 'add_route', label: '访谈', from: quote('访谈') })
  for (const retry of [true, false]) await assert.rejects(check([add, ask('g1', '你正在比较哪些选择？')], retry), /not_askable/)
})

test('没有可问项时，目录只给回答、提案和允许的申请，不杜撰 fills', async () => {
  const { turn, check } = await prepare([
    ...['routes', 'lean', 'deadline', 'limit', 'experience'].map((slot): ContextRow =>
      ({ ...row, id: 'p-' + slot, kind: 'candidate', slot, text: '待本人确认' })), message('还有什么？')])
  assert.ok(!turn.tools.find(t => t.function.name === 'ask_user'))
  await assert.rejects(check([ask('g1', '还有别的选择吗？')]), /denied/)
  assert.equal((await check([answer()])).end?.name, 'answer')
})
