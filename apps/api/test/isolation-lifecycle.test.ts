import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sql } from 'kysely'
import {
  attachIsolation, changeMatter, createGuest, mysqlRunStore, readMatter, type Db,
} from '@prism/db'
import { digest } from '@prism/agent-core/run-store'
import { denied } from '@prism/memory'
import { mysqlMemory } from '@prism/memory/mysql'
import { materialCommand, readMaterial } from '../src/adapters/materials.ts'
import { lifecycle } from '../src/isolation/lifecycle.ts'
import { privacy, traces } from '../src/isolation/privacy.ts'
import { hash } from '../src/isolation/access.ts'
import { targetKey } from '../src/isolation/journal.ts'
import { begin, bill, commit, firstMessage, guard, input, only, report, start, target } from '../testing/store-contract.ts'
import { plan } from '../testing/pressure.ts'
import { isolated } from '../testing/isolation.ts'

async function erase(db:Db,key:{owner:string,matter:string},expectedVersion=1) {
  const {rows:[row]}=await sql<{scope_revision:number}>`select scope_revision from isolation_activity
    where owner_id=${key.owner} and matter_id=${key.matter}`.execute(db)
  return {requestId:randomUUID(),expectedVersion,expectedScopeRevision:row.scope_revision,confirm:true as const}
}
const free = { writable: () => true, invalidate: () => {} }
const day = 86_400_000
async function visitor(db: Db) {
  const session = { tokenHash: hash(randomUUID()) }
  await createGuest(db,session)
  const { owner_id: owner } = await db.selectFrom('guest_session').select('owner_id')
    .where('token_hash','=',session.tokenHash).executeTakeFirstOrThrow()
  async function open(matter = randomUUID() as string, text = plan.erase.messages[0]) {
    await changeMatter(db,session,randomUUID(),{ kind:'open',matterId:matter,messageId:firstMessage.id,text })
    return { key:{owner,matter}, scope:{ userId:owner,matterId:matter,topicRevision:1 } }
  }
  return { session,owner,open }
}

