import { setTimeout as wait } from 'node:timers/promises'
import type { SlotSample } from '../src/isolation/admission.ts'
import { startApi } from '../src/start.ts'

if (!process.send || !process.connected) throw new Error('local_controller_required')
const post = (message:object) => { if (process.connected) process.send!(message) }
const acquired:number[] = [], slots:SlotSample[] = []
let measuring = false
let since = performance.now()
const api = await startApi(process.env,0,{
  metrics:{
    acquire(ms){ if (measuring) acquired.push(ms) },
    slot(s){ if (measuring) slots.push(s) },
  },
  async beforeModel({scope,signal,lane}) {
    signal.throwIfAborted()
    // The controller assigns a synthetic service time in the matter id. No
    // product path branches on any benchmark input, text, id or model output.
    const delay = Number(/^load_(\d+)_/.exec(scope.matterId)?.[1] ?? 0)
    if (!delay || delay>24_000) throw new Error('missing_service_time')
    const slowLane = lane==='body' || lane==='task'
    post({type:'dispatch',at:Date.now(),id:scope.matterId,lane,delay:slowLane ? delay:0})
    if (slowLane) {
      try { await wait(delay,undefined,{signal}) }
      finally { post({type:'returned',id:scope.matterId}) }
    }
  },
})
function flush() {
  if (acquired.length || slots.length) post({type:'batch',acquired:acquired.splice(0),slots:slots.splice(0)})
}
let expected = performance.now() + 1000
setInterval(() => {
  const now = performance.now()
  if (measuring) post({type:'resource',uptimeMs:now-since,rss:process.memoryUsage.rss(),loop:Math.max(0,now-expected)})
  expected = now + 1000
},1000).unref()
setInterval(flush,250).unref()
process.on('message',async (message:string)=>{
  if (message==='begin') {
    measuring = true
    since = performance.now()
    post({type:'begun'})
  }
  if (message==='flush') {
    flush()
    post({type:'flushed'})
  }
  if (message==='close') {
    await api.close()
    flush()
    process.disconnect()
  }
})
process.once('disconnect',()=>process.exit(0))
post({type:'ready',host:api.origin})
