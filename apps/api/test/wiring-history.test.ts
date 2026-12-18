import assert from 'node:assert/strict'
import test from 'node:test'
import { sql } from 'kysely'
import { first, fixture, grant, listen, paragraph, rights, save, scripted } from '../testing/wiring.ts'

test('无显式 cites 的转述也受编辑保护，历史和新一轮不再使用旧文或其派生回答',async t=>{
  const prompts:string[] = []
  const secondary = '整理得到的早间偏好。'
  const {server,send,snapshot} = await fixture(t,{modelFor:({lane})=>lane !== 'body' ? undefined : scripted(req=>{
    prompts.push(JSON.stringify(req.messages))
    return paragraph(req,prompts.length === 2 ? secondary : '已整理。')
  })})
  await send(first)
  const next = {...first,requestId:'second',text:'继续整理',expectedVersion:1}
  const old = await send(next)
  assert.match(old.reply.args.text,/早间偏好/)
  assert.equal((await snapshot()).answers.length,2)
  await send({kind:'edit',expectedVersion:2,messageId:'start',sourceVersion:1,text:'修改后的记录'})
  assert.equal((await snapshot()).answers.length,0)
  assert.equal((await send(next)).source,'stale')
  const {rows} = await sql<{result:string}>`select result from run_step where run_id=${old.runId}`.execute(server.db)
  assert.doesNotMatch(JSON.stringify(rows),/早间偏好/)
  await send({...next,expectedVersion:3,requestId:'third'})
  assert.doesNotMatch(prompts.at(-1)!,/早间偏好|我喜欢清晨/)
})

test('无 cites 时也记录记忆依赖并重新核权，GET、重放、后续对话和跨页均不会复活',{timeout:30_000},async t=>{
  const prompts:string[] = []
  const {server,root,cookie,send,snapshot} = await fixture(t,{modelFor:({lane})=>lane !== 'body' ? undefined : scripted(req=>{
    prompts.push(JSON.stringify(req.messages))
    return paragraph(req,prompts.length === 2 ? '你的时间偏好明显。' : '收到。')
  })})
  await send(first)
  await send(grant)
  await send(save)
  const second = {...first,requestId:'second',text:'清晨情况',expectedVersion:1}
  const answer = await send(second)
  assert.deepEqual(answer.citations,[])
  assert.match(prompts[1],/<memory_block>/)
  const persisted = async () => (await sql<{result:string}>`select p.result from run_step p join agent_run r using(run_id)
    where p.run_id=${answer.runId} and p.step_no=r.step_no-1`.execute(server.db)).rows[0].result
  const {external} = JSON.parse(await persisted())
  assert.equal(external[0].kind,'memory')
  assert.equal(external[0].quote,undefined)
  assert.equal((await snapshot()).answers.length,2)
  await send({...second,ignoreMemory:true,expectedVersion:2,requestId:'ignore'})
  assert.doesNotMatch(prompts.at(-1)!,/<memory_block>|时间偏好明显/)
  const events = await listen(root,cookie)
  t.after(events.close)
  await send({...grant,expectedConsentVersion:1,expectedVersion:3,rights:{...rights,recommend:false}})
  assert.equal((await events.next()).reason,'security_abort')
  assert.match(await persisted(),/^[a-f0-9]{64}$/)
  assert.doesNotMatch(JSON.stringify(await snapshot()),/时间偏好明显/)
  assert.equal((await send(second)).source,'stale')
})

