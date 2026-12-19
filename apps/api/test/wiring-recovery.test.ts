import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql } from 'kysely'
import { taskVersionPin } from '@prism/agent-core'
import { mysqlRunStore } from '@prism/db'
import { barrier, first, fixture, job, listen, paragraph, scripted } from '../testing/wiring.ts'
import { startApi } from '../src/start.ts'
import { inputFor, quote } from '../src/routes/runtime.ts'
import { userId } from '../src/routes/store.ts'

async function seeded(f:Awaited<ReturnType<typeof fixture>>,old:boolean) {
  const {server:{db},cookie,matterId} = f
  const session = {tokenHash:createHash('sha256').update(cookie.split('=')[1]).digest('hex')}
  const scope = {userId:await userId(db,session),matterId,topicRevision:1}
  const runs = mysqlRunStore(db,session)
  const input = inputFor(first.requestId)
  const profile = {mode:'task',funding:'team',tier:'quick'} as const
  const pin = taskVersionPin({...input,capability:old ? 'archived' : input.capability},profile,quote.version)
  const run = await runs.create({scope,matterVersion:1,origin:{kind:'user',requestId:randomUUID()},plan:job.plan,profile,taskPin:pin})
  return {run,runs,scope}
}
test('旧能力版本只展示迁移差异，用户明确重开才换新运行，新旧都不能重复派发',async t=>{
  const f = await fixture(t)
  await f.send(first)
  const {run} = await seeded(f,true)
  const previous = (await f.snapshot()).activeTask
  assert.equal(previous.status,'migration_required')
  assert.ok(previous.diffFields.includes('capabilityVersion'))
  const target = {runId:run.runId,runVersion:run.version}
  const resume = await f.post({...target,kind:'task_resume',expectedVersion:1,approved:true})
  assert.equal(resume.status,409)
  assert.equal((await resume.json()).error,'migration_required')
  const next = {...job,...target,kind:'task_migrate',requestId:'new-job'}
  const fresh = await f.send(next)
  assert.notEqual(fresh.runId,run.runId)
  assert.equal(fresh.status,'paused')
  assert.equal((await f.send(next)).runId,fresh.runId)
  assert.equal((await (await f.get('/task/'+run.runId)).json()).status,'cancelled')
  assert.equal((await f.post({...next,requestId:'different'})).status,409)
  await f.send({kind:'task_cancel',runId:fresh.runId})
})

test('启动与手工扫描认领孤立任务一次，暂停满七天后零派发释放活跃栏',async t=>{
  const sent:string[] = []
  const f = await fixture(t,{async beforeModel({runId,lane}) { if (lane === 'task') sent.push(runId) }})
  await f.send(first)
  const {run} = await seeded(f,false)
  await Promise.all([f.server.sweep(),f.server.sweep()])
  assert.equal((await f.snapshot()).activeTask.runId,run.runId)
  assert.equal((await f.snapshot()).activeTask.status,'paused')
  const seen = sent.filter(id=>id===run.runId).length
  assert.equal(seen,1)
  await sql`update agent_run set paused_at=1 where run_id=${run.runId}`.execute(f.server.db)
  await f.server.sweep()
  assert.equal((await f.snapshot()).activeTask,null)
  assert.equal(sent.filter(id=>id===run.runId).length,seen)
  const next = await f.send(job)
  assert.equal(next.status,'paused')
  await f.send({kind:'task_cancel',runId:next.runId})
})

test('任务在途热关闭结清已派发一笔，停止下一笔并释放任务槽',{timeout:30_000},async t=>{
  const reached = barrier(), release = barrier()
  let calls = 0
  const f = await fixture(t,{modelFor(ctx) {
    if (ctx.lane !== 'task') return
    return {async *generate(req,signal,first) {
      calls++
      reached.open()
      await release.wait
      const read = scripted(()=>({name:'read_source',args:{ref:'s1'}}))
      yield* read.generate(req,signal,first)
    },discardReasoning(){}}
  }})
  await f.send(first)
  await f.send({kind:'material_add',text:'核查数据',expectedVersion:1})
  const pending = f.send(job)
  await reached.wait
  f.env.FEATURE_TASK_MODE='false'
  release.open()
  const result = await pending
  assert.equal(calls,1)
  assert.ok(result.budget.settled>0)
  assert.equal(result.budget.reserved,0)
  assert.equal(result.budget.pending,0)
  assert.equal((await f.snapshot()).activeTask,null)
  assert.equal((await f.post(job)).status,503)
})

