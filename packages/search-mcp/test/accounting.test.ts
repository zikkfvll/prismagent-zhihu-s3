import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { balance, createLedger, worst } from '../src/ledger.ts'
import { createOfflineSearch, fakeProvider, type Price } from '../src/index.ts'
import { args, credentials, doc, errorIs, grant, limits, now, rig, scope, source } from './setup.ts'

const proof = (providerReceiptId:string,billed:boolean) =>
  ({ providerReceiptId,billed,inputHit:0,inputMiss:0,output:0 })
const price:Price = {basis:'per_success',version:'p1',search:5000,read:1000,emptyBilled:false}

for (const layer of ['team','user','run'] as const) test(layer + ' 在途、待核与已结算共占硬上限',async () => {
  const pending = Promise.withResolvers<'unknown'>(), started = Promise.withResolvers<void>()
  const r = rig({respond:() => { started.resolve(); return pending.promise }},{},{[layer]:9999})
  const key = r.meta()
  const open = r.client.search(key,args)
  await started.promise
  const amounts = () => r.service.totals(scope)[layer]
  assert.equal(amounts().reserved,5000)
  await assert.rejects(r.client.search(r.meta(),args),errorIs('BUDGET_EXCEEDED'))
  pending.resolve('unknown')
  const result = await open
  assert.equal(result.status,'unknown')
  assert.deepEqual(amounts(),{limit:9999,settled:0,reserved:0,pending:5000})
  await assert.rejects(r.client.search(r.meta(),args),errorIs('BUDGET_EXCEEDED'))
  const [{requestId}] = r.service.attempts(scope,key.request_id)
  assert.equal(requestId,result.attempts[0].requestId)
  assert.equal(r.service.receipt(scope,'a',requestId).status,'estimated')
  const paid = r.service.reconcile(scope,'a',requestId,proof('bill-1',true))
  assert.equal(paid.status,'reconciled')
  assert.deepEqual(paid,r.service.reconcile(scope,'a',requestId,proof('bill-1',true)))
  assert.deepEqual(amounts(),{limit:9999,settled:5000,reserved:0,pending:0})
  await assert.rejects(r.client.search(r.meta(),args),errorIs('BUDGET_EXCEEDED'))
  assert.equal(r.calls.length,1)
})

test('相同请求并发只派发一次，后续异参重放拒绝，禁缓存结果不二次返回',async () => {
  const r = rig(), key = r.meta()
  const [one,two] = await Promise.all([r.client.search(key,args),r.client.search(key,{...args})])
  assert.deepEqual(one,two)
  assert.notEqual(one.hits[0],two.hits[0])
  await assert.rejects(r.client.search(key,{...args,count:2}),errorIs('REQUEST_CONFLICT'))
  await assert.rejects(r.client.search({...key,max_cost_micros:key.max_cost_micros-1},args),errorIs('REQUEST_CONFLICT'))
  await assert.rejects(r.client.search(key,args),errorIs('REPLAY_EXPIRED'))
  assert.equal(r.service.totals(scope).team.settled,5000)
  assert.equal(r.calls.length,1)
})

test('迟到免费回执释放原预留日、不动新日；跨日运行额不重置',async () => {
  const r = rig({respond:() => 'unknown'},{},{user:5000,run:10000})
  const a = (await r.client.search(r.meta(),args)).attempts[0]
  r.tick(31_000)
  assert.equal(r.service.totals(scope).user.pending,0)
  assert.equal(r.service.totals(scope).run.pending,5000)
  await r.client.search(r.meta(),args)
  assert.equal(r.service.totals(scope).run.pending,10000)
  r.service.reconcile(scope,'a',a.requestId,proof('free',false))
  assert.equal(r.service.totals(scope,now).user.pending,0)
  assert.equal(r.service.totals(scope).user.pending,5000)
  assert.equal(r.service.totals(scope).run.pending,5000)
})

