import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { Model } from '@prism/model'
import { fixture, first } from '../testing/wiring.ts'
import { answer, from, play, side } from '../../../packages/agent-core/test/chat-fixture.ts'
import { message, row } from '../../../packages/agent-core/test/turn-fixture.ts'
import { foldLedger } from '../src/routes/ledger.ts'

test('普通笔记不消除路线缺口，直录理由的归属仍须确认', () => {
  const scope = {userId:'owner',matterId:'test',topicRevision:1}
  const messages = ['买房还是租房', '买房要查政策', '方便以后换城市'].map((text,i) => ({id:String(i), version:1, text}))
  const source = (i:number) => ({id:String(i), version:1, quote:messages[i].text, start:0, end:messages[i].text.length})
  const step = (runId:string, ops:unknown[]) => ({runId, stepNo:101, result:JSON.stringify({ops})})
  const steps = [step('start', ['买房','租房'].map(label => ({op:'add_route',args:{label},source:source(0),effects:[{part:'content',mode:'confirm'}]}))),
    step('note', [{op:'add_note',args:{text:messages[1].text},source:source(1),effects:[{part:'content',mode:'direct'}]}])]
  const before = foldLedger(scope,messages,[],{},steps)
  assert.equal(before.progress.readiness,0)
  const route = before.ledger.routes[1].id
  const result = foldLedger(scope,messages,[],{},[...steps,step('reply', [{op:'add_reason',args:{text:messages[2].text,route},
    source:source(2),effects:[{part:'content',mode:'direct'},{part:'assignment',mode:'confirm'}]}])])
  assert.equal(result.progress.readiness,0.333)
  assert.equal(result.ledger.reasons[1].status,'pending')
  assert.ok(result.known.includes('reason:' + route))
  assert.equal(result.progress.ready,false)
})

type SideOut = { ops: unknown[], cov: unknown[] }
type Payload = { user_messages: { ref: string, text: string }[] }

// 侧车道按本轮本人消息给出操作与维度覆盖；脚本只依据代号与原话，不读隐藏真值。
function sideModel(plan: (p: Payload) => SideOut): Model {
  return {
    async *generate(req) {
      const payload = JSON.parse(req.messages[0].content) as Payload
      const out = plan(payload)
      yield { type: 'text_delta' as const, text: JSON.stringify({
        boundaries: { corrections: [], refusals: [], reopened: [], stop_asking: false }, ...out }) }
      yield { type: 'usage' as const, providerRequestId: randomUUID(), usage: { inputMissTokens: 40, inputHitTokens: 0, outputTokens: 20 } }
      yield { type: 'done' as const, stopReason: 'stop' as const }
    },
    discardReasoning() {},
  }
}

