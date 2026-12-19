import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { fakeModel } from '@prism/model/fake'
import { changeMatter, connect, mysqlRunStore } from '@prism/db'
import { migrateTrace } from '../../../packages/db/migrations/trace_001.ts'
import { begin, bill, call, firstMessage, guard, input, only, target } from '../testing/store-contract.ts'
import { sessionFor } from '../src/session/index.ts'
import { enter, http, command, pathFor, stream } from '../testing/beta-http.ts'
import { invite, isolated } from '../testing/isolation.ts'
import { startApi } from '../src/start.ts'
import { filter, readTraces } from '../src/internal/query.ts'
import { day, evaluate, incidents, interval, metrics, transitions, type Sample } from '../src/internal/slo.ts'

const tick = 1000*interval
const sample = (i:number,overrides:Partial<Sample>={}):Sample => ({trace:String(i),mode:'chat',status:'done',
  at:tick-interval,totalMs:10_000,paid:40_000,failures:[],...overrides})
const batch = (n:number) => Array.from({length:n},(_,i)=>sample(i))

test('24 小时按结束时间开闭区间取普通轮，超时与快兜底都不算成功，低流量仅列件数',()=>{
  const rows = batch(29).map(r=>({...r,status:'failed',totalMs:15,paid:42_000,failures:['rejected','fallback'] as Sample['failures']}))
  rows.push(sample(30,{at:tick-day}),sample(31,{mode:'task'}),sample(32,{status:'cancelled'}),sample(33,{at:tick+1}),sample(34,{status:'running'}))
  const {current:s,previous,pinned} = evaluate(rows,tick)
  assert.deepEqual([s.n,s.rejected,s.fallback,s.expensive,s.slow,s.latency],[29,29,29,29,29,null])
  assert.equal(previous.n,30)
  assert.deepEqual(pinned,[])
  assert.deepEqual(Object.values(s.breach),[false,false,false,false])
})

test('边界等于目标不报警；同窗多次查询不能升级，隔窗连续超标置顶，退出窗口恢复',()=>{
  const base = batch(40)
  const exactly = base.map((r,i)=>sample(i,{paid:i<4?40_001:40_000,totalMs:i<4?10_001:10_000,
    failures:i<2 ? ['rejected','fallback'] : []}))
  assert.deepEqual(evaluate(exactly,tick).pinned,[])
  const rows = base.map((r,i)=>i<5 ? sample(i,{at:tick-1,paid:40_001,totalMs:1,failures:['rejected','fallback']}) : r)
  const first = evaluate(rows,tick)
  assert.deepEqual(Object.values(first.current.breach),[true,true,true,true])
  assert.deepEqual(first.pinned,[])
  assert.deepEqual(evaluate(rows,tick+interval-1).pinned,[])
  assert.deepEqual(evaluate(rows,tick+interval).pinned,metrics)
  assert.deepEqual(evaluate(rows,tick+day).pinned,[])
  const pending = rows.map(r=>({...r,failures:[...r.failures,'pending' as const]}))
  assert.equal(evaluate(pending,tick).current.cost,null)
})

test('红色事件随到随报，同一运行同类只计一次，删除及过期后解除',()=>{
  const row = sample(1,{at:tick+1,failures:[...incidents,'citation']})
  const red = evaluate([row,row],tick+1).critical
  assert.deepEqual(red,incidents.map(type=>({type,count:1})))
  assert.deepEqual(evaluate([],tick+2).critical,[])
  assert.deepEqual(evaluate([row],tick+1+day).critical,[])
  const changes = transitions()
  assert.deepEqual(changes(evaluate([row],tick+1)),{opened:incidents,recovered:[]})
  assert.deepEqual(changes(evaluate([row],tick+interval)),{opened:[],recovered:[]})
  assert.deepEqual(changes(evaluate([],tick+2*interval)),{opened:[],recovered:incidents})
  assert.deepEqual(changes(evaluate([row],tick+3*interval)),{opened:incidents,recovered:[]})
})

const route = '/internal/traces'
const digest = (v:string) => createHash('sha256').update(v).digest('hex')
const address = () => '2001:db8::'+randomUUID().slice(0,4)+':'+randomUUID().slice(4,8)

