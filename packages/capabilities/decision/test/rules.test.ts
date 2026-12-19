import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { Board, Config, Node, Version } from '@prism/contracts/decision'
import { adjust, blank, calculate, compare, configure, freeze, gate, parseDecision, profileReady, undo } from '../src/index.ts'

const raw = readFileSync(new URL('../../../../eval/fixtures/phase2/decisions.json',import.meta.url))
assert.equal(createHash('sha256').update(raw).digest('hex'),'140bebc21a0410dbf43aac3163f0bdf89b768542e3a53c7c69b76c65468dfb48')
const {scenarios} = JSON.parse(raw.toString()) as {scenarios:{id:string,config:Config,expectedWeeks:number[]}[]}
const scope = {userId:'u',matterId:'m',topicRevision:1}
const msg = {id:'m1',version:1}
for (const {id,config,expectedWeeks} of scenarios) {
  const [a,b] = config.conditions.map(c => c.id)
  test(id+' · 两关不能被进度、拒答或旧原话替代', () => {
    const current = {...config,basis:{messageId:msg.id,version:msg.version}}
    assert.equal(gate(scope,current,msg).ready,true)
    assert.equal(gate(scope,{...current,lean:'declined'},msg).ready,false)
    assert.equal(gate(scope,{...current,lean:'unsure'},msg).ready,false)
    assert.equal(gate(scope,{...current,assumption:''},msg).ready,false)
    assert.equal(gate(scope,current,{...msg,version:2}).stale,true)
    assert.equal(gate(scope,{...current,routes:config.routes.map(x=>({...x,accepted:false}))},msg).ready,false)
  })
  test(id+' · 未知影响、试算、锁定、撤销和修订各自隔离', () => {
    const s = blank()
    configure(s,config)
    adjust(s,a,0)
    adjust(s,b,0)
    const snapshot = freeze(s,'s')
    assert.equal(snapshot.result[0].weeks?.total,expectedWeeks[0])
    assert.equal(snapshot.result[0].weeks?.state,'fits')
    assert.ok(snapshot.result.some(r => r.lines.some(l => l.effect === null)))
    adjust(s,a,1)
    assert.equal(calculate(config,s.values)[0].weeks?.total,expectedWeeks[1])
    assert.equal(calculate(config,s.values)[0].weeks?.state,'over')
    adjust(s,a,null)
    assert.equal(calculate(config,s.values)[0].weeks?.total,null)
    assert.equal(snapshot.result[0].weeks?.total,expectedWeeks[0])
    adjust(s,a,1,'c1')
    adjust(s,a,0,'c2')
    assert.throws(()=>undo(s,'c1'))
    assert.throws(()=>adjust(s,a,1))
    undo(s,'c2')
    assert.equal(s.values[0].verified,1)
    undo(s,'c1')
    assert.equal(s.values[0].verified,null)
    assert.equal(s.values[0].value,null)
    const free = {...config,weekLimit:undefined,conditions:config.conditions.map(x => ({...x,weeks:undefined}))}
    assert.equal(calculate(free,s.values)[0].weeks,undefined)
  })
  test(id+' · 比较只取冻结结果，差异代号固定，反转端点后不可复用',()=>{
    const s = blank()
    configure(s,config)
    const draft = {stance:'暂缓',reason:'',next:'',declined:false}
    const first:Version = {...freeze(s,'a'),draft,number:1}
    const second:Version = {...freeze(s,'b'),draft,number:2}
    assert.deepEqual(compare(first,second,'v').diffs,[])
    second.draft = {...draft,stance:'确定'}
    const diff = compare(first,second,'v').diffs[0]
    assert.deepEqual(diff,compare(first,second,'new').diffs[0])
    assert.notEqual(diff.id,compare(second,first,'v').diffs[0].id)
    assert.equal(first.draft.stance,'暂缓')
  })
}
test('剖面生成同时要求算法 B 理解度达到 60%，结构门槛不能单独放行',()=>{
  const config = scenarios[0].config
  const current = {...config,basis:{messageId:msg.id,version:msg.version}}
  const status = gate(scope,current,msg)
  assert.equal(status.ready,true)
  assert.equal(profileReady(current,status,false),false)
  assert.equal(profileReady(current,status,true),true)
})
test('理解度达标后，缺倾向、前提或某条路线的理由仍可生成；没有可挂理由的条件或原话过期则不可',()=>{
  const config = scenarios[0].config, kept = config.conditions[0].reasonIds[0]
  const sparse = {...config,basis:{messageId:msg.id,version:msg.version},lean:null,assumption:'',
    reasons:config.reasons.filter(r=>r.id===kept),conditions:[{...config.conditions[0],reasonIds:[kept]}]}
  const status = gate(scope,sparse,msg)
  assert.equal(status.ready,false)
  assert.equal(profileReady(sparse,status,true),true)
  assert.equal(profileReady(sparse,status,false),false)
  assert.equal(profileReady({...sparse,conditions:[]},status,true),false)
  assert.equal(profileReady(sparse,{...status,stale:true},true),false)
})

