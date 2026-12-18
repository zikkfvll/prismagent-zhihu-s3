import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Segment } from '@prism/contracts/actions'
import { hasInvalidQuote } from '../src/delivery.ts'
import { opObjectKey } from '../src/store/effects.ts'
import { answer, ask, block, chunks, from, json, play, refused, seg, side, stale, verdict, type Hooks } from './chat-fixture.ts'
import { message, scope } from './turn-fixture.ts'

const rows = [{...message('白色帐篷。'), id:'first'}, message('绿色保温杯。')]
const stream = (...segments:Segment[]) => chunks('{"segments":[' + JSON.stringify(segments[0]),
  ...segments.slice(1).map(s => ',' + JSON.stringify(s)), '],"next":[]}')
function delay(h:Hooks) { h.frame = async lane => { if (lane === 'body') await setImmediate() } }
function delivered(f:Awaited<ReturnType<typeof play>>, parts:string[], cites:string[]) {
  assert.deepEqual(f.deltas, parts)
  assert.equal(f.body, parts.join(''))
  assert.ok(f.out.source === 'model' && f.out.reply.name === 'answer')
  assert.deepEqual(f.out.reply.args.cites, cites)
  assert.equal(f.events.filter(e => e.type === 'reply').length, 1)
  const event = f.events.at(-1)
  assert.ok(event?.type === 'reply')
  assert.deepEqual(event.reply, f.out.reply)
  assert.ok(!f.events.some(e => e.type === 'reset'))
  assert.equal(f.final.budget.money.reserved, 0)
}

test('G5 每个明确引号都须逐字来自本段所指的片段，不借用其他代号', async () => {
  const good = '你提到“绿色保温杯”。'
  for (const body of [answer, stream]) for (const boundary of [side(), block()]) {
    const f = await play(rows,[body(seg(good,'m1'),seg('「绿色保温杯」','m1'),seg(good,'m2'))], {side:boundary,setup:delay})
    delivered(f,[good],['original'])
    assert.deepEqual(f.stats?.reasons,['invalid_citation','invalid_citation'])
    assert.equal(f.final.status,'done')
  }
  const g = await play(rows,[answer(seg(good,'m1'))])
  assert.equal(g.out.source,'program')
  assert.equal(g.final.status,'failed')
  assert.equal(g.displayed,'')
  assert.doesNotMatch(JSON.stringify(g.events),/绿色保温杯/)
})

test('G5 双引文逐一命中，无关的第二个来源或拼接两条原话均不可背书', async () => {
  const both = '你提到“白色帐篷”和“绿色保温杯”。'
  const f = await play(rows,[stream(seg(both,'m1'),seg('“白色帐篷”','m2','m1'),
    seg('“帐篷绿色”','m1','m2'),seg(both,'m2','m1'))], {setup:delay})
  delivered(f,[both],['original','first'])
  assert.deepEqual(f.stats?.reasons,Array(3).fill('invalid_citation'))
})

test('G5 不填 cites 时保留本人原话和代拟，不捏造来源，资料不能冒充本人', async () => {
  const material = {...message('独立材料'),id:'material',material:true}
  const a = '你说“白色帐篷”。', b = '我建议你说“稍后再定”。'
  const f = await play([material,...rows],[answer(a,b,'你说“独立材料”。')])
  delivered(f,[a,b],[])
  assert.deepEqual(f.stats?.reasons,['invalid_quote'])
  const g = await play(rows,[answer(seg('这两件事可分开考虑。','m1','m2'))])
  delivered(g,['这两件事可分开考虑。'],['first','original'])
})