test('管理员鉴权、真实 HTTP/SSE 摘要、按尝试核账、重放幂等以及删除重启', {timeout:45_000},async t=>{
  const {env,db,tokens} = await isolated(t)
  const disabled = await startApi({...env,PRISM_TRACE_ADMIN_TOKEN:''},0)
  try { assert.equal((await fetch(disabled.origin+route)).status,404) } finally { await disabled.close() }
  const token = invite(), settings = {...env,PRISM_TRACE_ADMIN_TOKEN:token}
  let server = await startApi(settings,0)
  t.after(()=>server.close())
  const owner = await enter(server.origin,tokens[0],address())
  const matter = randomUUID(), root = pathFor(matter), text = '周六可以访谈两人。'
  const headers = {authorization:'Bearer '+token}
  const get = (query='') => fetch(server.origin+route+query,{headers})
  assert.equal((await fetch(server.origin+route,{headers:{cookie:owner.cookie}})).status,401)
  assert.equal((await fetch(server.origin+route,{headers:{authorization:'Bearer bad'}})).status,401)
  assert.equal((await fetch(server.origin+route+'?token=bad')).status,401)
  const basic = await fetch(server.origin+route,{headers:{authorization:'Basic '+Buffer.from('admin:'+token).toString('base64')}})
  assert.equal(basic.status,200)
  assert.match(basic.headers.get('content-security-policy')!,/script-src 'none'/)
  assert.match(basic.headers.get('cache-control')!,/no-store/)
  assert.doesNotMatch(await basic.text(),/<script/i)
  const events = await stream(server.origin,root+'/events',owner)
  events.resume()
  t.after(()=>{events.destroy()})
  const body = command('chat',0,{text})
  const send = () => http(server.origin,root+'/commands',{...owner,body})
  const {body:answer} = await send()
  events.destroy()
  assert.equal(answer.source,'model')
  const read = async () => (await readTraces(server.db,Date.now()-day)).find(r=>r.trace===digest(answer.runId))
  const html = await (await get('?matter='+matter)).text()
  const row = (await read())!
  assert.ok(html.includes(row.trace) && html.includes(row.matter))
  assert.ok(!html.includes(matter))
  assert.ok(!(await (await get('?matter='+randomUUID())).text()).includes(row.trace))
  assert.ok(!(await (await get('?failure=fallback')).text()).includes(row.trace))
  assert.equal(filter([row],new URLSearchParams('hours=1'),row.at+3600_000).length,0)
  assert.equal(row.display,digest(answer.reply.args.text))
  assert.equal(row.question,digest(answer.question))
  assert.equal(row.sources[0].version,answer.citations[0].version)
  assert.equal(row.sources[0].id,digest(answer.citations[0].messageId))
  assert.ok(row.firstMs !== null && row.firstMs>0 && row.firstMs<=row.totalMs)
  assert.ok(row.spans.length>1)
  assert.equal(new Set(row.spans.map(s=>s.receipt)).size,row.spans.length)
  const saved = () => sql`select * from trace_delivery where run_id=${answer.runId}`.execute(db)
  const {rows:records} = await saved()
  assert.equal(records.length,1)
  const {rows:receipts} = await sql<{paid:number,id:string}>`select paid,provider_request_id id from attempt_receipt where run_id=${answer.runId}`.execute(db)
  assert.equal(row.paid,receipts.reduce((v,r)=>v+r.paid,0))
  for (const secret of [token,tokens[0],owner.cookie,text,answer.reply.args.text,answer.question,body.requestId,...receipts.map(r=>r.id)]) {
    assert.ok(!JSON.stringify(records).includes(secret) && !html.includes(secret))
  }
  assert.equal((await send()).body.runId,answer.runId)
  await get()
  assert.deepEqual((await saved()).rows,records)
  const detail = (await http(server.origin,root+'/privacy',owner)).body
  const deletion = await http(server.origin,root+'/delete',{...owner,body:{requestId:randomUUID(),confirm:true,
    expectedVersion:detail.version,expectedScopeRevision:detail.scopeRevision}})
  assert.equal(deletion.status,204)
  assert.deepEqual((await saved()).rows,[])
  assert.equal(await read(),undefined)
  await server.close()
  server = await startApi(settings,0)
  assert.deepEqual((await saved()).rows,[])
  const after = await get()
  assert.equal(after.status,200)
  assert.ok(!(await after.text()).includes(row.trace))
})

test('无回执兜底保留失败码及待核状态，不把预留计为实付',async t=>{
  const {env,tokens} = await isolated(t)
  const token=invite()
  const server = await startApi({...env,PRISM_TRACE_ADMIN_TOKEN:token},0,{
    modelFor:({lane})=>lane==='body' ? fakeModel([{events:[{type:'done',stopReason:'stop'}]}]) : undefined,
  })
  t.after(server.close)
  const owner = await enter(server.origin,tokens[0],address())
  const matter = randomUUID()
  const {body} = await http(server.origin,pathFor(matter)+'/commands',{...owner,body:command('chat',0,{text:'我想比较两种方法。'})})
  assert.equal(body.source,'program')
  const result = await fetch(server.origin+route+'?matter='+matter+'&failure=fallback',{headers:{authorization:'Bearer '+token}})
  const html = await result.text()
  assert.ok(html.includes('missing_receipt') && html.includes(digest(body.runId)))
  const r = (await readTraces(server.db,Date.now()-day)).find(r=>r.trace===digest(body.runId))!
  assert.ok(r.failures.includes('fallback') && r.failures.includes('pending'))
  const span = r.spans.find(s=>s.step===1)!
  assert.equal(span.paid,null)
  assert.equal(span.receipt,null)
  assert.equal(evaluate([r],Date.now()).live.slow,1)
})