test('MySQL deletion seals across readers, retries after crash, clears derived copies, settles late bills once', async t => {
  const { db, peer, database, dir } = await isolated(t)
  const evicted: string[] = []
  const life = await lifecycle(db,database,dir,{
    ...free, invalidate: (_owner,matter,linked,facts) => evicted.push(matter,...linked,...facts),
    afterSeal() { throw new Error('simulated interruption') },
  })
  const { session, owner,open } = await visitor(db)
  const other = await visitor(db)
  const { key,scope } = await open()
  const { matter } = key
  const control = await open(randomUUID(),'独立记录')
  await other.open(matter,'另一位访客的原话')
  const memory = (matterId: string) => mysqlMemory(db,session,{
    scope:{matterId,domain:'personal',purpose:'decision',topic:1},turn:firstMessage.id,
  })
  const here = memory(matter), there = memory(control.key.matter)
  const rights = { ...denied, retain:true, excerpt:true, recommend:true, cite:true }
  await here.grant(0,rights)
  const added = await here.add(await here.select([firstMessage.id]), {
    ref:'m1',quote:plan.erase.messages[0],shared:true,
    label:{subject:'本人',slot:'展览',value:'玻璃徽章',polarity:'positive'},
  })
  assert.equal(added.action,'ADD')
  await there.grant(1,rights)
  assert.equal((await there.visible({use:'recommend',validAt:Date.now()})).length,1)
  const shared = await there.record(2,{
    options:['a','b'],conditions:[],questions:[],choice:null,confirmedReasons:[plan.erase.messages[0]],
    followUp:{dueAt:null,visitedAt:null,outcome:null},factIds:[added.ids[0]],ledger:[],shared:false,
  })
  assert.ok(await there.replay(shared))
  await materialCommand(db,scope,{kind:'material_add',requestId:'manifest',text:plan.erase.material},async () => {})
  const runs = mysqlRunStore(db,session,{teamId:owner})
  const run = await start(runs,scope)
  const pending = begin(run)
  assert.equal((await runs.beginAttempt(pending)).kind,'started')
  const linked = mysqlRunStore(db,session,{teamId:owner,dependencies:() => [{
    kind:'memory',id:'memory:'+added.ids[0],version:1,quote:'',start:0,end:0,
  }]})
  const copy = await start(linked,control.scope,'copied')
  const attempt = begin(copy)
  await linked.beginAttempt(attempt)
  await linked.finishAttempt(commit(attempt,bill(randomUUID()),{
    actions:[{kind:'report',payload:{summary:plan.erase.messages[0],findings:[],open_questions:[]}}],
    notes:[{callId:'a',text:plan.erase.messages[0]}],next:{status:'done'},
  }))
  await assert.rejects(life.recordReview(key,false))
  await life.recordReview(key,true)
  const audit = await traces(db,database,key,life)
  assert.equal(audit.traces.length,1)
  assert.equal(audit.reviews.length,1)
  const download = JSON.stringify(await privacy(db,key,life,true))
  assert.ok(download.includes(plan.erase.material) && download.includes(plan.erase.messages[0]))
  assert.ok(!download.includes(session.tokenHash) && !download.includes(owner))
  await assert.rejects(life.erase(key,await erase(db,key,0)), { code:'conflict' })
  assert.ok(await readMatter(db,session,matter))
  const command = await erase(db,key)
  assert.equal(await life.erase(key,command),false)
  assert.ok(evicted.includes(matter) && evicted.includes(added.ids[0]) && evicted.includes(control.key.matter))
  await assert.rejects(readMatter(db,session,matter),{code:'not_found'})
  await assert.rejects(here.review(),{code:'not_found'})
  await assert.rejects(traces(db,database,key,life),{code:'not_found'})
  await assert.rejects(open(matter),{code:'not_found'})
  await assert.rejects(runs.get(scope,run.runId),{code:'not_found'})
  assert.equal(await there.replay(shared),null)
  assert.equal((await there.visible({use:'recommend',validAt:Date.now()})).length,0)
  assert.equal((await readMatter(db,session,control.key.matter)).messages[0].text,'独立记录')
  assert.equal((await readMatter(db,other.session,matter)).messages[0].text,'另一位访客的原话')
  const restarted = await lifecycle(peer,database,dir,free)
  assert.equal(await restarted.erase(key,command),true)
  await assert.rejects(restarted.erase(key,{...command,requestId:randomUUID()}),{code:'not_found'})
  await assert.rejects(readMatter(peer,session,matter),{code:'not_found'})
  await assert.rejects(changeMatter(peer,session,'reopen',{kind:'open',matterId:matter,messageId:'m',text:'bad'}))
  assert.equal(await readMaterial(peer,scope,'manifest',1),null)
  const {rows} = await sql`select 1 from agent_run where run_id=${run.runId}
    union all select 1 from run_step where run_id=${copy.runId} and result is not null
    union all select 1 from agent_run where run_id=${copy.runId} and notes like ${'%'+plan.erase.messages[0]+'%'}
    union all select 1 from isolation_trace where owner_id=${owner} and matter_id=${matter}
    union all select 1 from prism_p1_beta_ci_evaluation.approved_sample where target=${targetKey(owner,matter)}
    union all select 1 from retrieval_scope where owner_id=${owner} and matter_id=${matter}
    union all select 1 from memory_fact where owner_id=${owner}
    union all select 1 from memory_decision where owner_id=${owner}
    union all select 1 from memory_effect_dependency where owner_id=${owner}
    union all select 1 from request_receipt where owner_id=${owner} and matter_id=${matter}`.execute(db)
  assert.equal(rows.length,0)
  const log = readFileSync(join(dir,'deletions.log'),'utf8')
  for (const forbidden of [owner,matter,plan.erase.messages[0],command.requestId]) assert.ok(!log.includes(forbidden))
  const proof = async () => (await sql<{state:string, paid:number}>`select * from isolation_bill
    where anonymous_id=${digest([run.runId,1,1])}`.execute(db)).rows[0]
  const snapshot = await proof()
  assert.equal(snapshot.state,'pending')
  for (const forbidden of [owner,matter,run.runId,plan.erase.messages[0]]) assert.ok(!JSON.stringify(snapshot).includes(forbidden))
  const late = commit(pending,bill(randomUUID()))
  await assert.rejects(mysqlRunStore(peer,other.session,{teamId:owner}).finishAttempt(late),{code:'not_found'})
  const results = await Promise.all([runs.finishAttempt(late),mysqlRunStore(peer,session,{teamId:owner}).finishAttempt(late)])
  assert.ok(results.every(r => !r.advanced && r.charge.state === 'settled'))
  assert.equal((await proof()).paid,26400)
  const {rows:[account]} = await sql<{pending:number,reserved:number,settled:number}>`select pending,reserved,settled
    from budget_bucket where layer='user' and subject_key=${owner}`.execute(db)
  assert.deepEqual(account,{pending:0,reserved:0,settled:52800})
  const conflicting = await runs.finishAttempt(only(pending,bill(randomUUID())))
  assert.equal(conflicting.charge.state,'frozen')
  assert.equal((await proof()).paid,26400)
  const same = mysqlRunStore(db,other.session,{teamId:owner})
  const independent = mysqlRunStore(db,other.session,{teamId:other.owner})
  const blocked = await other.open(), allowed = await other.open()
  const blockedJob = begin(await start(same,blocked.scope,'same-team'))
  const allowedJob = begin(await start(independent,allowed.scope,'different-team'))
  assert.equal((await same.beginAttempt(blockedJob)).kind,'denied')
  assert.equal((await independent.beginAttempt(allowedJob)).kind,'started')
  await independent.finishAttempt(only(allowedJob,bill(randomUUID())))
})