test('进程重启时在途对话：启动扫描收回并按缺票对账，同号重放明确要求重发，不重派、不重复扣费',{timeout:30_000},async t=>{
  const reached = barrier(), release = barrier()
  let calls = 0
  const f = await fixture(t,{modelFor(ctx) {
    if (ctx.lane !== 'body') return
    return {async *generate(req,signal,first) {
      calls++
      reached.open()
      await release.wait
      yield* scripted(r=>paragraph(r,'这句不该送达。')).generate(req,signal,first)
    },discardReasoning(){}}
  }})
  // 旧进程停在「已派发未回执」：主路已交给模型端口，模型尚未回任何一帧。
  const lost = f.post(first).catch(()=>undefined)
  await reached.wait
  const replay = (origin:string) => fetch(origin+'/api/p1/matters/'+f.matterId+'/commands',{method:'POST',
    headers:{cookie:f.cookie,'content-type':'application/json'},body:JSON.stringify({topic:1,...first})})
  const next = await startApi(f.env,0,{sweepMs:0})
  try {
    const response = await replay(next.origin)
    assert.equal(response.status,200)
    const body = await response.json()
    assert.equal(body.source,'interrupted')
    const {rows:[run]} = await sql<{status:string}>`select status from agent_run where run_id=${body.runId}`.execute(next.db)
    assert.equal(run.status,'failed')
    const holds = async () => (await sql<{step:number,state:string,original:number,reserved:number,settled:number,pending:number,released:number}>`
      select step_no step,state,original,reserved,settled,pending,released from attempt_hold where run_id=${body.runId}`.execute(next.db)).rows
    const reaped = (await holds()).filter(h=>h.step===1)
    assert.ok(reaped.length>0)
    for (const h of reaped) assert.deepEqual([h.state,h.reserved,h.pending],['pending',0,h.original])
    assert.equal(calls,1)
    // 旧进程迟到的回执只能核销待核的那一笔，不能再扣一次，也不能写入答复。
    release.open()
    await lost
    for (const h of await holds()) {
      assert.equal(h.reserved,0)
      assert.equal(h.settled+h.pending+h.released,h.original)
    }
    const {rows:events} = await sql<{n:number}>`select count(*) n from budget_event where run_id=${body.runId}
      and kind='settle' group by step_no,attempt_no,layer,subject_key,period having n>1`.execute(next.db)
    assert.equal(events.length,0)
    assert.equal((await (await replay(next.origin)).json()).source,'interrupted')
    assert.equal(calls,1)
  } finally {
    release.open()
    await next.close()
  }
})

test('派发等待结束时复查任务开关，429 释放槽且重启扫描不会把拒绝的请求重新派发',async t=>{
  const queued = barrier(),release = barrier()
  let acquired = 0, released = 0, generated = 0
  const f = await fixture(t,{
    async beforeModel({lane}) { if (lane === 'task') generated++ },
    safety:{async reserve({profile}) {
      if (profile.mode === 'task') {
        if (acquired++) throw Object.assign(new Error('rate_limited'),{statusCode:429,retryAfter:11})
        queued.open()
        await release.wait
        return ()=>{ released++ }
      }
      return ()=>{}
    }},
  })
  await f.send(first)
  const pending = f.post(job)
  await queued.wait
  f.env.FEATURE_TASK_MODE='false'
  release.open()
  const response = await pending
  assert.ok([200,503].includes(response.status))
  assert.equal(released,1)
  assert.equal(generated,0)
  assert.equal((await f.snapshot()).activeTask,null)
  f.env.FEATURE_TASK_MODE='true'
  const blocked = await f.post(job)
  assert.equal(blocked.status,429)
  assert.equal(blocked.headers.get('retry-after'),'11')
  assert.equal((await f.snapshot()).activeTask,null)
  await f.server.sweep()
  assert.equal(generated,0)
})

