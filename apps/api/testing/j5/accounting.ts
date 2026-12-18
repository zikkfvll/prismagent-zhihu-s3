import assert from 'node:assert/strict'
import { sql } from 'kysely'
import type { Db } from '@prism/db'
import { spec, type Group, type Lane } from './frozen.ts'

export type Time = {lane:Lane,first:number,complete:number}

export async function audit(db:Db,group:Group,id:string,reads:number,time?:Time) {
  const {rows:[run]} = await sql<{mode:string,status:string,calls:number}>`select mode,status,calls from agent_run where run_id=${id}`.execute(db)
  type Call = {step_no:number,decision:string,settlement:string,provider:string,input_miss:number,input_hit:number,output_tokens:number,paid:number}
  const {rows:calls} = await sql<Call>`select a.step_no,a.decision,a.settlement,x.provider,x.input_miss,x.input_hit,x.output_tokens,x.paid
    from run_attempt a join attempt_receipt x using(run_id,step_no,attempt_no) where a.run_id=${id}`.execute(db)
  const {rows:[balance]} = await sql<{reserved:number,pending:number,settled:number,cap:number}>`
    select reserved,pending,settled,cap from budget_bucket where layer='run' and subject_key=${id}`.execute(db)
  assert.ok(run.calls>0)
  assert.equal(calls.length,run.calls)
  assert.equal(balance.pending,0)
  assert.equal(balance.reserved,0)
  assert.ok(balance.settled<=balance.cap)
  let hit=0, miss=0, output=0, paid=0, zero=0
  for (const c of calls) {
    assert.equal(c.provider,'fake')
    assert.equal(c.settlement,'settled')
    hit+=c.input_hit
    miss+=c.input_miss
    output+=c.output_tokens
    paid+=c.paid
    if (!c.input_miss && !c.input_hit && !c.output_tokens) zero++
  }
  assert.equal(balance.settled,paid)
  const guards = calls.filter(c=>[102,104,105].includes(c.step_no)).length
  assert.equal(run.mode,group==='T1' ? 'task' : 'chat')
  if (run.mode==='chat') {
    const {rows:steps} = await sql<{step_no:number}>`select step_no from run_step
      where run_id=${id} and step_no<100 and winner is not null`.execute(db)
    assert.equal(calls.filter(c=>c.decision==='committed').length,reads)
    assert.ok(reads>=0 && reads<=4 && run.calls<=(reads===4 ? 7 : Math.min(5+reads,8)))
    assert.equal(steps.length,reads+(run.status==='done'?1:0))
    if (reads) assert.ok(calls.some(c=>c.step_no===102 && c.decision==='guard_pass'))
  } else assert.equal(run.status,'done')
  return {group,id,status:run.status,reads,calls:calls.length,guards,hit,miss,output,paid,zero,time}
}

export type Row = Awaited<ReturnType<typeof audit>>
function totals(rows:Row[]) {
  const sum = (k:'calls'|'reads'|'guards'|'hit'|'miss'|'output'|'paid'|'zero') => rows.reduce((n,r)=>n+r[k],0)
  const inputTokens = sum('hit')+sum('miss')
  const readCounts=Object.fromEntries([0,1,2].map(n=>['r'+n,rows.filter(r=>r.reads===n).length]))
  return {runs:rows.length,calls:sum('calls'),reads:sum('reads'),readCounts,
    guards:sum('guards'),zeroUsage:sum('zero'),nonzeroUsage:sum('calls')-sum('zero'),
    simulatedMicroCNY:sum('paid'),inputTokens,outputTokens:sum('output'),inputHitTokens:sum('hit'),
    simulatedHitRate:inputTokens ? sum('hit')/inputTokens : null}
}

export function nearest(xs:number[],p:number) {
  assert.ok(xs.length && p>0 && p<=1 && xs.every(n=>Number.isFinite(n) && n>=0))
  return [...xs].sort((a,b)=>a-b)[Math.ceil(p*xs.length)-1]
}
function latencies(rows:Row[]) {
  const {groups,r0P90Ms:line} = spec.L1
  return Object.fromEntries(Object.entries(groups).map(([key,n])=>{
    const part = rows.filter(r=>key==='all' || key===r.time?.lane ||
      key==='r0' && r.reads===0 || key==='rPositive' && r.reads>0)
    assert.equal(part.length,n)
    const timing = (field:'first'|'complete') => {
      const xs = part.map(r=>r.time![field])
      const p90=nearest(xs,0.9)
      return {p50Ms:+nearest(xs,0.5).toFixed(1),p90Ms:+p90.toFixed(1),
        observedWithinLine:key==='r0' ? p90<=line[field] : undefined}
    }
    return [key,{...totals(part),first:timing('first'),complete:timing('complete')}]
  }))
}

export function aggregate(rows:Row[]) {
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length)
  const groups = Object.fromEntries(Object.entries(spec.future.projection).map(([key,plan])=>{
    const part = rows.filter(r=>r.group===key)
    assert.equal(part.length,plan.chats+plan.tasks)
    return [key,totals(part)]
  }))
  assert.deepEqual(groups.R1.readCounts,{r0:2,r1:2,r2:2})
  const l = rows.filter(r=>r.group==='L1')
  assert.ok(l.every(r=>r.time && r.time.first>0 && r.time.complete>=r.time.first))
  return {groups,total:totals(rows),timed:latencies(l),real:{calls:0,costMicroCNY:0,latencyPass:null,hitRate:null}}
}
