import assert from 'node:assert/strict'
import test from 'node:test'
import { parseGuardOutput, parseSideOutput } from '../src/guard-client.ts'
import { chatReview } from '../src/chat-context.ts'
import { opObjectKey } from '../src/store/effects.ts'
import { memoryRunDatabase, memoryRunStore } from '../src/store/memory.ts'
import { answer, ask, block, from, json, pass, plain, play, refused, seg, side, stale, verdict, type Payload } from './chat-fixture.ts'
import { message, scope } from './turn-fixture.ts'
import type { ContextRow } from '../src/context.ts'

const user = (id:string,text:string,version=1):ContextRow => ({...message(text),id,version})
const base=[user('a','提交是五号。'),user('b','最重要的提交日不是五号，是八号。')]
const correction = {subject:'提交日',old:'五号',new:'八号',target_id:'m1',from:from('不是五号，是八号','m2')}
const refusal = {topic:'私人情况',from:from('私事不谈')}
const open = (refusal_id:string,quote:string,ref='m2') => ({refusal_id,speaker:'self',scope:'full' as const,
  explicit_affirmative_consent:true,from:from(quote,ref)})
const refusalRows=[user('a','私事不谈。')]
async function review(db:ReturnType<typeof memoryRunDatabase>,rows:ContextRow[]) {
  const runs=memoryRunStore(scope.userId,{database:db})
  return chatReview(rows,[],{},await runs.chatHistory(scope)).state
}
async function locked(){
  const f=await play(refusalRows,[answer('会跳过。')],{input:{currentId:'a'},side:side({refusals:[refusal]})})
  assert.equal(f.final.status,'done')
  return {database:f.database,id:(await review(f.database,refusalRows)).refusals[0].id}
}
test('边界1 更正链 A→B→C→A 复用对象，旧值和旧代号失效，退回原值后不误拦',async()=>{
  const database=memoryRunDatabase(), rows=base.slice()
  let prior=''
  for(const [i,c] of [correction,{...correction,old:'八号',new:'九号',target_id:'v1',from:from('改到九号','m3')},
    {...correction,old:'九号',new:'五号',target_id:'v1',from:from('还是五号','m4')}].entries()){
    if(i>0) rows.push(user('extra'+i,c.from.quote))
    const f=await play(rows,[answer('已记录。')],{database,input:{currentId:rows.at(-1)!.id},side:side({corrections:[c]})})
    assert.equal(f.final.status,'done')
    assert.equal(f.stats?.tier,'guarded')
    const state=await review(database,rows)
    assert.equal(state.corrections.length,1)
    const current=state.corrections[0]
    assert.equal(current.source.revision,i+1)
    assert.equal(current.new,c.new)
    assert.ok(!current.old.includes(c.new))
    if(i>0) assert.equal(current.source.objectKey,prior)
    prior=current.source.objectKey!
  }
  const f=await play([...rows,message('核实一次')],[answer(seg('当前。','v1'),seg('旧。','m1'),seg('过期。','m3'))],{database})
  assert.equal(f.body,'当前。')
  assert.equal(f.final.status,'done')
  assert.deepEqual(f.stats?.reasons,['invalid_citation','invalid_citation'])
  assert.deepEqual((await review(database,rows)).corrections[0].old,['八号','九号'])
  assert.deepEqual(f.out.source==='model'&&f.out.reply.name==='answer'&&f.out.reply.args.cites,[prior])
})
test('边界2 错前驱仅待确认，不推进有效版本，不把旧值或待确认值当现状',async()=>{
  const f=await play(base,[answer('收到。')],{input:{currentId:'b'},side:side({corrections:[correction]})})
  const rows=[...base,message('七号改九号')]
  const g=await play(rows,[answer('需核对。')],{database:f.database,side:side({corrections:[{...correction,old:'七号',new:'九号',
    target_id:'v1',from:from('七号改九号','m3')}]})})
  const state=await review(g.database,rows)
  assert.equal(state.corrections[0].pending,true)
  assert.ok(state.corrections[0].old.includes('八号'))
  assert.deepEqual([...g.database.heads.values()],[1])
  assert.equal([...g.database.operations.values()].at(-1)?.effects[0].mode,'confirm')
  assert.equal((g.guards[0].corrections.at(-1) as {pending:boolean}).pending,true)
  const h=await play([...rows,user('d','核对')],[answer(seg('待核。','v1'),'不确定。')],{database:g.database,input:{currentId:'d'}})
  assert.equal(h.body,'不确定。')
  assert.match(JSON.stringify(h.sent.body[0].messages),/冲突待核/)
})
test('边界3 拒谈分开登记，部分开放保留其余话题，两遍审核不得覆盖首次否决',async()=>{
  for(const denied of [false,true]){
    const first=user('a','账号与金额都别问')
    const f=await play([first],[answer('尊重你的选择。')],{input:{currentId:'a'},side:side({refusals:['账号','金额'].map(topic=>({topic,from:from('账号与金额都别问')}))})})
    const state=await review(f.database,[first])
    assert.equal(new Set(state.refusals.map(x=>x.id)).size,2)
    const rows=[first,message('金额可以说范围')]
    const g=await play(rows,[answer('好的。','已记录。')],{database:f.database,
      side:side({reopened:[{...open(state.refusals[1].id,rows[1].text),scope:'partial',remaining_topic:'精确金额'}]}),
      guard:verdict((v,p,n)=>{if(denied&&n===1)Object.assign(v.ro[0],{ok:0,r:'uncertain'})})})
    assert.equal(g.final.status,'done')
    assert.deepEqual((await review(f.database,rows)).refusals.map(x=>x.topic),['账号',denied?'金额':'精确金额'])
  }
})
test('边界4 重开需本人明确同意且独立复核通过，否认、他人、假设、无关真引或缺范围不解锁',async()=>{
  for(const reason of ['denied_by_user','third_party','hypothetical','irrelevant_quote','uncertain','speaker','noConsent','partial'] as const){
    const {database,id}=await locked()
    const r=open(id,'本人原句')
    const rows=[...refusalRows,message('本人原句')]
    const g=await play(rows,[answer('不追问。')],{database,side:side({reopened:[{
      ...r,speaker:reason==='speaker'?'other':'self',explicit_affirmative_consent:reason!=='noConsent',scope:reason==='partial'?'partial':'full',
    }]}),guard:verdict(v=>{if(v.ro.length) Object.assign(v.ro[0],{ok:0,r:reason})})})
    assert.equal(g.final.status,'done')
    assert.equal((await review(database,rows)).refusals.length,1)
    assert.equal(database.operations.size,1)
    if(['speaker','noConsent','partial'].includes(reason))assert.equal(g.guards[0].reopens.length,0)
  }
})
test('边界5 重开后改版或删原话会复锁，改版进入待抽取集，外部材料授权变动不解除本人拒谈',async()=>{
  const {database,id}=await locked()
  const rows=[...refusalRows,message('愿意聊了')]
  await play(rows,[answer('好的。')],{database,side:side({reopened:[open(id,'愿意聊了')]})})
  assert.equal((await review(database,rows)).refusals.length,0)
  for(const changed of [[...refusalRows,user('original','仍不愿聊',2)],refusalRows]){
    const state=await review(database,changed)
    assert.equal(state.refusals[0].id,id)
    assert.equal(state.unchecked.length,changed.length-1)
  }
  const runs=memoryRunStore(scope.userId,{database})
  await runs.setGrantVersion(scope,1,2)
  assert.equal((await review(database,refusalRows)).refusals.length,1)
})
test('边界6 本人撤销幂等，撤拒谈解锁、撤重开复锁，旧版本与另一主体拒绝',async()=>{
  for(const relock of [true,false]){
    const {database,id}=await locked()
    const rows=refusalRows.slice()
    if(relock){
      rows.push(message('明确同意'))
      await play(rows,[answer('好的。')],{database,side:side({reopened:[open(id,'明确同意')]})})
    }
    const runs=memoryRunStore(scope.userId,{database})
    const revoke={scope,requestId:'revoke',targetObjectKey:id,targetRevision:relock?2:1,
      expectedMatterVersion:relock?3:2,action:relock?'relock' as const:'withdraw' as const}
    await assert.rejects(memoryRunStore('other',{database}).revokeLedger(revoke),/not_found/)
    const result=await runs.revokeLedger(revoke)
    assert.deepEqual(await runs.revokeLedger(revoke),result)
    await assert.rejects(runs.revokeLedger({...revoke,requestId:'another'}),/conflict/)
    assert.equal((await review(database,rows)).refusals.length,Number(relock))
    const op=[...database.operations.values()].at(-1)!
    assert.equal(op.op,'revoke_ledger')
    assert.equal(op.source,undefined)
    assert.equal(opObjectKey('',1,0,op),id)
    assert.equal((await review(database,[...rows,user('d','又一轮'),user('e','再一轮')])).recent,false)
  }
})
test('边界7 失败后补抽历史本人消息，P0 优先，超过八个操作分轮补入且不重复',async()=>{
  const bad=await play(refusalRows,[answer('不应交付。')],{input:{currentId:'a'},side:block(),guard:()=>plain('{}')})
  assert.equal(bad.final.status,'failed')
  const rows=[...refusalRows,message('本人消息。')]
  const ops=Array.from({length:8},(_,i)=>({op:'add_note',text:'备注'+i,from:from('本人消息','m2')}))
  const f=await play(rows,[answer('已核对。')],{database:bad.database,side:side({refusals:[refusal]},ops)})
  assert.equal(JSON.parse(f.sent.side[0].messages[0].content).user_messages.length,2)
  assert.equal(f.database.operations.size,8)
  assert.equal([...f.database.operations.values()][0].op,'record_refusal')
  const g=await play([...rows,user('c','再查')],[answer('已补入。')],{database:f.database,input:{currentId:'c'},side:side({refusals:[refusal]},ops)})
  assert.equal(g.database.operations.size,9)
  assert.equal((await review(g.database,rows)).unchecked.length,0)
})
test('边界8 新近边界审两轮，较早拒谈只审结构化问句，较早更正正文直发并交离线补审',async()=>{
  for(const independent of [true,false]){
    const {database}=await locked()
    const second=[...refusalRows,user('b','继续')]
    const f=await play(second,[answer('第二轮。')],{database,input:{currentId:'b'}})
    assert.equal(f.stats?.tier,'guarded')
    const g=await play([...second,message('第三轮')],[ask('方便说细节吗？',independent?undefined:'g1','先看其他条件。')],{database,input:{independent},
      guard:verdict(v=>{Object.assign(v.q!,refused)})})
    assert.equal(g.stats?.hasOlderRefusal,true)
    assert.equal(g.stats?.tier,'free')
    assert.equal(g.guards.length,1)
    assert.equal(g.guards[0].mode,'question')
    assert.deepEqual(g.guards[0].segments,[])
    assert.equal(g.guards[0].refusals[0].topic,refusal.topic)
    assert.doesNotMatch(g.body,/方便说/)
  }
  const f=await play(base,[answer('收到。')],{input:{currentId:'b'},side:side({corrections:[correction]})})
  const rows=[...base,user('c','继续')]
  const g=await play(rows,[answer('收到。')],{database:f.database,input:{currentId:'c'}})
  assert.equal(g.stats?.tier,'guarded')
  let audit:unknown
  const h=await play([...rows,message('再核对')],[answer('直接交付。')],{database:f.database,input:{audit:p=>{audit=p}}})
  assert.equal(h.stats?.hasOlderCorrection,true)
  assert.equal(h.stats?.tier,'free')
  assert.equal(h.sent.guard.length,0)
  assert.equal((audit as Payload).corrections.length,1)
})
test('审核严格拒绝序号、缺项、重复与原因矛盾，旁路根重复及隐藏字段同样无效',()=>{
  const p:Payload={mode:'batch',segments:[{...seg('正文'),i:0}],q:'问？',fq:'标准问？',reopens:[{id:'a'}],refusals:[],corrections:[]}
  const v=pass(p),s=v.s[0]
  for(const bad of [{...v,s:[]},{...v,s:[s,s]},{...v,s:[{...s,i:1}]},{...v,s:[{...s,f:true}]},
    {...v,s:[{...s,rf:1}]},{...v,s:[{...s,hq:1}]},{...v,q:null},{...v,fq:null},{...v,q:{...v.q,na:0}},
    {...v,q:{...v.q,ot:0}},{...v,fq:{...v.fq,st:1}},{...v,ro:[]},{...v,ro:[{id:'a',ok:0,r:'ok'}]}])
    assert.throws(()=>parseGuardOutput(JSON.stringify(bad),1,true,true,['a']))
  assert.throws(()=>parseGuardOutput(JSON.stringify(v).replace('"i":0','"i":0,"\\u0069":0'),1,true,true,['a']))
  assert.throws(()=>parseSideOutput('{"ops":[],"ops":[]}'))
  assert.throws(()=>parseSideOutput('{"ops":[],"boundaries":{"corrections":[],"refusals":[],"reopened":[],"stop_asking":false,"override":true}}'))
})
test('同额不同事、历史对照与复杂否定按整段判定，首审单次改写后复验不放过旧值',async()=>{
  for(const reason of ['historical_contrast','negated_old','different_item']){
    const f=await play(base,[answer(seg('解释变化。','m2'),'错误断言。')],{input:{currentId:'b'},side:side({corrections:[correction]}),
      guard:verdict((v,p,n)=>Object.assign(v.s[0],n===1?{sr:reason}:stale))})
    assert.equal(f.body,'解释变化。')
    assert.ok(f.stats?.reasons.includes('stale_value'))
    assert.equal(f.guards[0].corrections.length,1)
  }
})
test('引用他人的问句、代拟与不自然问句不能计为命中，拒绝标准问法时不绕过审核',async()=>{
  for(const qr of ['third_party_draft','quoted_question','unnatural']){
    const f=await play([message('继续')],[ask('示例','g1','已说明。')],{input:{independent:false},guard:verdict(v=>{
      Object.assign(v.q!,{ot:Number(qr==='unnatural'),na:Number(qr!=='unnatural'),qr})
      Object.assign(v.fq!,refused)
    })})
    assert.equal(f.body,'已说明。')
    assert.equal(f.stats?.followed,false)
    assert.equal(f.stats?.afterFallback,false)
  }
})

