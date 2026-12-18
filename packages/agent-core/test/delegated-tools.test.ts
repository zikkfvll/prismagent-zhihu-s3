import test from 'node:test'
import assert from 'node:assert/strict'
import { memoryRunDatabase,memoryRunStore } from '@prism/agent-core/run-store'
import type { BeginAttempt, Receipt, TaskVersionPin } from '@prism/agent-core/ports'
import { guard, input, only, target } from './store-contract.ts'

const version = 'test'
const scope = {userId:'u',matterId:'m',topicRevision:1}
const pay = (step:number,toolCostMicros:number):Receipt => ({
  provider:'mcp',billingAccountRef:'trial',providerRequestId:'r'+step,toolCostMicros,
  usage:{inputMissTokens:0,inputHitTokens:0,outputTokens:0},
})
async function task(pin = true) {
  const database=memoryRunDatabase()
  database.seed(scope,1)
  const store=memoryRunStore(scope.userId,{database})
  const taskPin:TaskVersionPin = {v:2,archiveFormat:1,promptVersion:'task-2',capabilityVersion:version,
    toolsDigest:'2'.repeat(64),toolsVersion:1,modelId:'m',effort:'high',tier:'quick',pricingVersion:'v',
    approvedCostLimit:100,protocolHash:'1'.repeat(64),readTools:['search','read_source']}
  const initial = await store.create({...input(scope),...(pin && {taskPin})})
  const run = await store.claim(target(initial),'lead',15000)
  const reserve=(step:number,maxCostMicros:number,keep=0):BeginAttempt=>({
    guard:guard(run),runId:run.runId,step,attempt:1,minimum:maxCostMicros+keep,
    call:{provider:'mcp',billingAccountRef:'trial',inputTokens:0,inputLimit:0,maxTokens:0,
      quote:{version,period:'offline',miss:0,hit:0,output:0},tool:{name:'search',maxCostMicros}},
  })
  return {store,run,reserve,read:()=>store.get(scope,run.runId)}
}

test('两笔工具在父预算预留，余量留给汇总，缺票待核，迟到只结一次',async()=>{
  const {store,reserve,read}=await task()
  const pair=[reserve(201,45,20),reserve(202,35,20)]
  assert.deepEqual((await Promise.all(pair.map(b=>store.beginAttempt(b)))).map(x=>x.kind),['started','started'])
  assert.equal((await store.beginAttempt(pair[0])).kind,'replay')
  assert.equal((await store.beginAttempt(reserve(203,1))).kind,'denied')
  assert.equal((await read()).budget.money.reserved,80)
  const first = only(pair[0],pay(201,45))
  await store.finishAttempt(first)
  await store.finishAttempt(only(pair[1],null))
  assert.equal((await read()).budget.money.pending,35)
  assert.deepEqual(await store.beginAttempt(reserve(203,1,20)),{kind:'denied',reason:'run'})
  assert.equal((await read()).budget.calls,0)
  assert.equal((await read()).budget.actions,2)
  await store.cancel(target(await read()))
  const late = only(pair[1],pay(202,30))
  await store.finishAttempt(late)
  await store.finishAttempt(late)
  assert.deepEqual((await read()).budget.money,{limit:100,reserved:0,pending:0,settled:75})
  await store.finishAttempt(only(pair[1],pay(202,31)))
  assert.equal((await read()).budget.frozen,true)
})

test('没有工具授权、越界步骤或伪造工具回执均拒绝',async()=>{
  const denied=await task(false)
  assert.equal((await denied.store.beginAttempt(denied.reserve(201,1))).kind,'denied')
  const {store,read,reserve}=await task()
  assert.equal((await store.beginAttempt(reserve(1,1))).kind,'denied')
  const b = reserve(201,10)
  assert.equal((await store.beginAttempt(b)).kind,'started')
  await store.finishAttempt(only(b,pay(201,11)))
  assert.equal((await read()).budget.frozen,true)
})
