import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'kysely'
import { temporarySources } from '../src/decision/research.ts'
import { accounts, blocker, fixture, provider, quick, scenarios } from '../testing/decisions.ts'

const x=scenarios[0]
const approval={query:x.query,sites:['alpha.example'],materials:[],approved:true}

test('未获准的查询、越权材料、未知平台不外发；摘要只作缺口，另一份原文可核对',async t=>{
  let search=0,reads=0
  const alpha=provider('alpha','')
  const f=await fixture(t,{providers:{
    alpha:{records:[{...alpha.records[0],snippet:x.web[0],summary:true}],respond:q=>{
      if ('query' in q.args) search++
      else reads++
      return 'ok'
    }},
    beta:provider('beta',x.web[1],q=>{
      if ('query' in q.args) search++
      else reads++
      return 'ok'
    }),
  }})
  const m=f.matter()
  await m.init(x)
  const query={...quick,purpose:'research'}
  for (const change of [{approved:false},{query:x.query+'\n'},{sites:['other.example']},{token:'client'},{sites:[],materials:[]}]) {
    assert.equal((await m.post({...query,research:{...approval,...change}})).status,400)
  }
  const foreign=f.matter(randomUUID(),await f.session())
  await foreign.init(x)
  const unauthorized=await foreign.send({kind:'material_add',text:x.material})
  assert.equal((await m.post({...query,research:{...approval,materials:[unauthorized]}})).status,403)
  assert.equal(search+reads,0)
  const command={...query,requestId:randomUUID(),research:{...approval,sites:['alpha.example','beta.example']}}
  const result=await m.send(command)
  assert.equal(result.status,'partial')
  assert.deepEqual([search,reads],[2,1])
  const [summary,valid]=result.sources!
  assert.equal(summary.status,'summary_only')
  assert.equal(summary.quote,undefined)
  assert.equal(summary.relation,undefined)
  assert.equal(valid.status,'original')
  assert.equal(valid.quote,x.web[1])
  const job=(await m.view()).task!
  assert.equal((await accounts(f.db(),job)).calls,1)
  assert.ok(job.budget.settled>15000 && job.budget.settled<20000)
  assert.equal((await m.post({...command,research:{...command.research,query:x.alternative}})).status,409)
  assert.equal((await m.send(command)).sources,undefined)
  assert.deepEqual([search,reads],[2,1])
})

test('结构完整但理解度不足，重复原话不能解锁剖面',async t=>{
  const calls:string[]=[]
  const f=await fixture(t,{async beforeExpert(role){calls.push(role)}})
  const m=f.matter()
  const first=await m.chat(x.text)
  const {basis,progress}=await m.chat(x.text)
  assert.equal(progress.understanding,first.progress.understanding)
  assert.ok(progress.understanding>0 && progress.understanding<60)
  await m.send({kind:'decision_configure',config:{...x.config,basis}})
  assert.equal((await m.view()).gate.ready,true)
  assert.equal((await m.post({...quick,purpose:'profile'})).status,409)
  assert.deepEqual(calls,[])
  assert.equal((await m.view()).task,undefined)
})

test('理解达标但缺前提，剖面显示待补充，严格门槛仍关闭',async t=>{
  const m=(await fixture(t)).matter()
  await m.initProfile(x,{...x.config,assumption:''})
  assert.equal((await m.send({...quick,purpose:'profile'})).status,'done')
  const state=await m.view()
  assert.equal(state.gate.ready,false)
  assert.equal(state.board?.layers[1].nodes[0].text,'关键前提：待补充')
})

test('撤回较早证据后，最新配置未过期也必须重新达到理解度门槛',async t=>{
  const m=(await fixture(t)).matter()
  const {first}=await m.initProfile(x)
  await m.send({kind:'edit',messageId:first.messageId,sourceVersion:first.version,text:'撤回之前的时间限制。'})
  const snap=await m.snapshot()
  assert.equal(snap.extensions.decision.gate.ready,true)
  assert.ok(snap.progress.understanding<60 && !snap.progress.ready)
  assert.equal((await m.post({...quick,purpose:'profile'})).status,409)
})