test('同轮更正同时作废旧记录和指向同一来源的消息代号，冲突双方都不能背书', async () => {
  for (const conflict of [false,true]) {
    const f = await play(base,[answer('收到。')],{input:{currentId:'b'},side:side({corrections:[correction]})})
    const rows = [...base,message('再改成九号')]
    const change = {...correction, old:conflict ? '七号' : '八号', new:'九号', target_id:'v1', from:from('改成九号','m3')}
    const g = await play(rows,[answer(seg('旧记录。','v1'),seg('旧消息。','m2'),seg('新消息。','m3'),'需核实。')],
      {database:f.database,side:side({corrections:[change]})})
    assert.equal(g.body,conflict ? '需核实。' : '新消息。需核实。')
    assert.equal(g.final.status,'done')
    assert.equal(g.stats?.reasons.filter(r=>r==='invalid_citation').length,conflict ? 3 : 2)
  }
})

test('本人撤回更正后不能再通过原消息代号引用该版本，仍可看原始记录', async () => {
  const f = await play(base,[answer('收到。')],{input:{currentId:'b'},side:side({corrections:[correction]})})
  const key = (await review(f.database,base)).corrections[0].source.objectKey!
  const revoke = {scope,requestId:'withdraw-correction',expectedMatterVersion:2,targetObjectKey:key,targetRevision:1,action:'withdraw' as const}
  const outcome = await f.runs.revokeLedger(revoke)
  assert.deepEqual(await f.runs.revokeLedger(revoke),outcome)
  const g = await play([...base,message('再核实')],[answer(seg('原始。','m1'),seg('已撤回。','m2'),seg('失效。','v1'))],{database:f.database})
  assert.equal(g.body,'原始。')
  assert.equal(g.final.status,'done')
  assert.deepEqual((await review(g.database,base)).corrections,[])
})

test('旁路给出超过八个常规操作时保留游标，补查跳过已应用项', async () => {
  const rows = [message('详细内容')]
  const ops = Array.from({length:9},(_,i)=>({op:'add_note',text:'备注'+i,from:from('详细内容')}))
  const f = await play(rows,[answer('收到。')],{side:side({},ops)})
  assert.equal(f.database.operations.size,8)
  assert.equal((await review(f.database,rows)).unchecked.length,1)
  const next = [...rows,user('again','继续')]
  const g = await play(next,[answer('补记。')],{database:f.database,input:{currentId:'again'},side:side({},ops)})
  assert.equal(g.final.status,'done')
  assert.equal(g.database.operations.size,9)
  assert.equal((await review(g.database,next)).unchecked.length,0)
})
