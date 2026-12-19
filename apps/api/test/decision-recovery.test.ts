import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Db } from '@prism/db'
import { accounts, blocker, fixture, provider, quick, scenarios } from '../testing/decisions.ts'

const x=scenarios[0]
const expire=(db:Db,id:string)=>sql`update agent_run set lease_until=0 where run_id=${id}`.execute(db)
const attempts=async(db:Db,id:string)=>(await sql<{step:number}>`
  select step_no as step from run_attempt where run_id=${id} order by step_no`.execute(db)).rows.map(x=>x.step)

test('两个 API 竞争接手同一个已验剖面，只派发尚未开始的反方核查，旧进程返回后不能重复预留',async t=>{
  const gap=blocker(), roles:string[]=[]
  let held=false,claims=0
  const f=await fixture(t,{async beforeExpert(name){roles.push(name)}},{sweepMs:0,safety:{
    async reserve({step}) {
      if (step===2 && !held) {
        held=true
        await gap.hold()
      }
      claims++
      return ()=>{}
    },
  }})
  const peer=await f.peer(), m=f.matter()
  await m.initProfile(x)
  const cmd={...quick,purpose:'profile',requestId:randomUUID()}
  const old=m.send(cmd)
  try {
    await gap.started
    const first=await m.view()
    const job=first.task!
    assert.equal(job.steps,1)
    assert.equal(job.status,'running')
    assert.deepEqual(await attempts(f.db(),job.runId),[1])
    assert.equal(job.budget.reserved,0)
    await expire(f.db(),job.runId)
    await Promise.all([peer.sweep(),f.sweep()])
    const recovered=await m.view()
    assert.equal(recovered.task!.status,'done')
    assert.equal(recovered.task!.steps,2)
    assert.equal(recovered.board!.id,first.board!.id)
    assert.ok(recovered.board!.layers[4].nodes.every(n=>n.selectable))
  } finally {gap.open()}
  await old
  await f.restart()
  assert.equal((await m.send(cmd)).status,'done')
  const result=await m.view(), job=result.task!
  assert.equal((await accounts(f.db(),job)).calls,2)
  assert.deepEqual(await attempts(f.db(),job.runId),[1,2])
  assert.deepEqual(roles,['profile','review'])
  assert.equal(claims,3)
})

test('派发前失联，接手后仍按原批准计划暂停；扫描不代替本人继续',async t=>{
  const gap=blocker(),roles:string[]=[]
  let first=true
  const f=await fixture(t,{async beforeExpert(name){roles.push(name)}},{sweepMs:0,safety:{
    async reserve() {if (first) {first=false;await gap.hold()} return ()=>{}},
  }})
  const m=f.matter()
  await m.initProfile(x)
  const old=m.send({...quick,purpose:'profile',pauseBeforeReview:true})
  try {
    await gap.started
    const job=(await m.view()).task!
    assert.deepEqual(await attempts(f.db(),job.runId),[])
    await expire(f.db(),job.runId)
    const peer=await f.peer()
    await peer.sweep()
    await f.sweep()
    assert.equal((await m.view()).task!.status,'paused')
  } finally {gap.open()}
  await old
  const paused=(await m.view()).task!
  assert.deepEqual(roles,['profile'])
  await m.send({kind:'decision_resume',runId:paused.runId,runVersion:paused.runVersion,approved:true})
  assert.deepEqual(roles,['profile','review'])
  assert.equal((await m.view()).task!.status,'done')
})

