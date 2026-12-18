import { sql } from 'kysely'
import { digest } from '@prism/agent-core/run-store'
import type { Db } from '@prism/db'
import type { Matter } from './purge.ts'

type Liability = {
  payer:'team'|'personal', amount:number, paid:number|null, state:'started'|'pending'|'settled'|'frozen'
}
type Retired = Liability & {step_no:number,attempt_no:number}
type Anonymous = Liability & {
  anonymous_id:string
}

// Aggregate a liability once from the attempt or its anonymous successor.
// Daily and run holds mirror that same attempt. Never sum them as payments.
// Keep the first accepted receipt even on conflict. Only the unpaid portion
// of its authorized maximum can be additional exposure.
async function account(tx:Db, line:Liability) {
  const paid=line.paid ?? 0
  const pending=line.state==='pending' || line.state==='started'
  const frozen=line.state==='frozen'
  if (!Number.isSafeInteger(paid) || !Number.isSafeInteger(line.amount) ||
      paid<0 || line.amount<paid || line.state==='settled' && line.paid===null ||
      pending && line.paid!==null) throw new Error('invalid_expired_meter')
  await sql`insert into isolation_closeout values
    (${line.payer},1,${paid},${Number(pending)},${pending?line.amount:0},${Number(frozen)},${frozen?line.amount-paid:0}) as d
    on duplicate key update attempts=isolation_closeout.attempts+1,
      paid_micros=isolation_closeout.paid_micros+d.paid_micros,
      pending_attempts=isolation_closeout.pending_attempts+d.pending_attempts,
      pending_micros=isolation_closeout.pending_micros+d.pending_micros,
      frozen_attempts=isolation_closeout.frozen_attempts+d.frozen_attempts,
      frozen_exposure_micros=isolation_closeout.frozen_exposure_micros+d.frozen_exposure_micros`.execute(tx)
}

export async function expireRun(tx:Db, row:Matter & {id:string}, before:number) {
  const key=sql`run_id=${row.id}`
  const {rows:[run]}=await sql<{step_no:number,status:string}>`select step_no,status from agent_run
    where ${key} and owner_id=${row.owner} and matter_id=${row.matter} for update`.execute(tx)
  if (!run) return
  const {rows}=await sql<Retired>`select a.step_no,a.attempt_no,r.funding payer,a.settlement state,a.amount,t.paid
    from run_attempt a join agent_run r using(run_id) left join attempt_receipt t
      on t.run_id=a.run_id and t.step_no=a.step_no and t.attempt_no=a.attempt_no
    where a.run_id=${row.id} and a.started_at<=${before} order by a.step_no,a.attempt_no for update`.execute(tx)
  if (!rows.length) return
  // Even a stale, interrupted task must not spend capacity retired here.
  if (run.status==='running' || run.status==='paused') {
    await sql`delete from active_task where ${key}`.execute(tx)
    await sql`update agent_run set status='cancelled',generation=generation+1,version=version+1,
      lease_owner=null,lease_until=null,active_since=null,paused_at=null,pause=null,
      plan='[]',notes='[]' where ${key}`.execute(tx)
    await sql`update isolation_activity set scope_revision=scope_revision+1
      where owner_id=${row.owner} and matter_id=${row.matter}`.execute(tx)
  }
  for (const line of rows) {
    await account(tx,line)
    const attempt=sql`${key} and step_no=${line.step_no} and attempt_no=${line.attempt_no}`
    const moved=await sql`update budget_bucket b join attempt_hold h using(layer,payer,subject_key,period)
      set b.reserved=b.reserved-h.reserved,b.pending=b.pending-h.pending,b.settled=b.settled-h.settled,
        b.frozen=if(b.layer='run',1,b.frozen),b.version=b.version+1 where ${attempt}`.execute(tx)
    if (Number(moved.numAffectedRows)!==(line.payer==='team'?3:2)) throw new Error('missing_expired_hold')
    for (const table of ['budget_event','attempt_hold','attempt_conflict','attempt_receipt','run_attempt']) {
      await sql`delete from ${sql.table(table)} where ${attempt}`.execute(tx)
    }
    await sql`delete from isolation_invoice where anonymous_id=${digest([row.id,line.step_no,line.attempt_no])}`.execute(tx)
  }
  // Answers and ledger revisions are user records. Remove only an uncommitted
  // terminal placeholder, never a step with another, newer attempt.
  await sql`delete from run_step where ${key} and step_no=${run.step_no} and winner is null
    and not exists(select 1 from matter_op where ${key} and step_no=${run.step_no})
    and not exists(select 1 from run_attempt where ${key} and step_no=${run.step_no})`.execute(tx)
}

// Match only against the original daily bucket, without copying the owner
// or team back into the anonymous table. Same canonical pair as digest().
const bound = sql`sha2(concat('[',json_quote(a.anonymous_id),',',json_quote(b.subject_key),']'),256)
  =if(b.layer='user',a.owner_proof,a.team_proof)`

export async function expireAnonymous(tx:Db,before:number) {
  const {rows}=await sql<Anonymous>`select anonymous_id,payer,amount,state,
    if(receipt_hash is null,null,paid) paid from isolation_bill
    where priced_at<=${before} order by priced_at,anonymous_id limit 128 for update`.execute(tx)
  for (const line of rows) {
    await account(tx,line)
    const moved=await sql`update budget_bucket b join isolation_bill a
      on b.period=a.billing_day and b.payer=a.payer and ${bound}
      set b.settled=b.settled-a.paid,b.pending=b.pending-if(a.receipt_hash is null,a.amount,0),
        b.version=b.version+1
      where a.anonymous_id=${line.anonymous_id} and (b.layer='user' or a.payer='team' and b.layer='team')`.execute(tx)
    if (Number(moved.numAffectedRows)!==(line.payer==='team'?2:1)) throw new Error('missing_anonymous_hold')
    await sql`delete from isolation_invoice where anonymous_id=${line.anonymous_id}`.execute(tx)
    await sql`delete from isolation_bill where anonymous_id=${line.anonymous_id}`.execute(tx)
  }
  return rows.length===128
}

export async function expireBuckets(tx:Db,through:string) {
  await sql`delete b from budget_bucket b left join attempt_hold h using(layer,payer,subject_key,period)
    where h.run_id is null and b.layer<>'run' and b.period<=${through}
    and b.settled=0 and b.pending=0 and b.reserved=0
    and not exists(select 1 from isolation_bill a where a.billing_day=b.period and a.payer=b.payer and ${bound})`.execute(tx)
}