test('MySQL retention expires task outputs, materials, traces, reviews, matters and anonymous bills at their boundaries', async t => {
  const { db, database,dir } = await isolated(t)
  let now = Date.now()
  const life = await lifecycle(db,database,dir,{...free,now:() => now})
  const {owner,session,open} = await visitor(db)
  const {key,scope} = await open(randomUUID(),firstMessage.text)
  const store = mysqlRunStore(db,session,{teamId:owner})
  const run = await start(store,scope), attempt = begin(run)
  assert.equal((await store.beginAttempt(attempt)).kind,"started")
  assert.equal((await store.finishAttempt(commit(attempt,bill(randomUUID()),report))).advanced,true)
  await life.recordReview(key,true)
  await materialCommand(db,scope,{kind:'material_add',requestId:'mat',text:plan.erase.material},async () => {})
  const counts = async () => (await sql<{results:number,traces:number,reviews:number,bills:number}>`select
    (select count(*) from isolation_trace where owner_id=${owner}) traces,
    (select count(*) from prism_p1_beta_ci_evaluation.approved_sample where target=${targetKey(owner,key.matter)}) reviews,
    (select count(*) from run_step where run_id=${run.runId} and result is not null) results,
    (select count(*) from isolation_bill where anonymous_id=${digest([run.runId,1,1])}) bills`.execute(db)).rows[0]
  // Age only this visitor. Other tests can share the same persistent volume.
  now = Date.now()
  const age = now - 6 * day
  await sql`update isolation_result set finished_at=${age} where run_id=${run.runId}`.execute(db)
  await sql`update isolation_trace set at_ms=${age} where owner_id=${owner}`.execute(db)
  await sql`update retrieval_source d join retrieval_scope s using(scope_id)
    set d.recorded_at=${age} where s.owner_id=${owner}`.execute(db)
  await life.sweep()
  assert.deepEqual(await counts(),{traces:1,reviews:1,results:1,bills:0})
  now += day
  await life.sweep()
  assert.deepEqual(await counts(),{traces:0,reviews:1,results:0,bills:0})
  assert.equal(await readMaterial(db,scope,'mat',1),null)
  assert.equal((await readMatter(db,session,key.matter)).messages[0].text,firstMessage.text)
  await sql`update isolation_activity set active_at=${now - 30*day} where owner_id=${owner}`.execute(db)
  await sql`update prism_p1_beta_ci_evaluation.approved_sample set at_ms=${now - 30*day}
    where target=${targetKey(owner,key.matter)}`.execute(db)
  now -= 1
  const {expiresAt} = await privacy(db,key,life)
  assert.equal(expiresAt,now+1)
  now++
  await assert.rejects(life.readable(db,owner,key.matter),{code:'not_found'})
  await life.sweep()
  assert.deepEqual(await counts(),{traces:0,reviews:0,results:0,bills:1})
  await assert.rejects(readMatter(db,session,key.matter))
  await sql`update isolation_bill set priced_at=${now - 90*day}
    where anonymous_id=${digest([run.runId,1,1])}`.execute(db)
  await life.sweep()
  assert.equal((await counts()).bills,0)
})