for (const cause of ['任务关闭','撤回原文','协议不符','未保存外部批准词','只读']) {
  test('失联后不再发起已失效的步骤 · '+cause,async t=>{
    const gap=blocker(), roles:string[]=[]
    let first=true,locked=false
    const f=await fixture(t,{
      async beforeExpert(name){roles.push(name)},
      providers:{alpha:provider('alpha',x.web[0],()=>{roles.push('web');return 'ok'})},
      async assertWritable() {if(locked) throw new Error('read_only')},
    },{sweepMs:0,safety:{
      async reserve() {if(first) {first=false;await gap.hold()} return ()=>{}},
    }})
    const m=f.matter()
    const external=cause==='未保存外部批准词' || cause==='撤回原文'
    if (external) await m.init(x)
    else await m.initProfile(x)
    const local=await m.send({kind:'material_add',text:x.material})
    const research={query:x.query,approved:true,materials:[local],sites:['alpha.example']}
    const cmd=external?
      {...quick,purpose:'research',research}:{...quick,purpose:'profile'}
    const old=m.send(cmd)
    try {
      await gap.started
      const job=(await m.view()).task!
      await expire(f.db(),job.runId)
      if (cause==='任务关闭') f.env.FEATURE_TASK_MODE='false'
      if (cause==='只读') locked=true
      if (cause==='撤回原文') await m.send({kind:'material_revoke',id:local.id})
      if (cause==='协议不符') {
        const {rows:[record]}=await sql<{notes:string}>`select notes from agent_run where run_id=${job.runId}`.execute(f.db())
        const notes=JSON.parse(record.notes), pin=JSON.parse(notes[0].text)
        notes[0].text=JSON.stringify({...pin,toolsVersion:pin.toolsVersion+1})
        await sql`update agent_run set notes=${JSON.stringify(notes)} where run_id=${job.runId}`.execute(f.db())
      }
      await f.sweep()
      assert.equal((await m.view()).task!.status,'partial')
    } finally {gap.open()}
    await old
    locked=false
    const final=await m.view()
    assert.equal(final.board,undefined)
    assert.equal(final.research,undefined)
    assert.deepEqual(roles,[])
    assert.deepEqual(await attempts(f.db(),final.task!.runId),[])
  })
}

for (const [cause,search] of [['租约过期',true],['活动超时',false],['持有者已换',false]] as const) {
  test('已预留而尚未派发，'+cause+' 后不能外发或产生费用',async t=>{
    let db:Db,invalidated='',dispatch=0
    const f=await fixture(t,{
      providers:{alpha:provider('alpha',x.web[0],()=>{dispatch++;return 'ok'})},
      async beforeExpert(){dispatch++},
      async assertWritable(tx,owner,matter) {
        if (invalidated) return
        const {rows:[row]}=await sql<{id:string}>`select r.run_id id from agent_run r join run_attempt a using(run_id)
          where r.owner_id=${owner} and r.matter_id=${matter} and a.settlement='started'`.execute(tx)
        if (!row) return
        // 已有预留，另一个连接改变运行状态。即便派发短事务回滚也不能复活旧授权。
        invalidated=row.id
        if (cause==='租约过期') await expire(db,row.id)
        if (cause==='活动超时') await sql`update agent_run set active_since=0 where run_id=${row.id}`.execute(db)
        if (cause==='持有者已换') await sql`update agent_run set generation=generation+1,lease_owner='new' where run_id=${row.id}`.execute(db)
      },
    },{sweepMs:0})
    db=f.db()
    const m=f.matter()
    if (search) await m.init(x)
    else await m.initProfile(x)
    const research={query:x.query,approved:true,materials:[],sites:['alpha.example']}
    const cmd={...quick,requestId:randomUUID(),...search?{purpose:'research',research}:{purpose:'profile'}}
    const response=await m.post(cmd)
    assert.ok(invalidated)
    assert.equal(dispatch,0)
    assert.equal(response.status,200)
    assert.ok(['stale','partial'].includes((await response.json()).status))
    if (cause==='持有者已换') await expire(db,invalidated)
    await f.sweep()
    const final=await m.view(), job=final.task!
    assert.equal(job.status,'partial')
    assert.equal(final.board,undefined)
    assert.equal(final.research,undefined)
    assert.deepEqual(job.budget,{limit:300000,settled:0,pending:0,reserved:0})
    await accounts(db,job)
    assert.equal((await m.send(cmd)).status,'partial')
    assert.equal(dispatch,0)
    assert.deepEqual(await attempts(db,job.runId),[search?201:1])
  })
}