test('宿主不能跨用户或供应商认领，异值回执冻结账号且原账不变',async () => {
  const r = rig(), request = r.meta()
  const id = (await r.client.search(request,args)).attempts[0].requestId
  const foreign = {...scope,userId:'other'}
  assert.deepEqual(r.service.attempts(foreign,request.request_id),[])
  assert.throws(() => r.service.receipt(foreign,'a',id),errorIs('NO_GRANT'))
  assert.throws(() => r.service.reconcile(scope,'b',id,proof('bill',true)),errorIs('NO_GRANT'))
  assert.throws(() => r.service.reconcile(scope,'a',id,proof(id,false)),errorIs('FROZEN'))
  assert.equal(r.service.receipt(scope,'a',id).frozen,true)
  await assert.rejects(r.client.search(r.meta(),args),errorIs('FROZEN'))
  assert.equal(r.service.totals(scope).run.settled,5000)
})

test('供应商回执号复用到另一笔，第二笔全额保留待核',async () => {
  const r = rig({respond:() => 'unknown'})
  const issue = async () => (await r.client.search(r.meta(),args)).attempts[0].requestId
  const one = await issue(), two = await issue()
  r.service.reconcile(scope,'a',one,proof('same',true))
  assert.throws(() => r.service.reconcile(scope,'a',two,proof('same',true)),errorIs('FROZEN'))
  assert.equal(r.service.totals(scope).team.pending,5000)
  assert.equal(r.service.totals(scope).team.settled,5000)
})

test('调用费与 token 费统一上取整，按命中与未命中实际用量冲销，超预留冻结',async () => {
  const tokens = { maxInput:100,maxOutput:50,hit:2,miss:100,output:400 }
  const mixed:Price = {...price,basis:'per_token_plus_call',version:'v1',tokens}
  assert.equal(worst(mixed,'search'),5300)
  const r = rig({price:mixed,tokens:{inputHit:99,inputMiss:1,output:10}})
  assert.equal(r.client.estimate(r.meta(),args).worst_micros,5300)
  await assert.rejects(r.client.search(r.meta({max_cost_micros:5299}),args),errorIs('BUDGET_EXCEEDED'))
  const [{requestId}] = (await r.client.search(r.meta(),args)).attempts
  assert.equal(r.service.receipt(scope,'a',requestId).amount,5043)
  const bad = rig({price:mixed,tokens:{inputHit:101,inputMiss:0,output:0}})
  await assert.rejects(bad.client.search(bad.meta(),args),errorIs('FROZEN'))
  assert.equal(bad.service.totals(scope).run.pending,5300)
})

test('负数、浮点、溢出、缺少 token 上限或命中价更高禁止预留',() => {
  for (const search of [-1,0.5,Number.NaN,2**53]) assert.throws(() => worst({...price,search},'search'))
  assert.throws(() => worst({...price,basis:'per_token_plus_call'},'read'))
  assert.throws(() => worst({...price,basis:'per_token_plus_call',
    tokens:{maxInput:1,maxOutput:1,hit:100,miss:1,output:1}},'search'))
  assert.throws(() => worst({...price,basis:'per_token_plus_call',
    tokens:{maxInput:2**50,maxOutput:1,hit:100,miss:1000,output:1}},'search'))
})

test('按请求计费时，空结果也计入费用',async () => {
  const r = rig({respond:() => 'empty',price:{...price,basis:'per_request',emptyBilled:true,version:'v1'}})
  const result = await r.client.search(r.meta(),args)
  assert.equal(result.status,'empty')
  assert.equal(result.error,'UPSTREAM_EMPTY')
  assert.equal(r.service.totals(scope).team.settled,5000)
})

test('新授权不能重置同一用户的日额度，团队账跨用户汇总',async () => {
  const service = createOfflineSearch({current:() => true,now:() => now,limits:{team:10000,user:5000,run:5000},
    providers:[fakeProvider({provider:'a',records:[{...doc,addresses:[...doc.addresses]}]})]})
  function call(userId:string,runId:string) {
    const s = {...scope,userId,runId}, key = credentials(service,{...grant,scope:s})()
    return service.session(s).search(key,args)
  }
  await call('u1','r1')
  await assert.rejects(call('u1','r2'),errorIs('BUDGET_EXCEEDED'))
  await call('u2','r3')
  await assert.rejects(call('u3','r4'),errorIs('BUDGET_EXCEEDED'))
  assert.equal(service.totals(scope).team.settled,10000)
})