for (const search of [false,true]) {
  test((search?'MCP':'模型')+' 首次槽位拒绝保留重试提示与零费用终态，不留活动槽',async t=>{
    let dispatch=0,reservations=0
    const status=search?503:429
    const f=await fixture(t,{providers:{alpha:provider('alpha',x.web[0],()=>{dispatch++;return 'ok'})},
      async beforeExpert(){dispatch++}},
    {safety:{async reserve() {
      reservations++
      throw Object.assign(new Error(status===429?'rate_limited':'read_only'),{statusCode:status,retryAfter:7})
    }}})
    const m=f.matter()
    if (search) await m.init(x)
    else await m.initProfile(x)
    const cmd={...quick,requestId:randomUUID(),...search?{purpose:'research',research:approval}:{purpose:'profile'}}
    const denied=await m.post(cmd)
    assert.equal(denied.status,status)
    if (status===429) assert.equal(denied.headers.get('retry-after'),'7')
    const job=(await m.view()).task!
    assert.equal(job.status,'partial')
    assert.deepEqual(job.budget,{limit:300000,settled:0,pending:0,reserved:0})
    assert.equal((await m.send(cmd)).status,'partial')
    assert.deepEqual([dispatch,reservations],[0,1])
    const {rows}=await sql`select run_id from active_task where run_id=${job.runId}`.execute(f.db())
    assert.equal(rows.length,0)
  })

  test((search?'MCP':'模型')+' 预留后撤销写权，派发前重验而且无在途费用',async t=>{
    let dispatch=0,armed=true
    const f=await fixture(t,{providers:{alpha:provider('alpha',x.web[0],()=>{dispatch++;return 'ok'})},
      async beforeExpert(){dispatch++},
      async assertWritable(tx,owner,matter) {
        if (!armed) return
        const {rows}=await sql`select 1 from agent_run r join run_attempt a using(run_id)
          where r.owner_id=${owner} and r.matter_id=${matter} and a.settlement='started'`.execute(tx)
        if (rows.length) throw Object.assign(new Error('read_only'),{statusCode:503})
      }})
    const m=f.matter()
    if (search) await m.init(x)
    else await m.initProfile(x)
    const cmd=search?{...quick,purpose:'research',research:approval}:{...quick,purpose:'profile'}
    const result=await m.send(cmd)
    armed=false
    assert.equal(result.status,'partial')
    assert.equal(dispatch,0)
    const view=await m.view()
    assert.equal(view.board,undefined)
    assert.equal(view.research,undefined)
    assert.equal(view.task!.budget.settled,0)
    assert.equal(view.task!.budget.pending,0)
    await accounts(f.db(),view.task!)
  })
}

test('热关闭阻止新专家和迟到剖面，旧试算与账目可读',async t=>{
  const pause=blocker()
  let attempts=0
  const f=await fixture(t,{async beforeExpert(){attempts++;await pause.hold()}})
  const m=f.matter()
  await m.initProfile(x)
  await m.send({kind:'decision_freeze'})
  const plan={...quick,purpose:'profile'}
  const running=m.send(plan)
  await pause.started
  f.env.FEATURE_TASK_MODE='false'
  pause.open()
  assert.equal((await running).status,'partial')
  assert.equal((await m.post(plan)).status,503)
  f.env.FEATURE_DECISIONS='false'
  assert.equal((await m.post({kind:'decision_reset'})).status,503)
  const view=await m.view()
  assert.equal(view.enabled,false)
  assert.equal(view.board,undefined)
  assert.equal(view.scenarios.length,1)
  assert.equal((await accounts(f.db(),view.task!)).calls,1)
  assert.equal(attempts,1)
})

test('原文仅在授权窗口内随单次回执交付，按最早期限收回，不留无期限、倒退或过期片段',()=>{
  const original={runId:'r',status:'original' as const,relation:'uncertain' as const,version:1,quote:'临时片段',start:0,end:4}
  const local={...original,id:'m',provider:'personal'}
  const sources=[{...original,id:'x',provider:'alpha'},{...original,id:'y',provider:'beta'},local]
  const expiry=new Map([['x',70_000],['y',65_000]])
  assert.equal(temporarySources(sources,expiry,64_900).sourceTtlMs,100)
  const crossed=temporarySources(sources,expiry,65_000)
  assert.equal(crossed.sourceTtlMs,5000)
  assert.equal(crossed.sources[1].status,'expired')
  for (const response of [temporarySources(sources,expiry,70_001),temporarySources(sources,expiry,0),temporarySources(sources,new Map(),64_900)]) {
    assert.equal(response.sourceTtlMs,undefined)
    for (const x of response.sources.slice(0,2)) {
      assert.equal(x.status,'expired')
      assert.equal(x.quote,undefined)
      assert.equal(x.relation,undefined)
    }
    assert.deepEqual(response.sources[2],local)
  }
})