test('MySQL close during an attempt accepts only the meter and rejects further operations', async t => {
  const { db, database,dir } = await isolated(t)
  let enabled = true
  await lifecycle(db,database,dir,{...free,writable:() => enabled})
  const {session,owner,open} = await visitor(db)
  const { key,scope } = await open(randomUUID(),firstMessage.text)
  const runs = mysqlRunStore(db,session,{teamId:owner}), run = await start(runs,scope)
  const b = begin(run)
  assert.equal((await runs.beginAttempt(b)).kind,"started")
  enabled = false
  const result = await runs.finishAttempt(commit(b,bill(randomUUID()),report))
  assert.equal(result.advanced,false)
  assert.equal(result.charge.state,'settled')
  await assert.rejects(runs.create({...input(scope,'again'),profile:{mode:'chat',funding:'team'}}),{statusCode:503})
  await assert.rejects(changeMatter(db,session,'edit',{
    kind:'edit',matterId:key.matter,topic:1,expectedVersion:1,sourceVersion:1,messageId:firstMessage.id,text:'bad',
  }),{statusCode:503})
  assert.equal((await readMatter(db,session,key.matter)).version,1)
  await runs.cancel(target(run))
  enabled = true
  await changeMatter(db,session,'edit',{
    kind:'edit',matterId:key.matter,topic:1,expectedVersion:1,sourceVersion:1,messageId:firstMessage.id,text:'ok',
  })
  assert.equal((await readMatter(db,session,key.matter)).version,2)
})

test('an independently restored evaluation store cannot revive deleted samples', async t => {
  const { db, peer, database,dir } = await isolated(t)
  const life = await lifecycle(db,database,dir,free)
  const {owner,open,session} = await visitor(db)
  const {key,scope} = await open()
  const store = mysqlRunStore(db,session,{teamId:owner})
  const attempt = begin(await start(store,scope))
  assert.equal((await store.beginAttempt(attempt)).kind,'started')
  await life.recordReview(key,true)
  const target = targetKey(owner,key.matter)
  const samples = () => sql`select * from prism_p1_beta_ci_evaluation.approved_sample where target=${target}`.execute(db)
  const {rows:[copy]} = await samples()
  assert.ok(copy)
  assert.equal(await life.erase(key,await erase(db,key)),true)
  assert.equal((await samples()).rows.length,0)
  const restore = () => sql`insert into prism_p1_beta_ci_evaluation.approved_sample
    values(${sql.join(Object.values(copy))})`.execute(db)
  await restore()
  assert.equal((await samples()).rows.length,1)
  await life.sweep()
  assert.equal((await samples()).rows.length,0)
  await restore()
  await lifecycle(peer,database,dir,free)
  assert.equal((await samples()).rows.length,0)
})

test('an interrupted seal holds all related copies until its own recovery completes', async t => {
  const {db,database,dir} = await isolated(t)
  let first = true
  const life = await lifecycle(db,database,dir,{ ...free,afterIntent() {
    if (first) { first=false; throw new Error('simulated failure after log flush') }
  } })
  const {open,session} = await visitor(db)
  const a = await open(), b = await open(), safe = await open()
  const command = await erase(db,a.key)
  assert.equal(await life.erase(a.key,command),false)
  await assert.rejects(readMatter(db,session,safe.key.matter),{code:'not_found'})
  assert.equal(await life.erase(b.key,await erase(db,b.key)),true)
  await assert.rejects(readMatter(db,session,safe.key.matter),{code:'not_found'})
  await life.sweep()
  assert.equal(await life.erase(a.key,command),true)
  assert.equal((await readMatter(db,session,safe.key.matter)).version,1)
})

