import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { SearchError, createOfflineSearch, fakeProvider } from '../src/index.ts'
import { args, credentials, doc, errorIs, grant, limits, now, rig, scope, source } from './setup.ts'

test('连续三次临时故障开路 60 秒，半开只准一个有效试探，成功恢复',async () => {
  const probe = Promise.withResolvers<'ok'>(), started = Promise.withResolvers<void>()
  let sequence = 0
  const r = rig({respond:() => {
    if (++sequence <= 3) return 'failed'
    if (sequence === 4) { started.resolve(); return probe.promise }
    return 'ok'
  }})
  const call = () => r.client.search(r.meta(),args)
  for (let i=0;i<3;i++) assert.equal((await call()).status,'failed')
  await assert.rejects(call(),errorIs('CIRCUIT_OPEN'))
  r.tick(59_999)
  await assert.rejects(call(),errorIs('CIRCUIT_OPEN'))
  r.tick(1)
  await assert.rejects(r.client.search(r.meta(),{...args,query:'探测'}),errorIs('NO_GRANT'))
  await assert.rejects(r.client.search(r.meta({max_cost_micros:4999}),args),errorIs('BUDGET_EXCEEDED'))
  assert.equal(sequence,3)
  const next = call()
  await started.promise
  await assert.rejects(call(),errorIs('CIRCUIT_OPEN'))
  assert.equal(sequence,4)
  probe.resolve('ok')
  assert.equal((await next).status,'ok')
  assert.equal((await call()).status,'ok')
  assert.equal(sequence,5)
})

test('未知连续失败开路，半开失败再等完整 60 秒，待核不释放',async () => {
  const r = rig({respond:() => 'unknown'})
  const call = () => r.client.search(r.meta(),args)
  for (let i=0;i<3;i++) await call()
  r.tick(60_000)
  assert.equal((await call()).status,'unknown')
  r.tick(59_999)
  await assert.rejects(call(),errorIs('CIRCUIT_OPEN'))
  assert.equal(r.service.totals(scope,now).team.pending,15000)
  assert.equal(r.service.totals(scope).team.pending,5000)
  assert.equal(r.service.totals(scope).run.pending,20000)
})

test('秒、分令牌桶同时限制且返回毫秒等待窗口，北京时间日限零点切换',async () => {
  const retry = (wait:number) => (e:unknown) => e instanceof SearchError && e.code === 'RATE_LIMITED' && e.retry_after === wait
  const r = rig({rate:{second:1,minute:3,day:2}})
  const call = () => r.client.search(r.meta(),args)
  await call()
  await assert.rejects(call(),retry(1000))
  r.tick(1000)
  await call()
  r.tick(1000)
  await assert.rejects(call(),retry(28000))
  r.tick(28_000)
  assert.equal((await call()).status,'ok')
  const slow = rig({rate:{second:100,minute:1,day:100}})
  const request = () => slow.client.search(slow.meta(),args)
  await request()
  await assert.rejects(request(),retry(60_000))
  slow.tick(60_000)
  assert.equal((await request()).status,'ok')
})

test('两个在途槽，共享账号不能通过换服务商或用户绕过限额',async () => {
  const pending = Promise.withResolvers<'ok'>(), ready = Promise.withResolvers<void>()
  let concurrent = 0
  const r = rig({respond() { if (++concurrent === 2) ready.resolve(); return pending.promise }})
  const call = () => r.client.search(r.meta(),args)
  const both = Promise.all([call(),call()])
  await ready.promise
  await assert.rejects(call(),errorIs('RATE_LIMITED'))
  assert.equal(r.service.totals(scope).user.reserved,10000)
  pending.resolve('ok')
  await both
  assert.equal((await call()).status,'ok')

  const providers = ['a','b'].map(provider => fakeProvider({provider,account:'same',
    records:[{...doc,addresses:[...doc.addresses]}],rate:{second:1,minute:100,day:100}}))
  const service = createOfflineSearch({providers,limits,current:() => true,now:() => now})
  await service.session(scope).search(credentials(service)(),args)
  const other = {...scope,userId:'other'}
  const key = credentials(service,{...grant,scope:other,sources:[{...source,provider:'b'}]})
  await assert.rejects(service.session(other).search(key(),args),errorIs('RATE_LIMITED'))
})

test('熔断后仅切换至同站点已授权备选，跳过的主源无出账，主备不共用尝试号',async () => {
  const history:string[] = []
  const providers = ['a','b'].map(provider => fakeProvider({provider,
    records:[{...doc,addresses:[...doc.addresses]}],respond(o) {
      history.push(o.request_id)
      return provider === 'a' ? 'failed' : 'ok'
    }}))
  const service = createOfflineSearch({providers,limits,current:() => true,now:() => now})
  const key = credentials(service,{...grant,sources:[source,{...source,provider:'b'}]})
  const client = service.session(scope)
  for (let n=0;n<3;n++) assert.equal((await client.search(key(),args)).attempts.length,2)
  const result = await client.search(key(),args)
  assert.deepEqual(result.attempts.map(row => row.provider),['b'])
  assert.equal(result.skipped[0].error,'CIRCUIT_OPEN')
  assert.equal(result.skipped[0].provider,'a')
  assert.equal(new Set(history).size,7)
  assert.equal(service.totals(scope).team.settled,20000)
})