test('快照进度按六维度汇总：已说倾向计入，同义路线不重复，充分信息多轮单调上升到门槛，改答后下降', async t => {
  const script: ((p: Payload) => SideOut)[] = [
    p => { const r = p.user_messages.at(-1)!.ref; return {
      ops: [{ op: 'add_route', label: '回老家石家庄', from: { ref: r, quote: '要不要从北京回老家石家庄' } },
        { op: 'add_route', label: '留在北京', from: { ref: r, quote: '还是留在北京' } }],
      cov: [['p', 3, r, '要不要从北京回老家石家庄', '回乡还是留京'], ['c', 3, r, '月薪一万二', '月薪一万二']] } },
    p => { const r = p.user_messages.at(-1)!.ref; return {
      ops: [{ op: 'add_route', label: '回石家庄', from: { ref: r, quote: '回石家庄' } },
        { op: 'set_fact', slot: 'limit', value: '存款十五万', from: { ref: r, quote: '存款十五万' } }],
      cov: [['c', 3, r, '房租每月四千', '房租四千'], ['v', 2, r, '父母年纪大了', '照顾父母']] } },
    p => { const r = p.user_messages.at(-1)!.ref; return {
      ops: [{ op: 'add_reason', text: '能陪父母', from: { ref: r, quote: '能陪父母' } }],
      cov: [['l', 3, r, '更倾向回老家石家庄', '倾向回乡'], ['v', 3, r, '能陪父母', '陪伴父母']] } },
    p => { const r = p.user_messages.at(-1)!.ref; return { ops: [],
      cov: [['v', 2, r, '最怕回去找不到合适的工作', '怕找不到工作'], ['a', 3, r, '那边能找到月薪八千的运营岗', '能找到八千岗位']] } },
    p => { const r = p.user_messages.at(-1)!.ref; return { ops: [],
      cov: [['u', 2, r, '不确定石家庄的薪资水平', '当地薪资不明'], ['a', 2, r, '女朋友愿意一起去', '伴侣同去']] } },
    p => { const r = p.user_messages.at(-1)!.ref; return { ops: [],
      cov: [['c', 2, r, '年底前要定下来', '年底前定'], ['l', 2, r, '回去生活成本低', '成本低']] } },
  ]
  let turn = 0
  const f = await fixture(t, { modelFor(ctx) { return ctx.lane === 'side' ? sideModel(script[turn++] ?? (() => ({ ops: [], cov: [] }))) : undefined } }, false)
  const texts = [
    '我在北京做运营，月薪一万二，纠结要不要从北京回老家石家庄，还是留在北京？',
    '想回石家庄是因为父母年纪大了。房租每月四千，存款十五万。',
    '我更倾向回老家石家庄，能陪父母。',
    '最怕回去找不到合适的工作，我的打算是那边能找到月薪八千的运营岗。',
    '我不确定石家庄的薪资水平，女朋友愿意一起去。',
    '年底前要定下来，回去生活成本低。',
  ]
  const curve: number[] = []
  let snap = await (async () => {
    const r = await f.send({ ...first, text: texts[0] })
    assert.equal(r.source, 'model')
    return f.snapshot()
  })()
  curve.push(snap.progress.understanding)
  for (let i = 1; i < texts.length; i++) {
    const r = await f.send({ kind: 'chat', requestId: 'turn' + i, expectedVersion: snap.version, text: texts[i] })
    assert.equal(r.source, 'model', 'turn ' + i + ' ' + JSON.stringify(r).slice(0, 300))
    snap = await f.snapshot()
    curve.push(snap.progress.understanding)
  }
  if (process.env.T2C_DEBUG) console.log(curve.join(','), JSON.stringify(snap.progress))
  for (let i = 1; i < curve.length; i++) assert.ok(curve[i] >= curve[i - 1], 'monotonic ' + curve)
  assert.ok(curve[0] < 60 && curve.at(-1)! >= 60, 'reaches gate ' + curve)
  assert.equal(snap.progress.ready, true)
  // 第二轮「回石家庄」与已有「回老家石家庄」同义，不另起一条。
  assert.deepEqual(snap.ledger.routes.map((r: { label: string }) => r.label), ['回老家石家庄', '留在北京'])
  const lean = snap.progress.dimensions.find((d: { key: string }) => d.key === 'lean')
  assert.equal(lean.level, 3)
  assert.ok(lean.points.includes('倾向回乡'))
  assert.ok(snap.progress.dimensions.every((d: { points: string[] }) => d.points.every(p => p.length <= 14)))
  assert.equal(typeof snap.progress.coverage, 'number')
  assert.ok(snap.progress.readiness === null || snap.progress.readiness >= 0)
  assert.deepEqual(snap.progress.blockers, [])
  assert.ok(snap.progress.missing.every((x: string) => x.startsWith('还可以补充：')))
  // 改答第一条后，依赖旧版原话的证据失效，进度下降。
  await f.send({ kind: 'edit', requestId: 'edit-start', topic: 1, expectedVersion: snap.version, messageId: 'start', sourceVersion: 1,
    text: '我在北京做运营。' })
  const edited = await f.snapshot()
  assert.ok(edited.progress.understanding < curve.at(-1)!, edited.progress.understanding + ' < ' + curve.at(-1))
})

