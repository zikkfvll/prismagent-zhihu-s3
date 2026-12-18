import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { accounts, blocker, fixture, quick, scenarios } from '../testing/decisions.ts'

for (const x of scenarios) {
  test(x.id+' · S4 与 T13-01、02 冻结前零费用，超时后仍可核实、撤销和复算',async t=>{
    let count=0
    const f=await fixture(t,{async beforeExpert(name) {
      assert.equal(name,'experiment')
      if (++count===2) throw new DOMException('timeout','TimeoutError')
    }})
    const m=f.matter()
    await m.init(x)
    const [a,b]=x.config.conditions.map(c=>c.id)
    const set=(conditionId:string,value:0|1|null)=>m.send({kind:'decision_value',conditionId,value})
    await set(a,0)
    await set(b,0)
    assert.equal((await m.view()).result[0].weeks?.total,x.expectedWeeks[0])
    await set(a,1)
    const trial=(await m.view()).result
    assert.equal(trial[0].weeks?.total,x.expectedWeeks[1])
    assert.equal(trial[0].weeks?.state,'over')
    const frozen=await m.send({kind:'decision_freeze'})
    const {rows}=await sql`select * from agent_run where matter_id=${m.id}`.execute(f.db())
    assert.equal(rows.length,0)
    assert.equal(count,0)
    await set(a,null)
    assert.equal((await m.view()).result[0].weeks?.total,null)
    const explain={...quick,purpose:'experiment',scenarioId:frozen.id}
    assert.equal((await m.send(explain)).status,'done')
    const first=await m.view()
    const scenario=first.scenarios[0]
    assert.deepEqual(scenario.result,trial)
    assert.equal(scenario.explanation?.length,trial.flatMap(x=>x.lines).length)
    assert.ok(scenario.explanation?.every(item=>trial.some(r=>r.routeId===item.routeId && r.lines.some(l=>l.conditionId===item.conditionId))))
    assert.equal((await accounts(f.db(),first.task!)).calls,1)
    await set(a,1)
    const correction=await m.send({kind:'decision_correct',conditionId:a,value:0})
    assert.equal((await m.post({kind:'decision_value',conditionId:a,value:1})).status,409)
    assert.equal((await m.view()).result[0].weeks?.total,x.expectedWeeks[0])
    const second=await m.send({kind:'decision_freeze'})
    assert.equal((await m.send({...explain,scenarioId:second.id})).status,'partial')
    const timeout=await m.view()
    assert.equal(timeout.scenarios[1].explanation,undefined)
    assert.equal(timeout.scenarios[1].result[0].lines[0].basis,'fact')
    assert.equal(timeout.task?.budget.pending,16000)
    assert.equal((await accounts(f.db(),timeout.task!)).calls,1)
    const undo={kind:'decision_undo',correctionId:correction.id}
    await m.send(undo)
    assert.equal((await m.post(undo)).status,409)
    assert.deepEqual((await m.view()).result,trial)
    const free={...x.config,weekLimit:undefined,conditions:x.config.conditions.map(c=>({...c,weeks:undefined}))}
    await m.send({kind:'decision_configure',config:free})
    assert.ok((await m.view()).result.every(r=>!('weeks' in r)))
    assert.equal(count,2)
  })

  test(x.id+' · S8 与 T13-08 同键存版，S6 本人分类优先、撤权后的迟到结果仅计费',async t=>{
    const pause=blocker()
    let calls=0
    const f=await fixture(t,{async beforeExpert(role) {
      assert.equal(role,'changes')
      if (++calls===2) await pause.hold()
    }})
    const m=f.matter()
    await m.init(x)
    await m.send({kind:'decision_draft',...x.draft})
    await m.send({kind:'decision_decline'})
    const declined=await m.view()
    assert.deepEqual(declined.draft,{...x.draft,declined:true})
    assert.equal(declined.versions.length,0)
    const save={kind:'decision_save',requestId:randomUUID(),expectedVersion:m.version()}
    const [left,repeated]=await Promise.all([m.send(save),m.send(save)])
    assert.deepEqual(left,repeated)
    assert.equal(left.number,1)
    await f.restart()
    assert.deepEqual(await m.send(save),left)
    const frozen=(await m.view()).versions[0]
    assert.equal(frozen.draft.declined,false)
    assert.equal(frozen.draft.stance,x.draft.stance)
    await m.send({kind:'decision_draft',...x.draft,stance:x.alternative})
    const right=await m.send({kind:'decision_save'})
    assert.equal(right.number,2)
    assert.deepEqual(await m.send(save),left)
    const pair=await m.view()
    assert.deepEqual(pair.versions[0],frozen)
    assert.equal(pair.versions.length,2)
    assert.notEqual(pair.versions[0].draft.stance,pair.versions[1].draft.stance)
    const comparison=await m.send({kind:'decision_compare',leftId:left.id,rightId:right.id})
    const diff=(await m.view()).comparison!.diffs[0]
    assert.equal(diff.before,x.draft.stance)
    assert.equal(diff.after,x.alternative)
    assert.equal(diff.choice,undefined)
    const ask={...quick,purpose:'changes',comparisonId:comparison.id,authorize:true}
    assert.equal((await m.post({...ask,authorize:false})).status,400)
    assert.equal(calls,0)
    assert.equal((await m.send(ask)).status,'done')
    const suggestion=(await m.view()).comparison!.diffs[0]
    assert.ok(suggestion.suggestion)
    assert.equal(suggestion.choice,undefined)
    const choice=suggestion.suggestion==='fact'?'other':'fact'
    await m.send({kind:'decision_classify',comparisonId:comparison.id,diffId:diff.id,choice})
    const late=m.send(ask)
    await pause.started
    const running=(await m.view()).task!
    assert.equal(running.budget.reserved,16000)
    await m.send({kind:'decision_revoke',runId:running.runId})
    pause.open()
    assert.equal((await late).status,'cancelled')
    const revoked=await m.view()
    assert.deepEqual(revoked.versions,pair.versions)
    assert.equal(revoked.comparison?.authorized,false)
    assert.deepEqual(revoked.comparison?.diffs,[{...diff,choice}])
    assert.equal((await accounts(f.db(),revoked.task!)).calls,1)
    assert.ok(revoked.task!.budget.settled>0)
    assert.equal(calls,2)
    await m.send({kind:'decision_delete_version',versionId:left.id})
    assert.equal((await m.view()).comparison,undefined)
    assert.equal((await m.post({kind:'decision_compare',leftId:left.id,rightId:right.id})).status,409)
  })

  test(x.id+' · T13-04 仅本人同意的一条历史条件可用，撤回中断解释，来源删除清理冻结副本',async t=>{
    const pause=blocker()
    const f=await fixture(t,{beforeExpert:async()=>pause.hold()})
    const source=f.matter(), target=f.matter()
    const [first,second]=x.config.conditions
    await source.init(x)
    await source.send({kind:'decision_correct',conditionId:first.id,value:1})
    await source.send({kind:'decision_draft',...x.draft})
    const saved=await source.send({kind:'decision_save'})
    const grant={kind:'decision_history_grant',sourceMatterId:source.id,sourceTopic:1,versionId:saved.id,conditionId:first.id}
    const clean={...x.config,conditions:[second]}
    const outsider=f.matter(randomUUID(),await f.session())
    await outsider.init(x,clean)
    assert.equal((await outsider.view()).history.length,0)
    assert.equal((await outsider.post(grant)).status,404)
    await target.init(x,clean)
    const directory=await target.view()
    assert.deepEqual(directory.history[0].conditions.map(c=>c.id),[first.id,second.id])
    assert.equal(directory.references.length,0)
    const ref=await target.send(grant)
    const use={kind:'decision_history_use',referenceId:ref.id}
    await target.send(use)
    assert.equal((await target.post(use)).status,409)
    const active=await target.view()
    assert.deepEqual(active.values.find(v=>v.referenceId===ref.id),{conditionId:ref.id,referenceId:ref.id,value:1,verified:null})
    assert.equal(active.config?.conditions[1].effects,undefined)
    const frozen=await target.send({kind:'decision_freeze'})
    await target.send({kind:'decision_draft',...x.draft})
    const copied=await target.send({kind:'decision_save'})
    assert.equal((await source.post({...grant,sourceMatterId:target.id,versionId:copied.id,conditionId:ref.id})).status,403)
    const explain={...quick,purpose:'experiment',scenarioId:frozen.id}
    const late=target.send(explain)
    await pause.started
    await target.send({kind:'decision_history_revoke',referenceId:ref.id})
    pause.open()
    assert.equal((await late).status,'cancelled')
    const withdrawn=await target.view()
    assert.equal(withdrawn.scenarios[0].readOnly,true)
    assert.equal(withdrawn.scenarios[0].explanation,undefined)
    assert.equal(withdrawn.versions[0].readOnly,true)
    assert.equal(withdrawn.config?.conditions.some(c=>c.id===ref.id),false)
    assert.equal((await target.post(explain)).status,409)
    await source.send({kind:'decision_delete_version',versionId:saved.id})
    await f.restart()
    const fresh=await target.view()
    assert.equal(fresh.scenarios.length,0)
    assert.equal(fresh.versions.length,0)
    assert.equal(fresh.references.length,0)
    assert.equal(fresh.history.length,0)
    assert.ok(!JSON.stringify(fresh).includes(first.label))
    assert.equal((await target.post(use)).status,404)
  })
}

