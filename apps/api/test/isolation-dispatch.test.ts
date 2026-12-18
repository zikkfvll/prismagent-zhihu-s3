import assert from 'node:assert/strict'
import test from 'node:test'
import { sql } from 'kysely'
import { Admission, type Reservation } from '../src/isolation/admission.ts'
import { first, fixture, job } from '../testing/wiring.ts'

test('late model-limit rejection returns the MySQL holds, with no upstream call and no pending meter',async t=>{
  let now=0, exits=0
  const gate=new Admission({now:()=>now})
  t.after(()=>gate.close())
  const prior:Reservation={
    runId:'old',step:1,attempt:1,signal:new AbortController().signal,
    scope:{userId:'visitor',matterId:'matter',topicRevision:1},profile:{mode:'chat',funding:'team'},
  }
  // Simulate a 6ms trip through MySQL before the first four dispatches.
  const permits=await Promise.all(Array.from({length:4},()=>gate.reserve(prior)))
  now=6
  for (const permit of permits) {
    const sent=permit.dispatch!()
    if (sent) sent()
    permit()
  }
  now=10
  for (let i=4;i<60;i++) {
    const permit=await gate.reserve({...prior,step:i})
    const sent=permit.dispatch!()
    if (sent) sent()
    permit()
  }
  const dispatched:string[]=[]
  const {server,post,matterId,send}=await fixture(t,{
    safety:{reserve:async input=>{
      const permit=await gate.reserve(input)
      const onSend=permit.dispatch!
      permit.dispatch=()=>{ const sent=onSend(); exits++; return sent }
      return permit
    }},
    async beforeModel({lane}){ dispatched.push(lane) },
  })
  now=60_000
  const response=await post(first)
  assert.equal(response.status,429)
  assert.equal(response.headers.get('retry-after'),'1')
  assert.equal(exits,0)
  assert.equal(dispatched.length,0)
  assert.deepEqual(gate.occupancy,{active:0,tasks:0,waiting:0})
  const {rows}=await sql<{settlement:string,paid:number,original:number,released:number,reserved:number,pending:number}>`
    select a.settlement,t.paid,h.original,h.released,h.reserved,h.pending
    from run_attempt a join agent_run r using(run_id)
    left join attempt_receipt t on t.run_id=a.run_id and t.step_no=a.step_no and t.attempt_no=a.attempt_no
    join attempt_hold h on h.run_id=a.run_id and h.step_no=a.step_no and h.attempt_no=a.attempt_no where r.matter_id=${matterId}`.execute(server.db)
  assert.ok(rows.length>=3)
  for (const row of rows) {
    assert.equal(row.settlement,'settled')
    assert.equal(row.paid,0)
    assert.equal(row.released,row.original)
    assert.equal(row.reserved+row.pending,0)
  }
  now=60_010
  assert.equal((await send({...first,requestId:'next',expectedVersion:1})).source,'model')
  await send({...job,expectedVersion:2})
  for (const lane of ['body','side','guard','task']) assert.ok(dispatched.includes(lane),lane)
  assert.equal(exits,dispatched.length)
})
