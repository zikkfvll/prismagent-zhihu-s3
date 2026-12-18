import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { accounts, blocker, fixture, provider, quick, scenarios } from '../testing/decisions.ts'

for (const x of scenarios) {
  test(x.id+' · S7 核查在途取消或余额只够一次，后续不得推进或重发',async t=>{
    const pause=blocker(), seen:string[]=[]
    let inflight=0
    const f=await fixture(t,{async beforeExpert(name) {
      seen.push(name)
      if (name==='review') await pause.hold()
    }},{safety:{async reserve() {inflight++;return ()=>{inflight--}}}})
    const m=f.matter()
    await m.init(x)
    const run={...quick,purpose:'profile',requestId:randomUUID()}
    const first=m.send(run)
    await pause.started
    const checked=await m.view()
    assert.equal(inflight,1)
    assert.equal(checked.task!.steps,1)
    assert.equal(checked.task!.status,'running')
    assert.equal(checked.task!.budget.reserved,16000)
    const cancel={kind:'decision_cancel',targetRequestId:run.requestId}
    assert.equal((await m.send(cancel)).status,'cancelled')
    pause.open()
    assert.equal((await first).status,'cancelled')
    assert.equal((await m.send(run)).status,'cancelled')
    const after=await m.view()
    assert.deepEqual(after.board,checked.board)
    assert.equal(after.task!.status,'cancelled')
    assert.equal(after.task!.steps,1)
    assert.ok(after.task!.missing.length)
    assert.equal((await accounts(f.db(),after.task!)).calls,2)
    assert.equal(inflight,0)
    const partial=await m.send({...quick,purpose:'profile',approvedCostLimit:16000})
    assert.equal(partial.status,'partial')
    assert.deepEqual(seen,['profile','review','profile'])
    const limited=await m.view()
    assert.ok(limited.task!.missing.some(m=>m.includes('额度不足')))
    assert.ok(limited.board?.layers[4].nodes.every(n=>!n.selectable))
    assert.equal((await accounts(f.db(),limited.task!)).calls,1)
    assert.equal(inflight,0)
    await f.restart()
    assert.equal((await m.view()).task!.status,'partial')
    assert.deepEqual(seen,['profile','review','profile'])
  })

  test(x.id+' · 原话改口、拒答、旧凭据与旧题不能发起或复用剖面',async t=>{
    const seen:string[]=[]
    const f=await fixture(t,{async beforeExpert(role){seen.push(role)}})
    const m=f.matter()
    const opened=await m.init(x)
    const basis={messageId:opened.requestId,version:1}
    const plan={...quick,purpose:'profile'}
    await m.send(plan)
    const board=(await m.view()).board!
    await m.send({kind:'edit',messageId:basis.messageId,sourceVersion:1,text:x.revision})
    const changed=await m.view()
    // 已脱敏的决策任务也不能退回通用任务入口。
    assert.deepEqual((await m.snapshot()).tasks,[])
    const path='/task/'+board.runId
    assert.equal((await m.get(path)).status,404)
    const outsider=f.matter(m.id,await f.session())
    assert.equal((await outsider.get(path)).status,404)
    assert.equal((await outsider.get()).status,404)
    assert.equal(changed.gate.stale,true)
    assert.equal(changed.gate.ready,false)
    assert.equal(changed.board,undefined)
    assert.equal((await m.post({...plan,topic:2})).status,409)
    assert.equal((await m.post(plan)).status,409)
    assert.equal((await m.post({kind:'decision_configure',config:{...x.config,basis}})).status,409)
    const pending={...x.config,basis:{...basis,version:2},lean:'declined'}
    await m.send({kind:'decision_configure',config:pending})
    assert.equal((await m.view()).gate.ready,false)
    assert.equal((await m.post({kind:'decision_node',boardId:board.id,nodeId:board.layers[4].nodes[0].id,action:'select'})).status,409)
    await m.send({kind:'edit',messageId:basis.messageId,sourceVersion:2,text:x.refusal})
    await m.send({kind:'decision_configure',config:{...pending,basis:{...basis,version:3}}})
    assert.equal((await m.post(plan)).status,409)
    assert.deepEqual(seen,['profile','review'])
    await f.restart()
    const final=await m.view()
    assert.equal(final.config?.lean,'declined')
    assert.equal(final.gate.ready,false)
    assert.equal(final.board,undefined)
  })
}