test('deleted MCP searches keep only anonymous meters, including claims delivered after erasure',async t=>{
  const {db,peer,database,dir}=await isolated(t)
  const life=await lifecycle(db,database,dir,free)
  const {owner,session,open}=await visitor(db)
  const {key,scope}=await open()
  const store=mysqlRunStore(db,session,{teamId:owner})
  const initial=await store.create({...input(scope),taskPin:{
    v:2,archiveFormat:1,promptVersion:'task-2',capabilityVersion:'decision-v1',toolsDigest:'2'.repeat(64),
    toolsVersion:1,modelId:'offline',effort:'high',tier:'quick',pricingVersion:'v',approvedCostLimit:100,
    protocolHash:'1'.repeat(64),readTools:['search','read_source'],
  }})
  const run=await store.claim(target(initial),'holder',30_000)
  const charge=(step:number)=>({guard:guard(run),runId:run.runId,step,attempt:1 as const,minimum:40,
    call:{provider:'mcp',billingAccountRef:owner,inputTokens:0,inputLimit:0,maxTokens:0,
      quote:{version:'v',period:'offline',miss:0,hit:0,output:0},tool:{name:'search' as const,maxCostMicros:40}}})
  const pay=(step:number)=>({provider:'mcp',billingAccountRef:owner,providerRequestId:owner+'-'+step,
    toolCostMicros:31,usage:{inputMissTokens:0,inputHitTokens:0,outputTokens:0}})
  const [a,b]=[charge(201),charge(202)]
  assert.equal((await store.beginAttempt(a)).kind,'started')
  assert.equal((await store.beginAttempt(b)).kind,'started')
  await store.finishAttempt(only(a,pay(201)))
  await store.finishAttempt(only(b,null))
  assert.equal(await life.erase(key,await erase(db,key)),true)
  await lifecycle(peer,database,dir,free)
  const later=mysqlRunStore(peer,session,{teamId:owner})
  const payments=await Promise.all([later.finishAttempt(only(a,pay(201))),
    store.finishAttempt(only(b,pay(202))),later.finishAttempt(only(b,pay(202)))])
  assert.ok(payments.every(result=>!result.advanced && result.charge.state==='settled'))
  const {rows}=await sql<{paid:number}>`select * from isolation_bill
    where anonymous_id in (${digest([run.runId,201,1])},${digest([run.runId,202,1])})`.execute(db)
  assert.deepEqual(rows.map(row=>row.paid),[31,31])
  for (const blocked of [owner,key.matter,run.runId]) assert.ok(!JSON.stringify(rows).includes(blocked))
  const {rows:active}=await sql`select 1 from attempt_receipt where run_id=${run.runId}
    union all select 1 from attempt_hold where run_id=${run.runId}
    union all select 1 from run_attempt where run_id=${run.runId}`.execute(db)
  assert.equal(active.length,0)
})

test('old receipts expire even if the visitor is still editing the matter; approved revisions survive',async t=>{
  const {db,database,dir}=await isolated(t)
  const life=await lifecycle(db,database,dir,free)
  const {owner,session,open}=await visitor(db)
  const {scope,key}=await open(randomUUID(),firstMessage.text)
  const store=mysqlRunStore(db,session,{teamId:owner})
  const run=await start(store,scope)
  const attempt=begin(run)
  assert.equal((await store.beginAttempt(attempt)).kind,'started')
  const paid=commit(attempt,bill(randomUUID()),report)
  assert.equal((await store.finishAttempt(paid)).advanced,true)
  const old=Date.now()-91*day
  await sql`update isolation_result set finished_at=${old} where run_id=${run.runId}`.execute(db)
  await sql`update run_attempt set started_at=${old} where run_id=${run.runId}`.execute(db)
  await sql`update isolation_invoice set at_ms=${old} where anonymous_id=${digest([run.runId,1,1])}`.execute(db)
  await life.sweep()
  assert.equal((await store.get(scope,run.runId)).status,'done')
  assert.ok(await readMatter(db,session,key.matter))
  const {rows}=await sql`select 1 from run_attempt where run_id=${run.runId}
    union all select 1 from budget_event where run_id=${run.runId}
    union all select 1 from attempt_receipt where run_id=${run.runId}
    union all select 1 from isolation_invoice where anonymous_id=${digest([run.runId,1,1])}`.execute(db)
  assert.equal(rows.length,0)
  assert.equal((await sql`select 1 from ledger_revision where run_id=${run.runId}`.execute(db)).rows.length,1)
  await assert.rejects(store.finishAttempt(paid),{code:'not_found'})
})

