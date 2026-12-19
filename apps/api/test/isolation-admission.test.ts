import assert from 'node:assert/strict'
import test from 'node:test'
import type { IncomingMessage } from 'node:http'
import { Admission, canonicalIp, clientIp, type Reservation } from '../src/isolation/admission.ts'

const denied = { statusCode: 429, code: 'rate_limited' }
const address = '192.0.2.1'
const chat: Reservation = {
  scope: { userId: 'visitor', matterId: 'matter', topicRevision: 1 },
  profile: { mode: 'chat', funding: 'team' }, signal: new AbortController().signal,
  runId: 'run', step: 1, attempt: 1,
}
const task: Reservation = { ...chat, profile: { mode: 'task', tier: 'quick', funding: 'team' } }

test('IP windows only trust one address from the configured reverse proxy', () => {
  const request = (values: string[]) => ({
    socket: { remoteAddress: '::ffff:127.0.0.1' }, headersDistinct: { 'x-forwarded-for': values },
  } as unknown as IncomingMessage)
  assert.equal(canonicalIp('2001:0db8::01'), '2001:db8::1')
  assert.equal(canonicalIp('::ffff:c000:0201'), address)
  assert.equal(clientIp(request([address])), '127.0.0.1')
  assert.equal(clientIp(request([address]), '127.0.0.2'), '127.0.0.1')
  assert.equal(clientIp(request([address]), '127.0.0.1'), address)
  for (const values of [[], [address + ',127.0.0.1'], [address, address], ['fe80::1%lo']]) {
    assert.throws(() => clientIp(request(values), '127.0.0.1'))
  }
})

test('rolling windows distinguish existing users, shared IPs, new tasks and independent cancellation', () => {
  let now = 0
  const gate = new Admission({ now: () => now })
  for (let i = 0; i < 5; i++) gate.session(address)
  now++
  assert.throws(() => gate.session('::ffff:' + address), { ...denied, retryAfter: 60 })
  const first = gate.command('a', address, 'chat')!
  assert.throws(() => gate.command('a', address, 'chat'), denied)
  first()
  const second = gate.command('a', address, 'chat')!
  first()
  assert.throws(() => gate.command('a', address, 'chat'), denied)
  second()
  for (let i = 2; i < 6; i++) gate.command('a', address, 'chat')!()
  assert.throws(() => gate.command('a', '192.0.2.2', 'chat'), denied)
  for (let i = 0; i < 24; i++) gate.command('b' + i, address, 'chat')!()
  assert.throws(() => gate.command('c', address, 'chat'), denied)
  for (let i = 0; i < 3; i++) {
    gate.command('a', address, 'decision_run')
    gate.command('a', address, 'task_start')
  }
  for (const kind of ['task_start', 'task_migrate', 'decision_run']) {
    assert.throws(() => gate.command('a', address, kind), { ...denied, retryAfter: 3600 })
  }
  for (const kind of ['task_resume', 'decision_resume', 'chat_cancel', 'task_cancel', 'decision_cancel', 'edit', 'decision_configure']) {
    assert.equal(gate.command('a', address, kind), undefined)
  }
  now = 60_000
  gate.session(address)
  assert.throws(() => gate.command('a', address, 'chat'), { ...denied, retryAfter: 1 })
  now++
  gate.sweep()
  gate.command('a', address, 'chat')!()
  assert.throws(() => gate.command('a', address, 'task_start'), denied)
  now = 3_600_001
  gate.command('a', address, 'task_start')
})

test('one global budget covers first attempts, concurrent lanes, retries and resumed work', async () => {
  let now = 0
  const gate = new Admission({ now: () => now })
  for (let i = 0; i < 60; i++) (await gate.reserve({ ...i % 2 ? chat : task, attempt: i % 3 ? 1 : 2 }))()
  await assert.rejects(gate.reserve({ ...chat, attempt: 2 }), { ...denied, retryAfter: 60 })
  assert.deepEqual(gate.occupancy, { active: 0, tasks: 0, waiting: 0 })
  now += 60_000
  ;(await gate.reserve(chat))()
})

test('2 + 2 slots, no third task, eight waiters, loan idle slots and reclaim for waiting tasks', async () => {
  let now = 0
  const gate = new Admission({ now: () => now })
  const chats = await Promise.all(Array.from({ length: 4 }, () => gate.reserve(chat)))
  const pending = [gate.reserve(chat), gate.reserve(task), gate.reserve(task), gate.reserve(task)]
  const controllers = Array.from({ length: 4 }, () => new AbortController())
  const queued = controllers.map(c => gate.reserve({ ...chat, signal: c.signal }))
  assert.deepEqual(gate.occupancy, { active: 4, tasks: 0, waiting: 8 })
  await assert.rejects(gate.reserve(chat), denied)
  chats[0](); chats[0](); chats[1]()
  assert.deepEqual(gate.occupancy, { active: 4, tasks: 2, waiting: 6 })
  chats[2]()
  const release = await pending[0]
  assert.deepEqual(gate.occupancy, { active: 4, tasks: 2, waiting: 5 })
  controllers[1].abort()
  await assert.rejects(queued[1], { name: 'AbortError' })
  now = 8_000
  gate.sweep()
  await Promise.all(queued.map((p, i) => i === 1 ? undefined : assert.rejects(p, denied)))
  release()
  chats[3]()
  assert.deepEqual(gate.occupancy, { active: 2, tasks: 2, waiting: 1 })
  ;(await pending[1])()
  ;(await pending[2])()
  ;(await pending[3])()
  assert.deepEqual(gate.occupancy, { active: 0, tasks: 0, waiting: 0 })
})