test('临时来源只在前一轮显式批准过的查询下交付，回答、引用与原文不进历史和 MySQL',async t=>{
  const original = '博物馆周六仅开放月影展厅。'
  let visits = 0, offer = true
  const request = {purpose:'search',reason:'是否同意核对指定公开网页？',search:{queries:['博物馆'],platforms:['web']}}
  const {server,send,post,snapshot} = await fixture(t,{
    modelFor:({lane})=>lane === 'body' && offer ? scripted(()=>({name:'request_permission',args:{request}})) : undefined,
    async originals({permission}) {
      visits++
      assert.deepEqual(permission,request)
      return [{kind:'web',id:'online',version:1,text:original}]
    },
  })
  const reply = await send(first)
  assert.equal(reply.reply.name,'request_permission')
  assert.equal(visits,0)
  offer = false
  const next = {...first,requestId:'second',expectedVersion:1,text:'博物馆'}
  assert.equal((await post({...next,searchApproval:'bad'})).status,403)
  assert.equal(visits,0)
  const approved = {...next,searchApproval:reply.runId}
  const answer = await send(approved)
  assert.equal(answer.citations[0].local,false)
  assert.equal(answer.citations[0].quote,original)
  assert.equal((await snapshot()).answers.length,1)
  assert.equal((await send(approved)).source,'stale')
  assert.equal((await post({...approved,requestId:'again',expectedVersion:2})).status,403)
  assert.equal(visits,1)
  const {rows} = await sql`select r.notes,p.result from agent_run r join run_step p using(run_id) where r.run_id=${answer.runId}`.execute(server.db)
  assert.doesNotMatch(JSON.stringify(rows),/月影展厅|online|已标出本轮/)
  const {rows:[count]} = await sql<{n:number}>`select count(*) n from retrieval_source where original_text=${original}`.execute(server.db)
  assert.equal(count.n,0)
})

test('单轮选择授权与长期推荐分离，选择后自动失效',async t=>{
  const {post,send,snapshot} = await fixture(t)
  await send(first)
  await send({...grant,rights:{...rights,recommend:false}})
  await send(save)
  const id = (await snapshot()).memories[0].id
  const command = {...first,requestId:'selected',text:'看选中项',expectedVersion:1,memoryIds:[id],expectedConsentVersion:1}
  assert.equal((await post({...command,memoryIds:[id,id]})).status,409)
  const result = await send(command)
  assert.equal(result.citations[0].ref,'memory:'+id)
  assert.equal(result.citations[0].messageId,first.requestId)
  const now = await snapshot()
  assert.equal(now.memories.length,1)
  assert.equal(now.rights.cite,false)
  assert.equal(now.answers.length,1)
  assert.equal((await post({...command,requestId:'again',expectedVersion:2})).status,409)
})

test('仅保留条目可由本人管理和删除，未授权时模型、点选、引用和异题管理均不可见',async t=>{
  const prompts:string[] = []
  const f = await fixture(t,{modelFor:({lane})=>lane === 'body' ? scripted(req=>{
    prompts.push(JSON.stringify(req.messages))
    return paragraph(req,'已收到。')
  }) : undefined})
  await f.send(first)
  await f.send({...grant,rights:{...rights,recommend:false,cite:false}})
  const {ids:[id]} = await f.send(save)
  const current = await f.snapshot()
  assert.equal(current.memories[0].id,id)
  assert.deepEqual(current.memories[0].conflicts,[])
  const second = {...first,requestId:'next',text:'清晨好',expectedVersion:1}
  assert.equal((await f.post({...second,memoryIds:[id],expectedConsentVersion:1})).status,409)
  const answer = await f.send(second)
  assert.deepEqual(answer.citations,[])
  assert.doesNotMatch(prompts[1],/<memory_block>|memory:/)
  const {rows:[{owner_id:owner}]} = await sql<{owner_id:string}>`select owner_id from agent_run where run_id=${answer.runId}`.execute(f.server.db)
  const topic = (n:number) => f.server.db.updateTable('matter').set({topic:n}).where('owner_id','=',owner).where('matter_id','=',f.matterId).execute()
  await topic(2)
  assert.deepEqual((await f.snapshot()).memories,[])
  await topic(1)
  const result = await f.send({kind:'memory_delete',id,range:'all',expectedVersion:2,expectedConsentVersion:1})
  assert.equal(result.action,'DELETE')
  assert.deepEqual((await f.snapshot()).memories,[])
})