// Measure billing by the original attempt's MySQL timestamp. Only this
// connection sees an old clock. The matter itself remains active today.
async function closeoutTotals(db:Db,payer:'team'|'personal'='team') {
  const {rows:[row]}=await sql<Record<string,string | number>>`select * from isolation_closeout where payer=${payer}`.execute(db)
  const fields=['attempts','paid_micros','pending_attempts','pending_micros','frozen_attempts','frozen_exposure_micros']
  if (row) assert.deepEqual(Object.keys(row),['payer',...fields])
  return fields.map(k=>Number(row?.[k] ?? 0))
}

for (const erased of [false,true]) {
  test(`90-day expiry counts each liability once after interruption (${erased?'erased':'active'} matters)`,async t=>{
    const {db,peer,database,dir}=await isolated(t)
    const at=Math.floor(Date.now()/1000)*1000
    let now=at-1
    const config={...free,now:()=>now}
    const life=await lifecycle(db,database,dir,config)
    const prior=await closeoutTotals(db)
    async function make(state:'pending'|'disputed'|'unpaid'|'paid') {
      const {owner,session,open}=await visitor(db)
      const {scope,key}=await open()
      const {attempt,amount}=await db.connection().execute(async tx=>{
        attachIsolation(tx,life.gate)
        await sql`set timestamp = ${(at-90*day)/1000}`.execute(tx)
        try {
          const store=mysqlRunStore(tx,session,{teamId:owner})
          const run=await start(store,scope)
          const attempt=begin(run)
          const started=await store.beginAttempt(attempt)
          assert.equal(started.kind,'started')
          const ticket=bill(randomUUID())
          const first=await store.finishAttempt(only(attempt,state==='pending'?null:
            state==='unpaid'?{...ticket,provider:'different'}:ticket))
          assert.equal(first.charge.state,state==='pending'?'pending':state==='unpaid'?'frozen':'settled')
          if (state==='disputed') {
            const conflict=await store.finishAttempt(only(attempt,bill(randomUUID())))
            assert.equal(conflict.charge.state,'frozen')
          }
          await store.cancel(target(await store.get(scope,run.runId)))
          return {attempt,amount:started.charge.amount}
        } finally { await sql`set timestamp = default`.execute(tx) }
      })
      if (erased) assert.equal(await life.erase(key,await erase(db,key)),true)
      return {scope,attempt,amount,owner,session}
    }
    const waiting=await make('pending')
    const disputed=await make('disputed')
    const empty=await make('unpaid')
    const paid=await make('paid')
    const entries=[waiting,disputed,empty,paid]
    const ids=entries.map(e=>digest([e.attempt.runId,e.attempt.step,e.attempt.attempt]))
    const active=async()=> (await sql`select 1 from run_attempt where run_id in (${sql.join(entries.map(e=>e.attempt.runId))})
      union all select 1 from isolation_bill where anonymous_id in (${sql.join(ids)})`.execute(db)).rows.length
    await life.sweep()
    assert.equal(await active(),4)
    assert.deepEqual(await closeoutTotals(db),prior)
    now=at
    let armed=false
    const interrupted=db.withPlugin({
      transformQuery({node}) {
        if (armed) throw new Error('interrupted_after_aggregate')
        if (node.kind==='RawNode' && node.sqlFragments[0].includes('insert into isolation_closeout')) armed=true
        return node
      },
      async transformResult({result}) { return result },
    })
    await assert.rejects(lifecycle(interrupted,database,dir,config),/interrupted_after_aggregate/)
    assert.equal(await active(),4)
    assert.deepEqual(await closeoutTotals(db),prior)
    const restarted=await lifecycle(peer,database,dir,config)
    assert.equal(await active(),0)
    const phase=[4,52_800,1,waiting.amount,2,disputed.amount-26_400+empty.amount]
    assert.deepEqual(await closeoutTotals(peer),prior.map((n,i)=>n+phase[i]))
    for (const {attempt,session,owner,scope} of entries) {
      const store=mysqlRunStore(peer,session,{teamId:owner})
      await assert.rejects(store.finishAttempt(only(attempt,bill(randomUUID()))),{code:'not_found'})
      if (!erased) {
        const run=await store.get(scope,attempt.runId)
        assert.equal(run.status,'cancelled')
        assert.equal(run.budget.frozen,true)
      }
      const {rows}=await sql`select 1 from attempt_hold where run_id=${attempt.runId}
        union all select 1 from budget_event where run_id=${attempt.runId}
        union all select 1 from attempt_conflict where run_id=${attempt.runId}
        union all select 1 from attempt_receipt where run_id=${attempt.runId}
        union all select 1 from budget_bucket where subject_key=${owner}
        union all select 1 from isolation_invoice where anonymous_id in (${sql.join(ids)})`.execute(peer)
      assert.equal(rows.length,0)
    }
    await restarted.sweep()
    assert.deepEqual(await closeoutTotals(peer),prior.map((n,i)=>n+phase[i]))
  })
}

