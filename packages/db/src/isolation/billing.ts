import { sql } from 'kysely'
import { costMicroCny, receiptKey } from '@prism/agent-core'
import { digest, reject } from '@prism/agent-core/run-store'
import type {
  AttemptCharge, AttemptKey, FinishAttempt, FinishResult, Funding, ModelCall, Receipt,
} from '@prism/agent-core/ports'
import type { Db } from '../index.ts'

type Meter = {
  tool?: 'search' | 'read_source', identity: string, limit: number, outputLimit: number, miss: number, hit: number, output: number
}
type Proof = {
  anonymous_id: string, owner_proof: string, team_proof: string,
  billing_day: string, payer: Funding, amount: number, paid: number,
  state: 'settled' | 'pending' | 'frozen', meter: Meter, receipt_hash: string | null, priced_at: number
}
type Stored = {
  run_id: string, step_no: number, attempt_no: 1 | 2, funding: Funding, team_id: string,
  amount: number, settlement: AttemptCharge['state'], model_call: string, billing_day: string, started_at: number,
  provider: string | null, billing_account_ref: string, provider_request_id: string | null,
  input_miss: number, input_hit: number, output_tokens: number, paid: number | null
}
const anonymous = (key: AttemptKey) => digest([key.runId, key.step, key.attempt])
const fingerprint = (r: Receipt) => digest([r.provider,r.billingAccountRef,r.providerRequestId ?? null,
  r.usage.inputMissTokens,r.usage.inputHitTokens,r.usage.outputTokens, r.toolCostMicros ?? null])

// Preserve supplier uniqueness across both active and erased attempts. A second
// transaction contending for the same number cannot win a second payment.
export async function invoiceTaken(tx: Db, r: Receipt, key: AttemptKey, at?: number) {
  const reference = receiptKey(r)
  if (!reference) return false
  const ref = digest(reference), id = anonymous(key)
  if (at !== undefined) {
    await sql`insert into isolation_invoice values(${ref},${id},${at})
      on duplicate key update anonymous_id=anonymous_id`.execute(tx)
  }
  const { rows: [prior] } = await sql<{ anonymous_id: string }>`
    select anonymous_id from isolation_invoice where reference_hash=${ref} for update`.execute(tx)
  return !!prior && prior.anonymous_id !== id
}

async function moveDaily(
  tx: Db, owner: string, team: string, bill: Proof, move: 'pend' | 'settle' | 'freeze', cost = 0,
) {
  const layers = bill.payer === 'team' ? [['team',team],['user',owner]] : [['user',owner]]
  for (const [layer, subject] of layers) {
    const delta = move === 'pend' ? sql`reserved=reserved-${bill.amount}, pending=pending+${bill.amount}` :
      move === 'settle' ? sql`pending=pending-${bill.amount}, settled=settled+${cost}` : sql`frozen=1`
    const result = await sql`update budget_bucket set ${delta}, version=version+1
      where layer=${layer} and subject_key=${subject} and payer=${bill.payer} and period=${bill.billing_day}`.execute(tx)
    if (Number(result.numAffectedRows) !== 1) throw new Error('missing_daily_hold')
  }
}