test('命令只接受结构明确的本人输入',()=>{
  const config = scenarios[0].config
  const valid = {kind:'decision_init',config,text:'开始',topic:1,expectedVersion:0,requestId:'x'}
  assert.deepEqual(parseDecision(valid),valid)
  for (const bad of [
    {owner:'x'}, {config:{...config,extra:1}},
    {config:{...config,conditions:config.conditions.map(x=>({...x,options:['甲','甲 ']}))}},
    {config:{...config,routes:[config.routes[0],config.routes[0]]}},
    {config:{...config,conditions:config.conditions.map(x=>({...x,reasonIds:['wrong']}))}},
    {kind:'decision_run',purpose:'changes',authorize:false},
  ]) assert.throws(()=>parseDecision({...valid,...bad}))
})

test('未取值、未选中、同名选项与 Unicode 文本按各自所属的条件和路线逐项比较',()=>{
  const s=blank()
  const c=structuredClone(scenarios[0].config)
  c.conditions[1].options=[...c.conditions[0].options]
  configure(s,c)
  const draft={stance:'待核实',reason:'',next:'',declined:false}
  const old:Version={...freeze(s,'before'),draft,number:1}
  const changed:Version={...freeze(s,'after'),draft,number:2}
  const diff=()=>compare(old,changed,'view').diffs
  assert.deepEqual(diff(),[])
  const [a,b]=changed.config.conditions
  b.options[1]='一周后再看 🧭'
  assert.deepEqual(diff().map(d=>[d.before,d.after]),[[a.options[1],b.options[1]]])
  assert.ok(diff()[0].field.includes(b.label))
  assert.ok(!diff()[0].field.includes(a.label))
  assert.equal(changed.values[1].value,null)
  b.options[1]=a.options[1]
  b.reasonIds=[...a.reasonIds]
  assert.deepEqual(diff().map(d=>!!d.after),[false,true])
  assert.ok(diff().every(d=>d.field.includes(b.label) && d.field.includes('关联理由')))
  b.reasonIds=[...old.config.conditions[1].reasonIds]
  const effects=a.effects!
  effects[0].values[0]=null
  effects[1].values[0]='against'
  assert.equal(diff().length,2)
  assert.deepEqual(diff().map(d=>d.after),['未知','不利'])
  for (const [i,item] of diff().entries()) {
    const route=c.routes.find(r=>r.id===effects[i].routeId)!
    assert.ok(item.field.includes(route.label) && item.field.includes(a.label) && item.field.includes(a.options[0]))
  }
  a.effects=effects.slice(1)
  assert.ok(diff().some(d=>d.after===null && d.before==='有利'))
  assert.equal(old.config.conditions[0].effects?.[0].values[0],'favor')
})

test('进实验室、加变量、改名或删除条件都不清空剖面；路线、理由、倾向或依据变了才作废',()=>{
  const config={...structuredClone(scenarios[0].config),basis:{messageId:msg.id,version:msg.version}}
  const [a,b]=config.conditions
  const node=(id:string,basisKind:Node['basisKind'],basis:string[],conditionId?:string):Node=>
    ({id,text:id,basisKind,basis,conditionId,selectable:!!conditionId,...(conditionId && {review:{verdict:'pass',support:'',counter:'',scope:'',reason:''}})})
  const pair=(prefix:string,basis:string[])=>[a,b].map((c,i)=>node(prefix+i,'node',[...basis.map(x=>x+i)],c.id))
  const board:Board={id:'board',runId:'run',missing:[a.label+'的关联仍需核查'],layers:[
    {kind:'claim',nodes:[node('claim','message',[msg.id])]},{kind:'assumption',nodes:[node('premise','assumption',['assumption'])]},
    {kind:'evidence',nodes:[node('why0','reason',['r']),node('why1','reason',['q'])]},
    {kind:'blind',nodes:pair('blind',['why'])},{kind:'variable',nodes:pair('var',['blind'])}]}
  const after=(next:Config)=>{
    const s=blank()
    configure(s,structuredClone(config))
    s.board=structuredClone(board)
    s.research=[]
    assert.equal(configure(s,next),!!s.board)
    assert.equal(!!s.research,!!s.board)
    return s.board
  }
  const layer=(x:Board|undefined,i:number)=>x!.layers[i].nodes
  assert.deepEqual(after(structuredClone(config)),board)
  assert.deepEqual(after({...config,variables:[{id:'v',label:'新变量',kind:'binary',initial:null,value:null}] as unknown as Config['variables']}),board)
  const renamed=after({...config,conditions:[{...a,label:'换个名字'},b]})
  assert.deepEqual(layer(renamed,4).map(n=>[n.text,n.selectable,!!n.review]),[['换个名字',false,false],['var1',true,true]])
  assert.deepEqual(renamed!.missing,['换个名字已由你修改，尚未重新核查'])
  const removed=after({...config,conditions:[b]})
  assert.deepEqual([3,4].map(i=>layer(removed,i).map(n=>n.id)),[['blind1'],['var1']])
  assert.deepEqual(removed!.missing,[])
  assert.deepEqual(layer(after({...config,conditions:[]}),4),[])
  for (const next of [{...config,lean:'unsure'},{...config,assumption:'另一个前提'},{...config,basis:{messageId:'m2',version:1}},
    {...config,routes:config.routes.map((r,i)=>i?r:{...r,label:'另一条路'})},{...config,conditions:[{...a,reasonIds:[]},b]}]) assert.equal(after(next),undefined)
})