test('共享记忆来源跨题或改版后本轮重读失效，清副本通知同访客其他事项',{timeout:30_000},async t=>{
  const f = await fixture(t)
  const a = await f.send(first)
  await f.send(grant)
  const {ids:[id]} = await f.send({...save,shared:true})
  const remote = f.base+'/matters/second'
  const read = async ()=> (await fetch(remote,{headers:{cookie:f.cookie}})).json()
  const write = async (body:object)=>{
    const r = await fetch(remote+'/commands',{method:'POST',headers:{cookie:f.cookie,'content-type':'application/json'},body:JSON.stringify({topic:1,...body})})
    assert.equal(r.status,200)
    return r.json()
  }
  await write({...first,requestId:'other1',text:'另一个事项'})
  await write({...grant,expectedConsentVersion:1,requestId:'othergrant'})
  const query = {...first,requestId:'other2',expectedVersion:1,text:'清晨'}
  const earlier = await write(query)
  assert.equal(earlier.citations[0].ref,'memory:'+id)
  assert.equal(earlier.citations[0].local,false)
  assert.equal((await read()).memories.length,0)
  const topic = (n:number) => sql`update matter m join agent_run r using(owner_id,matter_id) set m.topic=${n} where r.run_id=${a.runId}`.execute(f.server.db)
  await topic(2)
  assert.equal((await read()).answers.length,1)
  assert.equal((await write(query)).source,'stale')
  await topic(1)
  const events = await listen(remote,f.cookie)
  t.after(events.close)
  await f.send({kind:'edit',expectedVersion:1,messageId:'start',sourceVersion:1,text:'改过原话'})
  assert.equal((await events.next()).reason,'security_abort')
  assert.equal((await read()).answers.length,1)
  await f.send({kind:'memory_delete',expectedVersion:2,expectedConsentVersion:2,id,range:'copies'})
  const event = await events.next()
  assert.equal(event.type,'refresh')
  assert.equal(event.reason,'security_abort')
  assert.equal((await read()).answers.length,1)
})

test('离线正文来自本段获准窗口，撤权清单只有定位字段，可再次删除原件',async t=>{
  let checks = 0
  const f = await fixture(t,{async claimChecker({segment,evidences}) {
    checks++
    const [source] = evidences
    const exact = Boolean(source && segment.text.startsWith('“') && segment.text.endsWith('”') &&
      source.text.includes(segment.text.slice(1,-1)))
    return {verdict:exact ? 'supported' : 'insufficient'}
  }})
  await f.send({kind:'material_add',text:'校历公布整理日。',expectedVersion:0,requestId:'schedule'})
  const answer = await f.send({...first,text:'校历'})
  assert.equal(answer.source,'model')
  assert.equal(answer.citations[0].messageId,'schedule')
  assert.equal(checks,1)
  await f.send({kind:'material_revoke',id:'schedule',expectedVersion:1})
  const hidden = await f.snapshot()
  assert.deepEqual(hidden.materials,[])
  assert.deepEqual(hidden.revokedMaterials,[{id:'schedule',version:1}])
  assert.doesNotMatch(JSON.stringify(hidden),/整理日/)
  await f.send({kind:'material_delete',id:'schedule',expectedVersion:1})
  assert.deepEqual((await f.snapshot()).revokedMaterials,[])
  const {rows:[{n}]} = await sql<{n:number}>`select count(*) n from retrieval_source d join retrieval_scope s using(scope_id)
    where s.matter_id=${f.matterId} and d.source_id='schedule'`.execute(f.server.db)
  assert.equal(n,0)
})

test('离线脚本不回显带联系标识的窗口，未出示引文时不伪造出处',async t=>{
  const f = await fixture(t)
  const answer = await f.send({...first,text:'请看计划，联系 demo@example.test'})
  assert.equal(answer.citations.length,0)
  assert.doesNotMatch(JSON.stringify(answer),/demo@example/)
})
