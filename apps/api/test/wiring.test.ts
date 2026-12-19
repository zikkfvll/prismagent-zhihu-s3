import assert from 'node:assert/strict'
import { test } from 'node:test'
import { first, fixture, grant, job, rights, save } from '../testing/wiring.ts'

test('真实 API 与 MySQL 同源、访客隔离、幂等重放、默认开关及任务关闭',async t => {
  const {root,cookie,send,get,post,snapshot,session} = await fixture(t,{},false)
  assert.equal((await fetch(root)).status,401)
  assert.equal((await fetch(root+'/events',{headers:{cookie,origin:'https://different.example'}})).status,403)
  const reply = await send(first)
  assert.equal(reply.source,'model')
  assert.deepEqual(await send(first),reply)
  assert.equal((await post({...first,text:'改过'})).status,409)
  assert.equal((await get('',await session())).status,404)
  const view = await snapshot()
  assert.deepEqual(view.features,{memory:false,retrieval:false,taskMode:false,webSearch:false})
  assert.equal(view.answers.length,1)
  assert.equal(view.answers[0].requestId,'start')
  assert.equal(view.answers[0].citations[0].quote,first.text)
  assert.equal((await post(job)).status,503)
  assert.equal((await post({kind:'material_add',text:'资料',expectedVersion:1})).status,503)
  assert.equal((await post({kind:'memory_grant',expectedVersion:1})).status,503)
  assert.equal((await post({...first,requestId:'__prism_something'})).status,400)
})

test('任务核准后读材料、暂停、恢复、只读和限流；深档拒绝团队资金',async t => {
  const {env,send,post,get,snapshot} = await fixture(t)
  await send(first)
  await send({kind:'material_add',text:'资料载明清晨开放。',expectedVersion:1})
  assert.equal((await post({...job,tier:'deep'})).status,400)
  const pending = await send(job)
  assert.equal(pending.status,'paused')
  assert.equal(pending.pause.action,'request_permission')
  assert.ok(pending.progress.some((p:{actions:string[]}) => p.actions.includes('read_source')))
  const key = {runId:pending.runId,runVersion:pending.runVersion}
  assert.equal((await snapshot()).activeTask.runId,pending.runId)
  assert.equal((await post({kind:'task_resume',...key,expectedVersion:1,approved:false})).status,403)
  const command = {kind:'task_resume',...key,expectedVersion:1,approved:true,requestId:'resume-once'}
  const result = await send(command)
  assert.equal(result.status,'done')
  assert.deepEqual(await send(command),result)
  const second = await send(job)
  assert.equal((await post(job)).status,429)
  env.FEATURE_TASK_MODE='false'
  assert.equal((await post(job)).status,503)
  assert.equal((await send({kind:'task_cancel',runId:second.runId})).status,'cancelled')
  assert.equal((await (await get('/task/'+pending.runId)).json()).report.summary,result.report.summary)
})

test('回读按当前授权重建所有引用，撤权后重放与 GET 都剔除派生回答',async t => {
  const {send,snapshot} = await fixture(t)
  await send(first)
  await send(grant)
  assert.equal((await send(save)).action,'ADD')
  const remembered = (await snapshot()).memories[0]
  assert.equal(remembered.owner,undefined)
  const second = {...first,requestId:'second',text:'清晨开放吗',expectedVersion:1}
  const answer = await send(second)
  assert.equal(answer.citations[0].ref,'memory:'+remembered.id)
  assert.deepEqual((await snapshot()).answers.at(-1),answer)
  await send({...grant,expectedVersion:2,expectedConsentVersion:1,rights:{...rights,recommend:false}})
  assert.equal((await snapshot()).answers.length,1)
  assert.equal((await send(second)).source,'stale')
  await send({kind:'material_add',text:'开放时间为清晨。',expectedVersion:2,requestId:'paper'})
  const read = await send({...second,requestId:'third',expectedVersion:2})
  assert.equal(read.citations[0].messageId,'paper')
  assert.deepEqual((await snapshot()).answers.at(-1),read)
  await send({kind:'material_delete',id:'paper',expectedVersion:3})
  const after = await snapshot()
  assert.deepEqual(after.materials,[])
  assert.equal(after.answers.length,1)
})

test('已鉴权特性与首传材料，空事项不伪造本人消息，首轮从版本零接入',async t=>{
  const {base,cookie,send,snapshot,post} = await fixture(t)
  const path = base+'/features'
  assert.equal((await fetch(path)).status,401)
  assert.deepEqual(await (await fetch(path,{headers:{cookie}})).json(),{memory:true,retrieval:true,taskMode:true,webSearch:false})
  const content = '图书馆清晨开放。'+'甲'.repeat(502)
  const upload = {kind:'material_add',text:content,expectedVersion:0,requestId:'paper'}
  const [added,twice] = await Promise.all([send(upload),send(upload)])
  assert.deepEqual(twice,added)
  assert.deepEqual(await send(upload),added)
  assert.equal(added.id,'paper')
  const empty = await snapshot()
  assert.equal(empty.version,0)
  assert.deepEqual(empty.messages,[])
  // 快照材料列表在 id/version 之外带开头 30 字摘要、字数、加入时间（不含全文）。
  assert.deepEqual(empty.materials.map(({id,version}:{id:string,version:number}) => ({id,version})),[added])
  assert.equal(Array.from(empty.materials[0].excerpt as string).length,30)
  assert.ok(empty.materials[0].chars > 30 && empty.materials[0].createdAt > 0)
  assert.equal((await post({...job,expectedVersion:0})).status,400)
  const answer = await send({...first,text:'图书馆'})
  assert.equal(answer.citations[0].messageId,'paper')
  assert.equal((await snapshot()).messages.length,1)
})