// The subject lock is held. Release no credit simply because content was
// erased. The per-run layer has no new consumers after erasure. Its final
// liability is represented once by each anonymous proof.
export async function archiveAttempts(tx: Db, owner: string, matter: string) {
  const { rows } = await sql<Stored>`select a.*, r.team_id, r.funding,
      t.provider,t.billing_account_ref,t.provider_request_id,t.input_miss,t.input_hit,t.output_tokens,t.paid
    from agent_run r join run_attempt a using(run_id)
    left join attempt_receipt t on a.run_id=t.run_id and a.step_no=t.step_no and a.attempt_no=t.attempt_no
    where r.owner_id=${owner} and r.matter_id=${matter} order by a.billing_day, a.run_id, a.step_no, a.attempt_no`.execute(tx)
  for (const a of rows) {
    const call: ModelCall = JSON.parse(a.model_call)
    const key = { runId: a.run_id, step: a.step_no, attempt: a.attempt_no }
    const id = anonymous(key)
    const receipt: Receipt | null = a.provider === null ? null : {
      ...(call.tool && { toolCostMicros: a.paid! }),
      provider: a.provider, billingAccountRef: a.billing_account_ref,
      ...(a.provider_request_id !== null && { providerRequestId: a.provider_request_id }),
      usage: { inputMissTokens: a.input_miss, inputHitTokens: a.input_hit, outputTokens: a.output_tokens },
    }
    if (a.settlement === 'settled' && !receipt) throw new Error('missing_receipt')
    const bill: Proof = {
      anonymous_id: id, owner_proof: digest([id, owner]), team_proof: digest([id,a.team_id]),
      billing_day: a.billing_day, payer: a.funding, amount: a.amount, paid: a.paid ?? 0,
      state: a.settlement === 'started' ? 'pending' : a.settlement,
      meter: {
        ...(call.tool && { tool: call.tool.name }),
        identity: digest([id,call.provider,call.billingAccountRef]), limit: call.inputLimit, outputLimit: call.maxTokens,
        miss: call.quote.miss, hit: call.quote.hit, output: call.quote.output,
      },
      receipt_hash: receipt ? fingerprint(receipt) : null, priced_at: a.started_at,
    }
    if (a.settlement === 'started') await moveDaily(tx, owner, a.team_id, bill, 'pend')
    if (receipt && await invoiceTaken(tx,receipt,key,a.started_at)) throw new Error('inconsistent_invoice')
    const row = { ...bill, meter: JSON.stringify(bill.meter) }
    await sql`insert into isolation_bill (${sql.join(Object.keys(row).map(k => sql.id(k)))})
      values(${sql.join(Object.values(row))})`.execute(tx)
  }
}

function valid(meter: Meter, r: Receipt, id: string, amount: number) {
  const { inputMissTokens, inputHitTokens, outputTokens } = r.usage
  if (meter.tool ? !Number.isSafeInteger(r.toolCostMicros) || r.toolCostMicros! < 0 || r.toolCostMicros! > amount
      : r.toolCostMicros !== undefined) return false
  return meter.identity === digest([id,r.provider,r.billingAccountRef]) &&
    (r.providerRequestId === undefined || !!r.providerRequestId.trim() && [...r.providerRequestId].length <= 512) &&
    [inputMissTokens,inputHitTokens,outputTokens].every(n => Number.isSafeInteger(n) && n >= 0) &&
    inputMissTokens + inputHitTokens <= meter.limit && outputTokens <= meter.outputLimit
}

// Called only by the authenticated store after a deleted run is not found.
// A stale commit can submit a meter, but never notes, operations or a result.
export async function finishErased(tx: Db, owner: string, team: string, input: FinishAttempt): Promise<FinishResult> {
  const { runId, step, attempt, receipt } = input
  const key = { runId, step, attempt }, id = anonymous(key)
  const { rows: [bill] } = await sql<Proof>`select * from isolation_bill where anonymous_id=${id} for update`.execute(tx)
  if (!bill || bill.owner_proof !== digest([id,owner]) || bill.team_proof !== digest([id,team])) reject('not_found')
  const m = bill.meter
  const quote = { version: 'archived', period: bill.billing_day, miss: m.miss, hit: m.hit, output: m.output }
  const charge: AttemptCharge = {
    ...key, day: bill.billing_day, funding: bill.payer, state: bill.state, amount: bill.amount,
    call: { ...(m.tool && { tool: { name: m.tool, maxCostMicros: bill.amount } }), provider: 'archived', billingAccountRef: 'archived', inputTokens: 0, inputLimit: m.limit, maxTokens: m.outputLimit, quote },
  }
  const result = { charge, advanced: false }
  if (!receipt || bill.state === 'frozen') return result
  const mark = fingerprint(receipt)
  if (bill.state === 'settled' && bill.receipt_hash === mark) return result
  if (bill.state === 'settled' || !valid(m, receipt, id, bill.amount) || await invoiceTaken(tx, receipt, key, bill.priced_at)) {
    await moveDaily(tx, owner, team, bill, 'freeze')
    await sql`update isolation_bill set state='frozen' where anonymous_id=${id}`.execute(tx)
    charge.state = 'frozen'
    return result
  }
  const cost = receipt.toolCostMicros ?? costMicroCny(quote, receipt.usage)
  await moveDaily(tx, owner, team, bill, 'settle', cost)
  await sql`update isolation_bill set receipt_hash=${mark}, paid=${cost}, state='settled' where anonymous_id=${id}`.execute(tx)
  charge.state = 'settled'
  return result
}
