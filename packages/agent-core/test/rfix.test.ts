// R-修交付：真实 DeepSeek 下审核整笔失效、超过 4 段整轮作废的回归。只用协议形状，不按卡片或词面判断。
import assert from 'node:assert/strict'
import test from 'node:test'
import { GUARD_SYSTEM, parseGuardOutput } from '../src/guard-client.ts'
import { answer, ask, chunks, from, json, pass, play, seg, side, type Payload } from './chat-fixture.ts'
import { message } from './turn-fixture.ts'

const user = (id: string, text: string) => ({ ...message(text), id })
const base = [user('a', '提交是五号。'), user('b', '最重要的提交日不是五号，是八号。')]
const correction = { subject: '提交日', old: '五号', new: '八号', target_id: 'm1', from: from('不是五号，是八号', 'm2') }
const clear = { st: 0, sr: 'ok', rf: 0, rr: 'ok' }

test('不附空白回填表：真实复核里快模型照抄 null、用 true、在标志位写文字，这些都整笔拒收；不预填通过示例', async () => {
  // 第一次真实复核的审核输出形状（只留判断位，文字换成占位）。
  const nulls = { i: 0, f: null, st: null, sr: null, rf: null, rr: null, hq: null, hr: null }
  const filled = { i: 0, f: 1, st: 0, sr: 'ok', rf: 0, rr: 'ok', hq: 0, hr: 'ok' }
  for (const s of [[nulls], [{ ...filled, f: true }], [{ ...filled, f: '占位' }], [{ ...filled, st: null, sr: null }]])
    assert.throws(() => parseGuardOutput(JSON.stringify({ s, q: null, fq: null, ro: [] }), 1, false, false, []), /invalid_output|invalid_guard/)
  assert.throws(() => parseGuardOutput(JSON.stringify({ s: [filled], q: { ...clear, ot: '占位问句', na: null, qr: null }, fq: null, ro: [] }), 1, true, false, []), /invalid_output|invalid_guard/)
  assert.doesNotMatch(GUARD_SYSTEM, /"ro":\[\{"id":"记录编号"/)
  const f = await play(base, [answer(seg('已按八号记录。', 'm2'))], { input: { currentId: 'b' }, side: side({ corrections: [correction] }) })
  assert.equal(f.stats?.tier, 'guarded')
  const sent = JSON.parse(f.sent.guard[0].messages[0].content)
  assert.equal(sent.answer_form, undefined)
  assert.deepEqual(sent.segments, f.guards[0].segments)
})

test('审核照抄示例多回 q、fq、占位重开时，严格拒收，不把示例当作通过', async () => {
  const echo = (p: Payload) => json({ ...pass(p), q: { ot: 1, na: 1, qr: 'ok', ...clear }, fq: clear,
    ro: [{ id: '记录编号', ok: 0, r: 'denied_by_user' }] })
  const f = await play(base, [answer(seg('已按八号记录。', 'm2'))], { input: { currentId: 'b' }, side: side({ corrections: [correction] }), guard: echo })
  assert.equal(f.out.source, 'program')
  assert.ok(f.stats?.reasons.includes('guard_failed'))
  // 标志与原因矛盾时也不放行。
  const g = await play(base, [answer(seg('五号照旧。', 'm2'))], { input: { currentId: 'b' }, side: side({ corrections: [correction] }),
    guard: p => json({ ...pass(p), s: [{ i: 0, f: 1, st: 0, sr: 'stale_as_current', rf: 0, rr: 'ok', hq: 0, hr: 'ok' }] }) })
  assert.equal(g.out.source, 'program')
  assert.ok(g.stats?.reasons.includes('guard_failed'))
})

test('多于 4 段按序并入剩余名额，每段不超过 300 字，放不下则标未完成；流式先发 3 段', async () => {
  const rows = [message('请比较')]
  const six = Array.from({ length: 6 }, (_, i) => `第${i + 1}段。`)
  const f = await play(rows, [answer(...six)])
  assert.equal(f.out.source, 'model')
  assert.equal(f.body, six.join(''))
  assert.ok(!f.stats?.reasons.includes('invalid_tool'))
  for (const end of ['但以上条件不成立。', '因此选乙。', seg('依据“请比较”。', 'm1')]) {
    const segments = [...six.slice(0,3).map(t => seg(t)), seg('甲'.repeat(300)), typeof end === 'string' ? seg(end) : end]
    const g = await play(rows, [chunks(JSON.stringify({segments,next:[]}))])
    assert.equal(g.stats?.disposition, 'partial')
    assert.equal(g.body, six.slice(0,3).join(''))
    assert.equal(g.displayed, g.body)
    assert.equal(g.stats?.retracted, 0)
    assert.ok(g.stats?.reasons.includes('invalid_tool'))
    assert.equal(g.final.status, 'failed')
  }
  // 流式只先发 3 段，余下 3 段并入第 4 个名额。
  const segs = six.map(text => JSON.stringify({ cites: [], text }))
  const h = await play(rows, [chunks('{"segments":[' + segs[0], ...segs.slice(1).map(s => ',' + s), '],"next":[]}')])
  assert.equal(h.out.source, 'model')
  assert.deepEqual(h.deltas.slice(0, 3), six.slice(0, 3))
  assert.equal(h.body, six.join(''))
  assert.ok(!h.stats?.reasons.includes('invalid_tool'))
  // 选问同样适用，问句保留。
  const q = await play(rows, [ask('哪一项更急？', undefined, ...six)])
  assert.equal(q.out.source, 'model')
  assert.equal(q.body, six.join('') + '\n哪一项更急？')
})

test('重开审核必须逐项唯一且顺序一致，即使重复肯定也不解锁', () => {
  const a = { id:'a', ok:1, r:'ok' }, b = { ...a, id:'b' }
  const parse = (ro:unknown[], ids = ['a']) => parseGuardOutput(JSON.stringify({s:[],q:null,fq:null,ro}),0,false,false,ids)
  for (const rows of [[a,a],[a,{...a,ok:0,r:'uncertain'}],[a,b],[{id:'a',ok:1}]])
    assert.throws(() => parse(rows))
  assert.throws(() => parse([b,a],['a','b']))
  assert.deepEqual(parse([a,b],['a','b']).ro,[a,b])
})

test('合并尾段时引文不得借相邻段的来源，已经显示的前三段不撤回', async () => {
  const rows = [user('a','原定五号'), user('b','地点东门')]
  const run = (ref:string) => play(rows, [chunks(JSON.stringify({segments:[
    seg('甲。'),seg('乙。'),seg('丙。'),seg('“原定五号”。',ref),seg('“地点东门”。','m2'),
  ], next:[]}))], {input:{currentId:'b'}})
  const good = await run('m1')
  assert.equal(good.body,'甲。乙。丙。“原定五号”。“地点东门”。')
  const bad = await run('m2')
  assert.equal(bad.body,'甲。乙。丙。')
  assert.ok(bad.stats?.reasons.includes('invalid_citation'))
  assert.equal(bad.stats?.retracted,0)
})

test('内测整批审核：尾段不合格时零预览，整批合格时只审核并保存一次', async () => {
  const input = { currentId: 'b', batchDelivery: true }
  const opts = { input, side: side({ corrections: [correction] }) }
  const draft = () => answer(seg('按最新日期准备。','m2'),seg('留一天机动。','m2'))
  const bad = await play(base,[draft()],{...opts,guard: p => json({...pass(p),s:pass(p).s.slice(0,1)})})
  assert.equal(bad.out.source,'program')
  assert.equal(bad.displayed,'')
  assert.equal(bad.guards[0].segments.length,2)
  const ok = await play(base,[draft()],opts)
  assert.equal(ok.final.status,'done')
  assert.equal(ok.guards.length,1)
  assert.equal(ok.sent.guard[0].jsonObject,true)
  assert.equal(ok.sent.body[0].jsonObject,undefined)
  assert.equal(ok.sent.side[0].jsonObject,undefined)
  const schema = JSON.parse(ok.sent.guard[0].messages[0].content).output_schema
  assert.match(schema,/s: 长度 2 /)
  assert.match(schema,/q: null\nfq: null\nro: \[\]/)
  assert.equal(ok.displayed,'按最新日期准备。留一天机动。')
})