test('按配置排除扩展任务，扩展回执重放不扣新请求限额，推送仅发同一会话',{timeout:30_000},async t=>{
  let accepted = 0, releases = 0, swept = 0
  const f = await fixture(t,{
    ownsTask:run=>run.budget.profile.mode === 'task',
    async replay(ctx) { if (ctx.command.requestId === 'replay') return {replayed:true} },
    async snapshot(ctx) { assert.ok(ctx.db.isTransaction); return {checked:true} },
    async command(ctx) {
      assert.equal(ctx.command.expectedVersion,0)
      ctx.publish({type:'decision_update'})
      return {accepted:true}
    },
    async sweep() { swept++ },
    safety:{async beforeCommand() { accepted++; return ()=>{ releases++ } }},
  })
  const stream = await listen(f.root,f.cookie)
  t.after(stream.close)
  const cmd = {kind:'decision_init',expectedVersion:0}
  assert.ok((await f.send(cmd)).accepted)
  assert.equal((await stream.next()).type,'decision_update')
  assert.ok((await f.send({...cmd,requestId:'replay'})).replayed)
  assert.equal(accepted,1)
  assert.equal(releases,1)
  await f.send(first)
  const {run,runs,scope} = await seeded(f,false)
  await f.server.sweep()
  assert.equal(swept,2)
  const snapshot = await f.snapshot()
  assert.ok(snapshot.extensions.checked)
  assert.equal(snapshot.tasks.length,0)
  assert.equal((await f.get('/task/'+run.runId)).status,404)
  assert.equal((await f.post({kind:'task_cancel',runId:run.runId})).status,404)
  assert.equal((await runs.get(scope,run.runId)).budget.calls,0)
  await runs.cancel({scope,runId:run.runId,expectedVersion:run.version})
})

test('已完成报告热关仍只读，事项版本推进后只显示状态和安全说明',async t=>{
  const f = await fixture(t)
  await f.send(first)
  const paused = await f.send(job)
  const done = await f.send({kind:'task_resume',expectedVersion:1,runId:paused.runId,runVersion:paused.runVersion,approved:true})
  assert.equal(done.status,'done')
  const path = '/task/'+done.runId
  f.env.FEATURE_TASK_MODE='false'
  assert.deepEqual((await (await f.get(path)).json()).report,done.report)
  await f.send({...first,requestId:'next',text:'继续讨论',expectedVersion:1})
  const hidden = await (await f.get(path)).json()
  assert.equal(hidden.status,'stale')
  assert.match(hidden.notice,/不可读取/)
  assert.equal(hidden.report,undefined)
  assert.equal(hidden.progress,undefined)
  assert.deepEqual(hidden.plan,[])
})

test('发布前的最新存储快照已失效时，不能用刚生成的旧结果覆盖遮蔽',async t=>{
  const {taskView} = await import('../src/routes/runtime.ts')
  const f = await fixture(t)
  await f.send(first)
  const {run,runs,scope} = await seeded(f,false)
  await runs.setGrantVersion(scope,run.grantVersion,run.grantVersion+1)
  const latest = await runs.get(scope,run.runId)
  const after = taskView(latest,{status:'done',steps:1,plan:run.plan,progress:[{step:1,actions:['report']}],
    report:{summary:'已过期的报告',findings:[],open_questions:[]}})
  assert.equal(after.status,'stale')
  assert.equal(after.report,undefined)
  assert.equal(after.progress,undefined)
  assert.deepEqual(after.plan,[])
  await runs.expire({scope,runId:run.runId,expectedVersion:run.version})
})
