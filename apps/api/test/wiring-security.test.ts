import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql } from 'kysely'
import { barrier, first, fixture, grant, listen, rights, save } from '../testing/wiring.ts'

test('会话仅本机 HTTP 例外，HTTPS 会话标记 Secure，拒绝重复键与越权改原话',async t => {
  const origin = 'https://api.example.test'
  const {base,root,send,cookie,post,snapshot} = await fixture(t,{origin})
  const r = await fetch(base+'/session',{method:'POST',headers:{origin}})
  assert.match(r.headers.get('set-cookie')!,/; Secure/)
  const raw = JSON.stringify(first).replace('{"kind"', '{"topic":1,"k\\u0069nd":"edit","kind"')
  const repeated = await fetch(root+'/commands',{method:'POST',headers:{cookie,'content-type':'application/json'},body:raw})
  assert.equal(repeated.status,400)
  await send({...first,requestId:'undefined'})
  const edit = {kind:'edit',expectedVersion:1,sourceVersion:1,text:'想改变'}
  assert.equal((await post(edit)).status,400)
  for (const sourceVersion of [true,'1',null]) {
    assert.equal((await post({...edit,messageId:'undefined',sourceVersion})).status,400)
  }
  assert.equal((await snapshot()).messages[0].text,first.text)
})

test('SSE 可在首轮前连接，按会话和题目隔离，重连只发刷新，材料进度领先正文',{timeout:30_000},async t=>{
  const {server,root,cookie,session,send,post,matterId} = await fixture(t)
  const other = await session()
  const a = await listen(root,cookie), b = await listen(root,other)
  t.after(()=>{ a.close(); b.close() })
  const firstAnswer = await send(first)
  const firstEvent = await a.next()
  assert.equal(firstEvent.type,'answer_delta')
  assert.equal(firstEvent.requestId,first.requestId)
  const reply = await a.next()
  assert.equal(reply.type,'reply')
  assert.equal(reply.runId,firstAnswer.runId)
  assert.equal(reply.matterId,matterId)
  const second = await (await post({...first,requestId:'colleague',text:'其他人的内容'},other)).json()
  assert.equal((await b.next()).requestId,'colleague')
  assert.equal((await b.next()).runId,second.runId)
  const more = await listen(root,other,String(firstEvent.seq))
  t.after(more.close)
  assert.equal((await more.next()).type,'refresh')
  await send({kind:'material_add',text:'开放时间是清晨。',expectedVersion:1})
  const answer = await send({...first,requestId:'next',text:'开放时间',expectedVersion:1})
  assert.equal((await a.next()).type,'reading_material')
  assert.equal((await a.next()).type,'answer_delta')
  const end = await a.next()
  assert.equal(end.type,'reply')
  assert.deepEqual(end.citations,answer.citations)
  await sql`update matter m join agent_run r using(owner_id,matter_id) set m.topic=2 where r.run_id=${firstAnswer.runId}`.execute(server.db)
  assert.equal((await post({...first,requestId:'old',expectedVersion:2})).status,409)
  // 旧连接不会收到新题内容。关闭时把尚未读取的事件全部耗尽检查。
  await send({...first,requestId:'new',topic:2,expectedVersion:2,text:'新题'})
  const waiting = a.next().then((event)=>event.type,()=>null)
  a.close()
  assert.equal(await waiting,null)
})

test('取消使用已鉴权的目标请求号，正在执行的同号请求只派发一次，取消后释放槽',{timeout:30_000},async t=>{
  const gate = barrier(), entered = barrier()
  let body = 0
  const {server,post,send,session,snapshot} = await fixture(t,{async beforeModel({lane}) {
    if (lane !== 'body' || ++body !== 1) return
    entered.open()
    await gate.wait
  }})
  const pending = send(first)
  await entered.wait
  const again = send(first)
  assert.equal((await post({...first,requestId:'extra',expectedVersion:1})).status,429)
  const cancel = {kind:'chat_cancel',targetRequestId:first.requestId}
  assert.equal((await post(cancel,await session())).status,404)
  const stopped = await send(cancel)
  gate.open()
  assert.equal(stopped.source,'cancelled')
  const results = await Promise.all([pending,again])
  assert.equal(body,1)
  assert.ok(results.every(r=>r.source === 'cancelled' || r.source === 'stale'))
  assert.equal((await snapshot()).answers.length,0)
  const {rows} = await sql<{reserved:number}>`select reserved from budget_bucket where layer='run' and subject_key=${stopped.runId}`.execute(server.db)
  assert.equal(rows[0].reserved,0)
  assert.equal((await send({...first,requestId:randomUUID(),expectedVersion:1})).source,'model')
})

test('在途记忆被撤权后不发正文、GET 不保留引用，允许单轮忽略',{timeout:30_000},async t=>{
  const started = barrier(), release = barrier()
  let hold = false
  const {send,post,snapshot,root,cookie} = await fixture(t,{async beforeModel({lane}) {
    if (hold && lane === 'guard') { started.open(); await release.wait }
  }})
  await send(first)
  await send(grant)
  await send(save)
  const {id} = (await snapshot()).memories[0]
  const second = {...first,requestId:'second',expectedVersion:1,text:'清晨生活'}
  assert.equal((await post({...second,memoryIds:[id],ignoreMemory:true,expectedConsentVersion:1})).status,400)
  const ignored = await send({...second,ignoreMemory:true})
  assert.equal(ignored.citations[0].kind,'message')
  hold = true
  const events = await listen(root,cookie)
  t.after(events.close)
  const pending = send({...second,requestId:'pending',expectedVersion:2})
  await started.wait
  await send({...grant,expectedVersion:3,expectedConsentVersion:1,rights:{...rights,retain:false,recommend:false}})
  release.open()
  assert.equal((await pending).source,'stale')
  hold = false
  const refreshed = await events.next()
  assert.equal(refreshed.type,'refresh')
  assert.equal(refreshed.reason,'security_abort')
  assert.equal((await snapshot()).answers.length,2)
  await send({...second,requestId:'after',expectedVersion:3})
  assert.equal((await events.next()).requestId,'after')
})

test('同一地址换会话共用额度，伪造转发头无效，已有会话刷新不占新额',async t=>{
  const {base,cookie,session} = await fixture(t)
  for (let i=0;i<4;i++) await session()
  for (const url of [base+'/session',base.replace('/p1','')+'/session']) {
    const blocked = await fetch(url,{method:'POST',headers:{'x-forwarded-for':'192.0.2.5'}})
    assert.equal(blocked.status,429)
    assert.ok(Number(blocked.headers.get('retry-after'))>0)
    const old = await fetch(url,{method:'POST',headers:{cookie}})
    assert.equal(old.status,204)
    assert.equal(old.headers.get('set-cookie'),null)
  }
})