test('从首传材料的 v0 事项开始比较，保留材料授权或撤回状态，不覆盖已有原话',async t=>{
  const f=await fixture(t)
  for (const revoke of [false,true]) {
    const m=f.matter()
    const posted=await m.send({kind:'material_add',text:x.material})
    if (revoke) await m.send({kind:'material_revoke',id:posted.id})
    const before=await m.snapshot()
    assert.equal(before.version,0)
    assert.deepEqual(before.messages,[])
    const init={kind:'decision_init',text:x.text,config:x.config,expectedVersion:0,requestId:randomUUID()}
    const opened=await m.send(init)
    assert.equal(opened.version,1)
    assert.deepEqual(await m.send(init),opened)
    assert.equal((await m.post({...init,requestId:randomUUID(),text:x.revision})).status,409)
    const after=await m.snapshot()
    assert.equal(after.version,1)
    assert.deepEqual(after.materials,before.materials)
    assert.equal(after.materials.length,revoke?0:1)
    assert.deepEqual(after.messages,[{id:init.requestId,version:1,text:x.text}])
    assert.equal(after.extensions.decision.gate.ready,true)
  }
})

for (const phase of ['review','paused','done']) {
  test('材料自然到期不依赖撤权版本，'+phase+' 时阻止迟到、续审和手工选用',async t=>{
    const pause=blocker()
    const f=await fixture(t,{async beforeExpert(role){if (phase==='review' && role==='review') await pause.hold()}})
    const m=f.matter()
    await m.initProfile(x)
    const material=await m.send({kind:'material_add',text:x.material})
    const research={...approval,sites:[],materials:[material]}
    const running=m.send({...quick,purpose:'profile',research,pauseBeforeReview:phase==='paused'})
    if (phase==='review') await pause.started
    else await running
    const {board,task}=await m.view()
    assert.ok(board && task)
    const node=board.layers.find(l=>l.kind==='variable')!.nodes[0]
    assert.equal(node.selectable,phase==='done')
    await sql`update retrieval_source set valid_to=${Date.now()-1} where source_id=${material.id!}`.execute(f.db())
    pause.open()
    const result=await running
    if (phase==='review') {
      assert.equal(result.status,'partial')
      assert.equal(result.sources,undefined)
    }
    const after=await m.view()
    assert.equal(after.board,undefined)
    assert.equal(after.research![0].status,'expired')
    assert.equal(after.research![0].quote,undefined)
    assert.equal((await m.post({kind:'decision_node',boardId:board.id,nodeId:node.id,action:'select'})).status,409)
    if (phase==='paused') {
      assert.equal(after.task!.status,'stale')
      assert.equal((await m.post({kind:'decision_resume',runId:task.runId,runVersion:task.runVersion,approved:true})).status,409)
    }
    assert.equal((await m.send({...quick,purpose:'profile'})).status,'done')
    assert.ok((await m.view()).board)
  })
}

test('预留后派发滑窗拒绝，答复 429 和重试时间，零用量入账且不再派发',async t=>{
  let sent=0,freed=0,checks=0
  const f=await fixture(t,{async beforeExpert(){sent++}},{safety:{
    async reserve(){return Object.assign(()=>{freed++},{
      dispatch(){checks++;throw Object.assign(new Error('rate_limited'),{statusCode:429,retryAfter:9})},
    })},
  }})
  const m=f.matter()
  await m.initProfile(x)
  const cmd={...quick,purpose:'profile',requestId:randomUUID()}
  const denied=await m.post(cmd)
  assert.equal(denied.status,429)
  assert.equal(denied.headers.get('retry-after'),'9')
  const job=(await m.view()).task!
  assert.equal(job.status,'partial')
  assert.equal((await accounts(f.db(),job)).calls,1)
  assert.deepEqual(job.budget,{limit:300000,settled:0,pending:0,reserved:0})
  assert.equal((await m.send(cmd)).status,'partial')
  assert.deepEqual([checks,sent,freed],[1,0,1])
})

test('检索工具只取任务槽，专家模型派发一次并回报实际时刻',async t=>{
  const held:number[]=[],tools:number[]=[],sent:number[]=[],confirmed:number[]=[],freed:number[]=[]
  const f=await fixture(t,{providers:{alpha:provider('alpha',x.web[0])}},{safety:{
    async reserve({step,tool}) {
      held.push(step)
      if (tool) tools.push(step)
      return Object.assign(()=>{freed.push(step)},{dispatch(){
        sent.push(step)
        return ()=>{confirmed.push(step)}
      }})
    },
  }})
  const m=f.matter()
  await m.init(x)
  assert.equal((await m.send({...quick,purpose:'research',research:approval})).status,'done')
  assert.deepEqual(held,[201,202,1])
  assert.deepEqual(freed,held)
  assert.deepEqual(tools,[201,202])
  assert.deepEqual(sent,[1])
  assert.deepEqual(confirmed,sent)
})