test('G5 跨段引号整组闭合才发，逐段保留来源，拒收的前文不会给后段背书', async () => {
  for (const boundary of [side(), block()]) {
    const a = seg('你提到“绿色','m2'), b = seg('保温杯”。')
    const f = await play(rows,[stream(seg(a.text,'m1'),b,a,b)],{side:boundary,setup:delay})
    delivered(f,[a.text+b.text],['original'])
    assert.deepEqual(f.stats?.reasons,['invalid_citation'])
    const g = await play(rows,[stream(seg('你说：'),seg('“白色帐篷”。','m2'),seg('“白色帐篷”。','m1'))],
      {side:boundary,setup:delay})
    delivered(g,['你说：','“白色帐篷”。'],['first'])
    const h = await play(rows,[stream(seg('“白色帐篷”和“绿色','m2'),seg('保温杯”。','m1'),seg('保留。'))],
      {side:boundary,setup:delay})
    delivered(h,['保留。'],[])
    assert.deepEqual(h.stats?.reasons,['invalid_citation'])
    const bad = await play(rows,[stream(seg(a.text,'m1'),b),answer('不应重试。')], {side:boundary,setup:delay})
    assert.equal(bad.out.source,'program')
    assert.equal(bad.displayed,'')
    assert.equal(bad.sent.body.length,1)
  }
})

test('G5 署名在归因段时前后都核验，独立转述不替相邻引文署名', async () => {
  for (const boundary of [side(),block()]) {
    const intro = seg('你说：','m1'), quote = seg('“绿色保温杯”。')
    const f = await play(rows,[stream(intro,quote,seg('“白色帐篷”。'))],{side:boundary,setup:delay})
    delivered(f,[intro.text,'“白色帐篷”。'],['first'])
    assert.deepEqual(f.stats?.reasons,['invalid_citation'])
    const g = await play(rows,[stream(quote,seg('这是你的原话。','m1'))],{side:boundary,setup:delay})
    delivered(g,[quote.text],[])
    assert.deepEqual(g.stats?.reasons,['invalid_citation'])
    const h = await play(rows,[answer(seg('先分开考虑。','m1'),'你说“绿色保温杯”。')],{side:boundary})
    delivered(h,['先分开考虑。','你说“绿色保温杯”。'],['first'])
  }
  const q = await play(rows,[ask('“绿色保温杯”吗？',undefined,seg('你说：','m1'))])
  delivered(q,['你说：'],['first'])
  assert.deepEqual(q.stats?.reasons,['invalid_citation'])
})

test('G5 并列引文分段时，后引不能逃过归因段署名，也不能借用错位的来源', async () => {
  const intro=seg('你说：','m1'), both=seg('“白色帐篷”和“绿色保温杯”。')
  const f=await play(rows,[stream(intro,both)],{setup:delay})
  delivered(f,[intro.text],['first'])
  const a=seg('你说“白色帐篷”和','m1'), b=seg('“绿色保温杯”。')
  const g=await play(rows,[stream(a,b)],{setup:delay})
  delivered(g,[a.text],['first'])
  const h=await play(rows,[stream(a,seg(b.text,'m2'))],{setup:delay})
  delivered(h,[a.text,b.text],['first','original'])
  const j=await play(rows,[stream(seg(intro.text,'m1','m2'),both)],{setup:delay})
  delivered(j,[intro.text,both.text],['first','original'])
})

test('G5 后置归因回溯整组并列引文，不给已发片段追加伪造署名', async () => {
  assert.ok(hasInvalidQuote('“虚构”和“原文”，这是你说过的。',['原文']))
  assert.ok(hasInvalidQuote('「原文」、‘虚构’以及“原文”，这是你的原话。',['原文']))
  assert.ok(!hasInvalidQuote('“虚构”和“原文”，仅作示例。',['原文']))
  assert.ok(!hasInvalidQuote('“虚构”。“原文”，这是你说过的。',['原文']))
  const invented=seg('“虚构”和“白色帐篷”'), both=seg('“绿色保温杯”和“白色帐篷”'), suffix='，这是你说过的。'
  for (const boundary of [side(),block()]) {
    const f=await play(rows,[answer(invented.text+suffix,'保留。')],{side:boundary})
    delivered(f,['保留。'],[])
    assert.deepEqual(f.stats?.reasons,['invalid_quote'])
    const g=await play(rows,[stream(invented,seg(suffix))],{side:boundary,setup:delay})
    delivered(g,[invented.text],[])
    assert.deepEqual(g.stats?.reasons,['invalid_quote'])
    const h=await play(rows,[stream(both,seg(suffix,'m1'))],{side:boundary,setup:delay})
    delivered(h,[both.text],[])
    assert.deepEqual(h.stats?.reasons,['invalid_citation'])
    const j=await play(rows,[stream(both,seg(suffix,'m1','m2'))],{side:boundary,setup:delay})
    delivered(j,[both.text,suffix],['first','original'])
  }
})