test('双端取消与工具迟到冲销，不写回原文、不再读下游、不泄漏预留',async t=>{
  const pause=blocker(), x=scenarios[0]
  let sent=0, experts=0
  const f=await fixture(t,{providers:{alpha:provider('alpha',x.web[0],async()=>{
    sent++
    await pause.hold()
    return 'ok' as const
  })},beforeExpert:async()=>{experts++}})
  const m=f.matter()
  await m.init(x)
  const research={approved:true,query:x.query,sites:['alpha.example'],materials:[]}
  const ask={...quick,purpose:'research',research}
  const pending=m.send(ask)
  await pause.started
  const running=(await m.view()).task!
  assert.equal(running.budget.reserved,5000)
  const cancel={kind:'decision_cancel',runId:running.runId}
  await m.send(cancel)
  assert.equal((await pending).status,'cancelled')
  const waiting=await m.view()
  assert.equal(waiting.task!.budget.pending,5000)
  assert.equal(waiting.research,undefined)
  pause.open()
  const until=Date.now()+3000
  let final=await m.view()
  while (final.task!.budget.pending && Date.now()<until) final=await m.view()
  assert.equal(final.task!.budget.pending,0)
  assert.equal(final.task!.budget.settled,5000)
  assert.equal((await accounts(f.db(),final.task!)).calls,0)
  assert.deepEqual([sent,experts],[1,0])
  assert.equal(final.research,undefined)
})

test('失联运行过租约后扫尾释放活动槽；原尝试晚到仅补票',async t=>{
  const pause=blocker(), proposed:string[]=[]
  const f=await fixture(t,{beforeExpert:async name=>{proposed.push(name);await pause.hold()}})
  const m=f.matter()
  await m.init(scenarios[0])
  const cmd={...quick,purpose:'profile',requestId:randomUUID()}
  const pending=m.send(cmd)
  await pause.started
  const task=(await m.view()).task!
  await sql`update agent_run set lease_until=0 where run_id=${task.runId}`.execute(f.db())
  await f.sweep()
  const interrupted=await m.view()
  assert.equal(interrupted.task!.status,'partial')
  assert.equal(interrupted.task!.budget.pending,16000)
  assert.equal(interrupted.board,undefined)
  pause.open()
  assert.equal((await pending).status,'partial')
  await f.restart()
  assert.equal((await m.send(cmd)).status,'partial')
  assert.deepEqual(proposed,['profile'])
  const final=await m.view()
  assert.equal((await accounts(f.db(),final.task!)).calls,1)
  assert.equal(final.task!.budget.pending,0)
  assert.ok(final.task!.budget.settled>0)
  assert.equal(final.board,undefined)
})

test('跨 API 取消当场定稿回执，原执行者晚到不再交付临时原文',async t=>{
  const x=scenarios[0], hold=blocker()
  const f=await fixture(t,{providers:{alpha:provider('alpha',x.web[0])},
    async beforeExpert(name){if (name==='review') await hold.hold()}})
  const peer=await f.peer(), cookie=await f.session(), m=f.matter(randomUUID(),cookie)
  await m.init(x)
  const research={query:x.query,approved:true,sites:['alpha.example'],materials:[]}
  const cmd={...quick,purpose:'profile',requestId:randomUUID(),research}
  const running=m.send(cmd)
  try {
    await hold.started
    const {task}=await m.view()
    const cancel=await fetch(peer.origin+'/api/p1/matters/'+m.id+'/commands',{
      method:'POST',headers:{cookie,'content-type':'application/json'},
      body:JSON.stringify({kind:'decision_cancel',requestId:randomUUID(),runId:task!.runId,topic:1,expectedVersion:m.version()}),
    })
    assert.equal(cancel.status,200)
    const {rows:[stored]}=await sql<{payload:string}>`select payload from decision_receipt where request_id=${cmd.requestId}`.execute(f.db())
    assert.equal(JSON.parse(stored.payload).status,'cancelled')
    assert.equal((await m.send(cmd)).status,'cancelled')
  } finally {hold.open()}
  const done=await running
  assert.equal(done.status,'cancelled')
  assert.equal(done.sources,undefined)
  assert.equal(done.sourceTtlMs,undefined)
  assert.equal((await m.send({...quick,purpose:'profile'})).status,'done')
  assert.deepEqual(await m.send(cmd),done)
})