test('two personal attempts on opposite sides of expiry retain only the newer pending receipt',async t=>{
  const {db,peer,database,dir}=await isolated(t)
  const at=Math.floor(Date.now()/1000)*1000
  let now=at
  const life=await lifecycle(db,database,dir,{...free,now:()=>now})
  const {owner,open,session}=await visitor(db)
  const {scope}=await open()
  const before=await closeoutTotals(db,'personal')
  const [a,b]=await db.connection().execute(async tx=>{
    attachIsolation(tx,life.gate)
    const legacy=(at-90*day)/1000
    await sql`set timestamp = ${legacy}`.execute(tx)
    try {
      const store=mysqlRunStore(tx,session,{teamId:owner})
      const job=await store.create({...input(scope),profile:{mode:'task',tier:'quick',funding:'personal'}})
      const run=await store.claim(target(job),'first',60_000)
      const a=begin(run)
      assert.equal((await store.beginAttempt(a)).kind,'started')
      const first=await store.finishAttempt(commit(a,bill(randomUUID())))
      assert.equal(first.advanced,true)
      await sql`set timestamp = ${legacy+1}`.execute(tx)
      const b=begin(first.run!)
      assert.equal((await store.beginAttempt(b)).kind,'started')
      assert.equal((await store.finishAttempt(only(b,null))).charge.state,'pending')
      await store.cancel(target(await store.get(scope,run.runId)))
      return [a,b]
    } finally { await sql`set timestamp = default`.execute(tx) }
  })
  await life.sweep()
  const remaining=()=>sql`select step_no from run_attempt where run_id=${a.runId}`.execute(db)
  assert.deepEqual((await remaining()).rows,[{step_no:b.step}])
  const restarted=await lifecycle(peer,database,dir,{...free,now:()=>now})
  const store=mysqlRunStore(peer,session,{teamId:owner})
  await assert.rejects(store.finishAttempt(only(a,bill(randomUUID()))),{code:'not_found'})
  const meter=only(b,bill(randomUUID()))
  assert.equal((await store.finishAttempt(meter)).charge.state,'settled')
  assert.equal((await store.finishAttempt(meter)).advanced,false)
  now+=1000
  await restarted.sweep()
  assert.equal((await remaining()).rows.length,0)
  const expected=[2,52_800,0,0,0,0]
  assert.deepEqual(await closeoutTotals(db,'personal'),before.map((n,i)=>n+expected[i]))
  await assert.rejects(store.finishAttempt(meter),{code:'not_found'})
})
