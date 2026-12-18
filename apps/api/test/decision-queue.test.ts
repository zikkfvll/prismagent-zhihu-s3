import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Clock } from '@prism/agent-core'
import type { Reserve } from '../src/routes/types.ts'
import { queuedSlot } from '../src/decision/queue.ts'

function gate() {
  let open!:()=>void
  const wait=new Promise<void>(resolve=>{open=resolve})
  return {open,wait}
}
function row() {
  let now=0,released=0,sent=0,pending=false
  const slot=gate(), request=new AbortController()
  const input:Parameters<Reserve>[0]={scope:{userId:'u',matterId:'m',topicRevision:1},profile:{mode:'task',tier:'quick',funding:'team'},
    runId:'r',signal:request.signal,step:1,attempt:1}
  const reserve:Reserve=({signal})=>new Promise((resolve,reject)=>{
    pending=true
    const cancel=()=>{pending=false;reject(signal.reason)}
    signal.addEventListener('abort',cancel,{once:true})
    void slot.wait.then(()=>{
      signal.removeEventListener('abort',cancel)
      pending=false
      resolve(Object.assign(()=>{released++},{dispatch(){sent++}}))
    })
  })
  const timers=new Set<(n:number)=>void>()
  const clock:Clock={now:()=>now,sleep:(ms,signal)=>new Promise<void>((resolve,reject)=>{
    const due=now+ms
    const cancel=()=>{timers.delete(tick);reject(signal.reason)}
    const tick=(n:number)=>{
      if (n<due) return
      signal.removeEventListener('abort',cancel)
      timers.delete(tick)
      resolve()
    }
    timers.add(tick)
    signal.addEventListener('abort',cancel,{once:true})
  })}
  return {slot,request,dispatched:()=>sent,active:()=>[pending,timers.size,released],
    async advance(n:number){now=n;for (const tick of timers) tick(n);await new Promise<void>(resolve=>setImmediate(resolve))},
    start:(renew:(ttl:number)=>Promise<void>,remaining=100)=>queuedSlot(input,reserve,{clock,lease:20,until:20,remaining,renew})}
}

test('等槽期间只续当前持有者，剩余时限封顶，取消同步清理计时和排队',async()=>{
  const f=row(), calls:number[]=[]
  const queued=f.start(async ttl=>{calls.push(ttl)},35)
  await f.advance(9)
  assert.deepEqual(calls,[])
  await f.advance(10)
  await f.advance(20)
  assert.deepEqual(calls,[20,15])
  assert.deepEqual(f.active(),[true,1,0])
  f.request.abort()
  assert.deepEqual(f.active(),[false,0,0])
  await assert.rejects(queued,{name:'AbortError'})
})

test('超时与失去持有权均撤出等待，不会再次续租或领取',async()=>{
  for (const expired of [false,true]) {
    const f=row(),calls:number[]=[]
    const queued=f.start(async ttl=>{calls.push(ttl);throw new Error('permission')},expired?8:100)
    const result=assert.rejects(queued,expired?/time/:/permission/)
    await f.advance(10)
    await result
    await f.advance(30)
    assert.deepEqual(calls,expired?[]:[20])
    assert.deepEqual(f.active(),[false,0,0])
  }
})

test('恰在获得槽位时续租失败，归还一次，不允许进入派发',async()=>{
  const f=row(), race=gate()
  const queued=f.start(async()=>{await race.wait;throw new Error('permission')})
  await f.advance(10)
  f.slot.open()
  await f.advance(11)
  assert.deepEqual(f.active(),[false,0,0])
  race.open()
  await assert.rejects(queued,/permission/)
  assert.deepEqual(f.active(),[false,0,1])
})

test('正常获得槽位后立即停表，保留原始派发和归还钩子',async()=>{
  const f=row(), calls:number[]=[]
  const queued=f.start(async ttl=>{calls.push(ttl)})
  f.slot.open()
  const release=await queued
  assert.deepEqual(f.active(),[false,0,0])
  await f.advance(30)
  assert.deepEqual(calls,[])
  release.dispatch?.()
  assert.equal(f.dispatched(),1)
  release()
  assert.deepEqual(f.active(),[false,0,1])
})