test('recheck release gate after queueing, reject pending work when stopping', async () => {
  let closed = false
  const gate = new Admission({ check() { if (closed) throw new Error('stopped') } })
  const release = await gate.reserve(task)
  const second = await gate.reserve(task)
  const waiting = gate.reserve(task)
  closed = true
  release()
  await assert.rejects(waiting, /stopped/)
  second()
  closed = false
  const slots = await Promise.all(Array.from({ length: 4 }, () => gate.reserve(chat)))
  const last = gate.reserve(chat)
  gate.close()
  await assert.rejects(last, { statusCode: 503 })
  slots.forEach(fn => fn())
  assert.deepEqual(gate.occupancy, { active: 0, tasks: 0, waiting: 0 })
})


test('frozen virtual pressure matrix exercises all levels, interruption and all unserved arrivals', async () => {
  const { plan } = await import('../testing/pressure.ts')
  const { replayRate, virtualLoad } = await import('../testing/virtual-load.ts')
  const { campus, rotation, attempts } = await replayRate()
  assert.equal(campus.rejected, 10)
  assert.equal(rotation.rejected, 15)
  assert.equal(attempts.rejected, 1)
  for (const level of plan.load.levels) {
    const result = await virtualLoad(level)
    assert.equal(result.chat.cancelled + result.task.cancelled, 1)
    assert.equal(result.afterCancel, 0)
    assert.ok(result.peakActive <= 4 && result.peakTasks <= 2)
    for (const group of [result.chat, result.task]) {
      assert.equal(group.n, group.cancelled + group.lostOnRestart + group.servedMs.n + group.failed + group.denied)
      assert.equal(group.slow, Math.floor(group.n / 10))
    }
  }
})

test('a delayed send cannot cross the 60-call exit window, even across restart and synchronous storage delay',async ()=>{
  let now=0, snapshot='[]', delay=0, closed=false, revokeOnPersist=false
  const open=()=>new Admission({
    now:()=>now,
    check(){ if (closed) throw Object.assign(new Error('read_only'),{statusCode:503}) },
    persistence:{key:Buffer.alloc(32,11),load:()=>snapshot,save:data=>{
      snapshot=data;now+=delay;delay=0
      if (revokeOnPersist) closed=true
    }},
  })
  const first=open(), held=await first.reserve(chat)
  // Real dispatch 6ms later than admission, including the fsync. The model
  // starts as soon as the synchronous gate returns.
  delay=6
  const sent=held.dispatch!()
  assert.equal(now,6)
  if (sent) sent()
  assert.throws(()=>held.dispatch!(),{statusCode:409})
  held()
  now=10
  for (let i=1;i<60;i++) {
    const permit=await first.reserve({...task,step:i,attempt:i%2+1})
    const done=permit.dispatch!()
    if (done) done()
    permit()
  }
  await assert.rejects(first.reserve(chat),denied)
  const tool=await first.reserve({...task,tool:true})
  assert.equal(tool.dispatch,undefined)
  tool()
  first.close()
  now=60_000
  const active=open()
  const early=await active.reserve(chat)
  assert.throws(()=>early.dispatch!(),{...denied,retryAfter:1})
  early()
  // This rejected permit occupies an admission, not an outbound model send.
  now=60_010
  const next=await active.reserve(chat)
  const started=next.dispatch!()
  const interrupted=snapshot
  if (started) started()
  next()
  active.close()
  snapshot=interrupted
  now=120_011
  const restarted=open()
  for (let i=1;i<60;i++) {
    const p=await restarted.reserve(chat)
    const done=p.dispatch!()
    if (done) done()
    p()
  }
  const last=await restarted.reserve(task)
  assert.throws(()=>last.dispatch!(),{...denied,retryAfter:60})
  last()
  now+=60_000
  const released=await restarted.reserve(task)
  released()
  assert.throws(()=>released.dispatch!(),{statusCode:409})
  const cancelled=new AbortController()
  const idle=await restarted.reserve({...chat,signal:cancelled.signal})
  cancelled.abort()
  assert.throws(()=>idle.dispatch!(),{name:'AbortError'})
  idle()
  const rolledBack=await restarted.reserve(task)
  revokeOnPersist=true
  assert.throws(()=>rolledBack.dispatch!(),{statusCode:503})
  rolledBack()
  assert.ok(!snapshot.includes('launching'))
  assert.deepEqual(restarted.occupancy,{active:0,tasks:0,waiting:0})
  restarted.close()
})