test('倾向改口能唯一对应路线时挂到该路线，对不上时只留待确认文字', () => {
  const scope = {userId:'owner',matterId:'test',topicRevision:1}
  const messages = ['报班还是暂不报班', '我倾向报班', '改主意了，暂不报班'].map((text,i) => ({id:String(i), version:1, text}))
  const source = (i:number) => ({id:String(i), version:1, quote:messages[i].text, start:0, end:messages[i].text.length})
  const step = (runId:string, ops:unknown[]) => ({runId, stepNo:101, result:JSON.stringify({ops})})
  const start = step('start', ['报班','暂不报班'].map(label => ({op:'add_route',args:{label},source:source(0),effects:[{part:'content',mode:'confirm'}]})))
  const [yes] = foldLedger(scope,messages,[],{},[start]).ledger.routes
  const steps = [start, step('lean', [{op:'set_lean',args:{route:yes.id},source:source(1),effects:[{part:'content',mode:'direct'}]}])]
  for (const [value,lean] of [['暂不报班',[false,true]],['再看看',[false,false]]] as const) {
    const {ledger} = foldLedger(scope,messages,[],{},[...steps, step('fix', [{op:'record_correction',
      args:{subject:'倾向',slot:'lean',old_value:'报班',new_value:value},source:source(2),effects:[{part:'content',mode:'direct'}]}])])
    assert.deepEqual(ledger.routes.map(r => r.lean),lean)
    const fact = ledger.facts.find(f => f.slot === 'lean')!
    assert.equal(fact.text,value)
    assert.equal(fact.status,lean.some(Boolean) ? 'confirmed' : 'pending')
  }
})

test('单独提到路线的未归属理由不提高就绪度，不能关闭路线缺口',()=>{
  const scope = {userId:'owner',matterId:'test',topicRevision:1}
  const messages = ['骑车还是坐地铁','同事说骑车省钱'].map((text,i)=>({id:String(i),version:1,text}))
  const source = (i:number) => ({...messages[i],quote:messages[i].text,start:0,end:messages[i].text.length})
  const step = (runId:string,ops:unknown[])=>({runId,stepNo:101,result:JSON.stringify({ops})})
  const start = step('start',['骑车','坐地铁'].map(label=>({op:'add_route',args:{label},source:source(0),effects:[{part:'content',mode:'confirm'}]})))
  const before = foldLedger(scope,messages,[],{},[start])
  const after = foldLedger(scope,messages,[],{},[start,step('reply',[{op:'add_reason',args:{text:'骑车省钱'},source:source(1),
    effects:[{part:'content',mode:'confirm'}]}])])
  assert.equal(after.progress.readiness,before.progress.readiness)
  assert.equal(after.ledger.reasons[0].routeId,undefined)
  assert.deepEqual(after.known,before.known)
})

test('新增另一条路线时，错误的表态、未定标记和更正不能覆盖原倾向', async () => {
  const messages = ['我在想今年报名在职研究生，还是先不报。','我倾向今年就报名，前提是主管同意我周末固定休息。',
    '另一个选择是先考公司内部的研发助理，不读研。'].map((text,i)=>({...message(text),id:'msg'+i}))
  const steps: {runId:string,stepNo:number,result:string}[] = []
  let database: Awaited<ReturnType<typeof play>>['database'] | undefined
  const snapshot = () => foldLedger(row.scope,messages,[],{},steps).ledger
  // 和 live chat 一样，只将上一轮投影中的有效路线以冻结代号提供给旁路。
  for (const [i,current] of messages.entries()) {
    const routes = snapshot().routes.map(r => ({...row,kind:'route' as const,id:r.id,text:r.label,pending:true}))
    const quote = (q:string) => from(q,'m'+(i+1))
    const added = quote('另一个选择是先考公司内部的研发助理')
    const script = i===0 ? side({},['今年报名在职研究生','先不报'].map(label=>({op:'add_route',label,from:quote(label)})))
      : i===1 ? side({},[{op:'set_lean',route:'r1',from:quote('我倾向今年就报名')}])
      : side({corrections:[{subject:'倾向',slot:'lean',old:'今年报名在职研究生',new:'先不报',from:added}]},
        [{op:'set_lean',route:'r2',from:added},{op:'mark',slot:'lean',status:'unsure',from:quote('不读研')},
         {op:'add_route',label:'先考公司内部的研发助理',from:added}])
    const f = await play([...routes,...messages.slice(0,i+1)],[answer('先核对安排。')],
      {database,input:{riskStreaming:true,currentId:current.id},side:script})
    database=f.database
    assert.equal(f.out.source,'model')
    const entry=(await f.runs.chatHistory(row.scope)).at(-1)!
    steps.push({runId:'run'+i,stepNo:101,result:JSON.stringify(entry)})
    const ledger=snapshot()
    if (i) assert.deepEqual(ledger.routes.filter(r=>r.lean).map(r=>r.label),['今年报名在职研究生'])
    if (i===2) {
      assert.equal(ledger.routes.length,3)
      assert.equal(ledger.corrections.length,0)
      assert.equal(ledger.facts.find(f=>f.slot==='lean')?.source?.messageId,messages[1].id)
    }
  }
})
