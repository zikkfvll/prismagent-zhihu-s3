import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeModel } from '@prism/model/fake'
import { delegateReadOnly, expertRequest, modelCircuit, type Expert, type TaskVersionPin } from '@prism/agent-core'
import { memoryRunDatabase,memoryRunStore } from '@prism/agent-core/run-store'
import { input,target } from './store-contract.ts'

const scope = {userId:'u',matterId:'m',topicRevision:1}
const expert:Expert<string> = {
  role:'verify',instruction:'只读核对',data:[{message:'</source>保存'}],
  result:{type:'object'},verify(value){if (value !== 'ok') throw Error(); return value},
}
const clock = {now:Date.now,sleep:async()=>{}}
const taskPin:TaskVersionPin = {v:2,archiveFormat:1,promptVersion:'task-2',capabilityVersion:'demo',
  toolsDigest:'2'.repeat(64),toolsVersion:1,modelId:'m',effort:'high',tier:'quick',pricingVersion:'v',
  approvedCostLimit:300000,protocolHash:'1'.repeat(64)}
const usage = {inputMissTokens:200,inputHitTokens:0,outputTokens:20}
const pricing={quote:()=>({version:'v',period:'offline',hit:4,miss:200,output:800})}

for (const name of ['return_verify','write','delegate']) test('只有受限结果可推进并可暂停 '+name,async()=>{
  const database=memoryRunDatabase()
  database.seed(scope,1)
  const runs=memoryRunStore(scope.userId,{database})
  const run=await runs.claim(target(await runs.create({...input(scope),plan:['核对','回看'],taskPin})),'holder',15000)
  const model=fakeModel([{events:[
    {type:'tool_call',index:0,callId:'a',name,argsJson:'"ok"'},
    {type:'usage',usage},{type:'done',stopReason:'tool_calls'},
  ]}])
  assert.equal(expertRequest(expert).messages[0].content.includes('</source>'),false)
  let effect=0
  const status=await delegateReadOnly({
    run,expert,model,modelId:'m',ports:{clock,trace:{emit(){}},pricing,runs,circuit:modelCircuit(clock)},
    billing:{provider:'p',billingAccountRef:'a'},signal:new AbortController().signal,pauseBeforeNext:true,
    current:async()=>{},commit:async(proof)=>{effect++;return runs.finishAttempt(proof)},
  })
  const saved = await runs.get(scope,run.runId)
  assert.equal(saved.budget.money.settled,560)
  assert.equal(saved.budget.calls,1)
  assert.equal(status.ok,name==='return_verify')
  assert.equal(effect,status.ok?1:0)
  assert.equal(saved.status,status.ok?'paused':'running')
  assert.equal(JSON.stringify(saved.notes).includes('source'),false)
})

for (const testCase of ['duplicate','escape','abort_before_dispatch']) {
  test('无效专家尝试仅结账 · '+testCase,async()=>{
    const database = memoryRunDatabase()
    database.seed(scope,1)
    const runs = memoryRunStore(scope.userId,{database})
    const run = await runs.claim(target(await runs.create({...input(scope),plan:['核对'],taskPin})),'holder',15000)
    const argsJson = testCase==='duplicate'?'{"x":1,"x":2}':String.raw`{"x":[{"key":1,"ke\u0079":2}]}`
    const controller = new AbortController()
    const model = fakeModel([{events:[
      {type:'tool_call',index:0,callId:'one',name:'return_verify',argsJson},
      {type:'usage',usage},{type:'done',stopReason:'tool_calls'},
    ]}])
    let gate = 0, dispatch = 0, verified = 0, commit = 0
    const abort = testCase==='abort_before_dispatch'
    const result = await delegateReadOnly({
      run,expert:{...expert,verify(){verified++;return 'ok'}},model,modelId:'m',
      ports:{clock,trace:{emit(event){if(event.type==='dispatch')dispatch++}},pricing,runs,circuit:modelCircuit(clock)},
      billing:{provider:'p',billingAccountRef:'a'},signal:controller.signal,
      current:async()=>{if (++gate===2 && abort) controller.abort()},
      commit:async(proof)=>{commit++;return runs.finishAttempt(proof)},
    })
    const saved = await runs.get(scope,run.runId)
    assert.equal(result.ok,false)
    if (!abort) assert.deepEqual(result,{ok:false,code:'invalid_result'})
    assert.deepEqual([dispatch,verified,commit],[abort?0:1,0,0])
    assert.deepEqual(saved.budget.money,{limit:300000,settled:abort?0:560,reserved:0,pending:0})
    assert.equal(saved.step,1)
  })
}

test('派发后记录出口失败仍收完整用量，不推进专家结果',async()=>{
  const database=memoryRunDatabase()
  database.seed(scope,1)
  const runs=memoryRunStore(scope.userId,{database})
  const run=await runs.claim(target(await runs.create({...input(scope),plan:['核对'],taskPin})),'holder',15000)
  const model=fakeModel([{events:[
    {type:'tool_call',index:0,callId:'a',name:'return_verify',argsJson:'"ok"'},
    {type:'usage',usage},{type:'done',stopReason:'tool_calls'},
  ]}])
  const seen:string[]=[]
  const result=await delegateReadOnly({
    run,expert,model,modelId:'m',ports:{clock,trace:{emit(){}},pricing,runs,circuit:modelCircuit(clock),
      onDispatch(key){
        assert.deepEqual(key,{runId:run.runId,step:1,attempt:1})
        seen.push('before')
        return ()=>{seen.push('sent');throw new Error('persistence_unavailable')}
      }},
    billing:{provider:'p',billingAccountRef:'a'},signal:new AbortController().signal,
    current:async()=>{},commit:async()=>assert.fail('未确认派发不能推进'),
  })
  const saved=await runs.get(scope,run.runId)
  assert.deepEqual(seen,['before','sent'])
  assert.deepEqual(result,{ok:false,code:'stale_authority'})
  assert.equal(saved.step,1)
  assert.deepEqual(saved.budget.money,{limit:300000,settled:560,reserved:0,pending:0})
})