test('取消在途读原文可以从宿主请求号找回尝试，迟到票只结账',async () => {
  const ready = Promise.withResolvers<void>(), late = Promise.withResolvers<'ok'>()
  const r = rig({respond:o => {
    if ('query' in o.args) return 'ok'
    ready.resolve()
    return late.promise
  }})
  const ref = (await r.client.search(r.meta(),args)).hits[0].ref
  const cancel = new AbortController(), request = r.meta()
  const reading = r.client.readSource(request,{ref,start_index:0,max_length:2},cancel.signal)
  await ready.promise
  cancel.abort()
  await assert.rejects(reading,errorIs('CANCELLED'))
  const [row] = r.service.attempts(scope,request.request_id)
  assert.equal(row.state,'pending')
  assert.equal(row.operation,'read')
  assert.equal(r.calls[1].signal.aborted,true)
  late.resolve('ok')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(r.service.receipt(scope,'a',row.requestId).state,'settled')
  assert.deepEqual(r.service.totals(scope).run,{limit:limits.run,pending:0,reserved:0,settled:10000})
})

test('超时不冲零；以宿主号找到待核，外部故障不外泄异常文本',async () => {
  const r = rig({respond:() => new Promise(() => {})})
  const meta = r.meta({deadline_ms:now+10})
  await assert.rejects(r.client.search(meta,args),errorIs('DEADLINE'))
  const [row] = r.service.attempts(scope,meta.request_id)
  assert.equal(row.held,5000)
  assert.equal(row.state,'pending')
  assert.equal(r.calls[0].signal.aborted,true)
  const faulty = rig({respond:() => { throw new Error('sensitive') }})
  const result = await faulty.client.search(faulty.meta(),args)
  assert.equal(result.status,'unknown')
  assert.doesNotMatch(JSON.stringify(result),/sensitive/)
  assert.equal(faulty.service.totals(scope).user.pending,5000)
})

test('三个额度与授权上限在混合结算顺序下守恒',() => {
  const ledger = createLedger({team:50000,user:60000,run:70000}), funds = balance(80000)
  const ids = Array.from({length:10},(_,i) => ledger.reserve(scope,now,funds,5000,'a','account','test-'+i,'search',price))
  for (const index of [5,2,9,3,6,8,1,4,7,0]) {
    ledger.settle(scope,'a',ids[index],index%3 === 0 ? undefined : proof(ids[index],index%2 === 0))
    for (const b of [...Object.values(ledger.totals(scope,now)),funds]) {
      assert(b.pending >= 0 && b.reserved >= 0 && b.settled >= 0)
      assert(b.pending+b.reserved+b.settled <= b.limit)
    }
  }
  assert.deepEqual(ledger.totals(scope,now).team,{limit:50000,reserved:0,pending:20000,settled:15000})
})

test('宿主核账只能处理待核和已结记录，不能抢先释放仍在途的预留',async () => {
  const start = Promise.withResolvers<void>(), end = Promise.withResolvers<'ok'>()
  const r = rig({respond:() => {start.resolve(); return end.promise}})
  const meta = r.meta(), pending = r.client.search(meta,args)
  await start.promise
  const [{requestId}] = r.service.attempts(scope,meta.request_id)
  assert.throws(() => r.service.reconcile(scope,'a',requestId,proof('forged',false)),errorIs('REQUEST_CONFLICT'))
  assert.equal(r.service.totals(scope).run.reserved,5000)
  end.resolve('ok')
  assert.equal((await pending).settled_micros,5000)
})

test('估算不承诺超出团队、个人、运行或授权剩余上限的调用',() => {
  for (const layer of ['team','user','run'] as const) {
    const r = rig({},{},{[layer]:100})
    assert.equal(r.client.estimate(r.meta(),args).sources[0].unavailable,'BUDGET_EXCEEDED')
    assert.equal(r.calls.length,0)
  }
  const r = rig({},{maxCostMicros:4999})
  assert.equal(r.client.estimate(r.meta(),args).sources[0].unavailable,'BUDGET_EXCEEDED')
})