test('首试违规而补答成功仍记一次业务拒绝，两次尝试各有回执，不计为兜底',async t=>{
  const {env,tokens} = await isolated(t)
  const token=invite()
  const server = await startApi({...env,PRISM_TRACE_ADMIN_TOKEN:token},0,{
    modelFor:({lane})=>lane==='body' ? fakeModel(['未按要求调用工具','这是一次补答。'].map(text=>({events:[
      {type:'text_delta',text},{type:'usage',providerRequestId:randomUUID(),usage:{inputMissTokens:100,inputHitTokens:0,outputTokens:20}},
      {type:'done',stopReason:'stop'},
    ]}))) : undefined,
  })
  t.after(server.close)
  const owner = await enter(server.origin,tokens[0],address())
  const matter = randomUUID()
  const {body} = await http(server.origin,pathFor(matter)+'/commands',{...owner,body:command('chat',0,{text:'周六可以访谈两人。'})})
  assert.equal(body.source,'model')
  const result = await fetch(server.origin+route+'?matter='+matter+'&failure=rejected',{headers:{authorization:'Bearer '+token}})
  assert.ok((await result.text()).includes(digest(body.runId)))
  const row = (await readTraces(server.db,Date.now()-day)).find(r=>r.trace===digest(body.runId))!
  assert.deepEqual(row.failures,['rejected'])
  assert.equal(row.display,digest(body.reply.args.text))
  const bodyAttempts = row.spans.filter(s=>s.step===1)
  assert.deepEqual(bodyAttempts.map(s=>s.code),['invalid','body_ready'])
  assert.notEqual(bodyAttempts[0].receipt,bodyAttempts[1].receipt)
  const {live} = evaluate([row],Date.now())
  assert.deepEqual([live.n,live.rejected,live.fallback],[1,1,0])
})

test('从 MySQL 失败裁定提取风险，迟到票只补一次，冲突冻结仍保留原金额',async t=>{
  const db = connect()
  t.after(()=>db.destroy())
  await migrateTrace(db)
  const {session} = await sessionFor(db)
  const store = mysqlRunStore(db,session)
  const {owner_id:userId} = await db.selectFrom('guest_session').select('owner_id')
    .where('token_hash','=',session.tokenHash).executeTakeFirstOrThrow()
  const model = {...call,inputTokens:100,inputLimit:8000,maxTokens:2000}
  const ticket = {...bill(randomUUID(),model),usage:{inputMissTokens:100,inputHitTokens:0,outputTokens:20}}
  for (const [reason,flag] of [['permission','permission'],['invalid_citation','citation'],['run','overrun'],['timeout','slow']] as const) {
    const matterId = randomUUID(), scope = {userId,matterId,topicRevision:1}
    await changeMatter(db,session,randomUUID(),{kind:'open',matterId,messageId:firstMessage.id,text:firstMessage.text})
    const created = await store.create({...input(scope,randomUUID()),profile:{mode:'chat',funding:'personal'},plan:[]})
    const run = await store.claim(target(created),'test-worker',30_000)
    const attempt = begin(run,1,model)
    assert.equal((await store.beginAttempt(attempt)).kind,'started')
    await store.finishAttempt(only(attempt,reason==='timeout' ? null : {...ticket,providerRequestId:randomUUID()}))
    await store.finish(guard(run),'failed',{callId:'delivery',text:reason})
    const read = async () => (await readTraces(db,Date.now()-day)).find(r=>r.trace===digest(run.runId))!
    const row = await read()
    assert.ok(row.failures.includes(flag))
    if (reason!=='timeout') {
      assert.deepEqual(evaluate([row],Date.now()).critical,[{type:flag,count:1}])
      continue
    }
    assert.ok(row.failures.includes('pending'))
    assert.equal(row.paid,0)
    await store.finishAttempt(only(attempt,ticket))
    await store.finishAttempt(only(attempt,ticket))
    const settled = await read()
    assert.equal(settled.paid,360)
    assert.ok(!settled.failures.includes('pending'))
    await store.finishAttempt(only(attempt,{...ticket,usage:{...ticket.usage,outputTokens:21}}))
    const frozen = await read()
    assert.equal(frozen.paid,settled.paid)
    assert.equal(frozen.spans[0].receipt,settled.spans[0].receipt)
    assert.deepEqual(evaluate([frozen],Date.now()).critical,[{type:'duplicate',count:1}])
  }
})
