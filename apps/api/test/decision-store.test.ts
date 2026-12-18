import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { connect, migrate, migrateDecision, mysqlRunStore, withDecision, changeMatter } from '@prism/db'
import type { BeginAttempt, Receipt, TaskVersionPin } from '@prism/agent-core'
import { guard, input, only, target } from '../testing/store-contract.ts'
import { sessionFor } from '../src/session/index.ts'

test('MySQL · 两连接共享三层按次预留，取消后跨池补票只结一次，事务失败无半份状态',async t=>{
  const db = connect(), peer = connect()
  t.after(async()=>{await Promise.all([db.destroy(),peer.destroy()])})
  await migrate(db)
  await migrateDecision(db)
  await migrateDecision(peer)
  const {session}=await sessionFor(db)
  const {owner_id:userId}=await db.selectFrom('guest_session').select('owner_id')
    .where('token_hash','=',session.tokenHash).executeTakeFirstOrThrow()
  const scope={userId,matterId:randomUUID(),topicRevision:1}
  await changeMatter(db,session,'start',{kind:'open',matterId:scope.matterId,messageId:'basis',text:'原话'})
  const taskPin:TaskVersionPin = {v:2,archiveFormat:1,promptVersion:'task-2',capabilityVersion:'test',
    toolsDigest:'2'.repeat(64),toolsVersion:1,modelId:'m',effort:'high',tier:'quick',pricingVersion:'v',
    approvedCostLimit:100,protocolHash:'1'.repeat(64),readTools:['search','read_source']}
  const start=()=>withDecision(db,session,scope,{}, async r=>{
    const initial=await r.runs.create({...input(scope),taskPin})
    return r.runs.claim(target(initial),'holder',30000)
  })
  await assert.rejects(withDecision(peer,session,scope,{},async r=>{
    await r.runs.create({...input(scope),taskPin})
    throw new Error('simulate_abort')
  }),/simulate_abort/)
  const run=await start()
  const a=mysqlRunStore(db,session), b=mysqlRunStore(peer,session)
  const call=(step:number,cost:number):BeginAttempt=>({
    guard:guard(run),runId:run.runId,step,attempt:1,minimum:cost+20,
    call:{provider:'mcp',billingAccountRef:userId,inputTokens:0,inputLimit:0,maxTokens:0,
      quote:{version:'v',period:'offline',miss:0,hit:0,output:0},tool:{name:'search',maxCostMicros:cost}},
  })
  const left=call(201,45), right=call(202,35)
  assert.deepEqual((await Promise.all([a.beginAttempt(left),b.beginAttempt(right)])).map(x=>x.kind),['started','started'])
  assert.equal((await a.beginAttempt(call(203,1))).kind,'denied')
  const receipt=(step:number,toolCostMicros:number):Receipt=>({
    provider:'mcp',billingAccountRef:userId,providerRequestId:String(step),toolCostMicros,
    usage:{inputMissTokens:0,inputHitTokens:0,outputTokens:0},
  })
  await a.finishAttempt(only(left,receipt(201,45)))
  await b.finishAttempt(only(right,null))
  assert.deepEqual((await a.get(scope,run.runId)).budget.money,{limit:100,settled:45,pending:35,reserved:0})
  assert.equal((await b.beginAttempt(call(203,1))).kind,'denied')
  await a.cancel(target(run))
  const late=only(right,receipt(202,30))
  await Promise.all([a.finishAttempt(late),b.finishAttempt(late)])
  const result=await b.get(scope,run.runId)
  assert.equal(result.status,'cancelled')
  assert.deepEqual(result.budget.money,{limit:100,settled:75,pending:0,reserved:0})
  const {rows}=await sql<{n:number,paid:number}>`select count(*) n,sum(settled) paid from attempt_hold
    where run_id=${run.runId} group by layer`.execute(db)
  assert.equal(rows.length,3)
  for (const r of rows) assert.deepEqual([Number(r.n),Number(r.paid)],[2,75])
})