for (const x of scenarios) test(x.id+' · 版本与当前草稿只做对照，拒存、试算撤销和撤权都不能生成或复活历史',async t=>{
  const f=await fixture(t), m=f.matter()
  const opened=await m.init(x)
  await m.send({kind:'decision_draft',...x.draft})
  const left=await m.send({kind:'decision_save'})
  const view=await m.view()
  const compare={kind:'decision_compare',leftId:left.id,rightId:'current'}
  const alike=await m.send(compare)
  const ask={...quick,purpose:'changes',authorize:true}
  assert.deepEqual((await m.view()).comparison!.diffs,[])
  assert.equal((await m.post({...ask,comparisonId:alike.id})).status,409)
  await m.send({kind:'decision_draft',...x.draft,stance:x.alternative})
  await m.send({kind:'decision_decline'})
  const pair=await m.send(compare)
  const current=await m.view()
  assert.equal(current.comparison?.rightId,'current')
  assert.equal(current.comparison?.diffs[0].after,x.alternative)
  assert.equal(current.comparison?.diffs[0].before,x.draft.stance)
  assert.equal(current.draft?.declined,true)
  assert.equal(current.task,undefined)
  assert.deepEqual(current.versions,view.versions)
  const accepted=await m.send({...ask,comparisonId:pair.id})
  const suggestion=(await m.view()).comparison!.diffs[0]
  assert.ok(suggestion.suggestion)
  await m.send({kind:'decision_classify',comparisonId:pair.id,diffId:suggestion.id,choice:'other'})
  assert.equal((await m.view()).comparison?.diffs[0].choice,'other')
  await m.send({kind:'decision_revoke',runId:accepted.runId})
  assert.equal((await m.view()).comparison,undefined)
  const first=await m.send(compare)
  const correction=await m.send({kind:'decision_correct',conditionId:x.config.conditions[0].id,value:1})
  assert.equal((await m.view()).comparison,undefined)
  assert.equal((await m.post({...ask,comparisonId:first.id})).status,409)
  await m.send(compare)
  await m.send({kind:'decision_undo',correctionId:correction.id})
  assert.equal((await m.view()).comparison,undefined)
  await m.send(compare)
  await m.send({kind:'decision_draft',...x.draft,reason:'🧭'+x.draft.reason})
  assert.equal((await m.view()).comparison,undefined)
  await m.send(compare)
  await m.send({kind:'edit',messageId:opened.requestId,sourceVersion:1,text:x.revision})
  await f.restart()
  const stale=await m.view()
  assert.equal(stale.comparison,undefined)
  assert.deepEqual(stale.versions,view.versions)
  assert.equal((await m.post(compare)).status,409)
  const {rows}=await sql<{payload:string}>`select payload from decision_version where matter_id=${m.id}`.execute(f.db())
  assert.equal(rows.length,1)
  assert.equal(JSON.parse(rows[0].payload).draft.stance,x.draft.stance)
})