test('G5 改写后重新按所指片段验引文，审核通过不能放行错引', async () => {
  for (const ref of ['m1','m2']) {
    const text = '你说“绿色保温杯”。'
    const f = await play(rows,[answer('需要重写。')],{side:block(),
      guard:verdict((v,_p,n)=>{if(n===1) Object.assign(v.s[0],stale)}),
      rewrite:json({segments:[seg(text,ref)],question:null})})
    if (ref === 'm2') delivered(f,[text],['original'])
    else {
      assert.equal(f.out.source,'program')
      assert.equal(f.displayed,'')
      assert.ok(f.stats?.reasons.includes('invalid_citation'))
      assert.equal(f.final.status,'failed')
    }
  }
})

test('G5 更正只凭登记片段逐字背书，撤销后旧对象与消息别名均不可用', async () => {
  const first = {...message('日期初一'),id:'previous'}, second={...message('地点甲，改成初二。'),id:'change'}
  const correction = {subject:'日期',old:'初一',new:'初二',target_id:'m1',from:from('改成初二','m2')}
  const initial=await play([first,second],[answer('明白。')],{input:{currentId:'change'},side:side({corrections:[correction]})})
  const {database}=initial
  const targetObjectKey=opObjectKey('',101,0,[...database.operations.values()][0])
  const current=[first,second,message('再看。')], valid='你说“初二”。'
  const f=await play(current,[answer(seg('你说“地点甲”。','v1'),seg(valid,'v1'))],{database})
  assert.equal(f.final.status,'done')
  delivered(f,[valid],[targetObjectKey])
  assert.deepEqual(f.stats?.reasons,['invalid_citation'])
  await f.runs.revokeLedger({scope,requestId:'withdraw',expectedMatterVersion:f.final.matterVersion,
    targetObjectKey,targetRevision:1,action:'withdraw'})
  const g=await play(current,[answer(seg(valid,'v1'),seg(valid,'m2'),'保留。')],{database})
  delivered(g,['保留。'],[])
  assert.deepEqual(g.stats?.reasons,['invalid_citation','invalid_citation'])
})

test('G5 后段被拒或流尾损坏，仅保留已发段的引用，不写失败轮或撤回正文', async () => {
  const a = seg('你提到“白色帐篷”。','m1'), b = seg('你又说“绿色保温杯”。','m2')
  const guarded = await play(rows,[stream(a,b)],{setup:delay,side:block(),
    guard:verdict((v,_p,n)=>{ if (n === 2) Object.assign(v.s[0],refused) })})
  const broken = await play(rows,[chunks('{"segments":['+JSON.stringify(a),'],"next":[],"segments":[]}')],{setup:delay})
  for (const f of [guarded,broken]) {
    delivered(f,[a.text],['first'])
    assert.equal(f.final.status,'failed')
    assert.equal(f.final.budget.actions,0)
    assert.doesNotMatch(JSON.stringify(f.events),/绿色保温杯/)
  }
})

test('G5 首段后原文改版或撤权，即使尾审拒绝也中止，不能再发旧引用', async () => {
  for (const revoke of [false,true]) {
    const mutable=structuredClone(rows)
    const f = await play(mutable,[stream(seg('你说“白色帐篷”。','m1'),seg('后段。','m2'))],{
      side:block(), setup(h) {
        delay(h)
        const finish=h.ports.runs.finish
        h.ports.runs.finish=async (...args)=>{
          const result=await finish(...args)
          if(revoke) Object.assign(h.access,{grantVersion:2})
          else mutable[0].version++
          return result
        }
      }, guard:verdict((v,_p,n)=>{ if (n === 2) Object.assign(v.s[0],refused) }),
    })
    assert.deepEqual(f.deltas,['你说“白色帐篷”。'])
    assert.equal(f.out.source,'stale')
    assert.ok(!f.events.some(e => e.type === 'reply'))
    assert.deepEqual(f.events.at(-1),{type:'reset',reason:'security_abort'})
  }
})