test('未授权目录只列条件名；获准后仅提示有无周数，调整目标配置不丢失未用授权',async t=>{
  const x=scenarios[0]
  const f=await fixture(t)
  const source=f.matter(),target=f.matter()
  const {weekLimit,...rest}=x.config
  const free={...rest,conditions:rest.conditions.map(({weeks,...c})=>c)}
  await source.init(x,free)
  await source.send({kind:'decision_draft',...x.draft})
  const saved=await source.send({kind:'decision_save'})
  const opening=await target.init(x,{...x.config,conditions:x.config.conditions.slice(1)})
  const {history}=await target.view()
  assert.deepEqual(history[0].conditions,free.conditions.map(({id,label})=>({id,label})))
  const {id:referenceId}=await target.send({kind:'decision_history_grant',sourceMatterId:source.id,sourceTopic:1,
    versionId:saved.id,conditionId:free.conditions[0].id})
  const before=await target.view()
  assert.deepEqual(before.history,history)
  assert.equal(before.references[0].hasWeeks,false)
  const use={kind:'decision_history_use',referenceId}
  assert.equal((await target.post(use)).status,409)
  await target.send({kind:'decision_configure',config:{...free,conditions:free.conditions.slice(1),
    basis:{messageId:opening.requestId,version:1}}})
  assert.deepEqual((await target.view()).references,before.references)
  await target.send(use)
  const after=await target.view()
  assert.ok(after.references[0].used)
  assert.ok(after.result.every(r=>!r.weeks))
})

test('自定义变量与情景命名：配置、重置恢复初值、冻结保留名称与时间戳',async t=>{
  const x=scenarios[0]
  const f=await fixture(t)
  const m=f.matter()
  const {weekLimit,...rest}=x.config
  const baseConfig={
    ...rest,
    conditions:rest.conditions.map(({weeks,...c})=>c),
    variables:[{
      id:'custom_remote',label:'能否远程',hint:'看公司政策',kind:'binary' as const,
      initial:null,value:0,options:['可以远程','必须到岗'],
      rule:{routeIds:[x.config.routes[0].id],operator:'equals' as const,target:0},
    }],
  }
  await m.init(x,baseConfig)
  const v1=await m.view()
  assert.equal(v1.config?.variables?.[0].value,0)
  const beforeFreeze=Date.now()
  await m.send({kind:'decision_freeze',name:'远程办公情景',archived:true})
  const v2=await m.view()
  assert.equal(v2.scenarios[0].name,'远程办公情景')
  assert.equal(v2.scenarios[0].archived,true)
  assert.ok((v2.scenarios[0].createdAt ?? 0) >= beforeFreeze)
  assert.equal(v2.scenarios[0].config.variables?.[0].value,0)
  await m.send({kind:'decision_reset'})
  assert.equal((await m.view()).config?.variables?.[0].value,null)
  assert.equal((await m.view()).scenarios[0].config.variables?.[0].value,0)
})
