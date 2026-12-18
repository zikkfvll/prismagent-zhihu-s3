import { available, costMicroCny } from '@prism/agent-core'
import type { AttemptCharge, AttemptKey, Balance, Funding, Receipt } from '@prism/agent-core/ports'
import { newDaily, reject, type LedgerWrite, type StoreOptions, type StoredAttempt } from '@prism/agent-core/run-store'
import type { AttemptId, BucketKey, RunTables, RunTx } from './schema.ts'

export const attemptId = (key: AttemptKey): AttemptId => ({ run_id: key.runId, step_no: key.step, attempt_no: key.attempt })
export const runBucket = (runId: string, payer: Funding): BucketKey =>
  ({ layer: 'run', subject_key: runId, payer, period: 'all' })

export function balance(row: RunTables['budget_bucket']): Balance {
  const result = { limit: row.cap, reserved: row.reserved, pending: row.pending, settled: row.settled }
  available(result)
  return result
}
export async function insertBucket(tx: RunTx, key: BucketKey, limit: number) {
  const row = { ...key, cap: limit, reserved: 0, pending: 0, settled: 0, frozen: 0, version: 1 }
  await tx.insertInto('budget_bucket').values(row).execute()
  return row
}

export async function lockDaily(
  tx: RunTx, userId: string, options: StoreOptions, funding: Funding, now: number, originalDay?: string, frozenOnly = false,
) {
  const daily = newDaily(now, funding, options)
  if (originalDay !== undefined) daily.day = originalDay
  const keys: BucketKey[] = []
  if (funding === 'team') keys.push({ layer: 'team', subject_key: options.teamId!, payer: funding, period: daily.day })
  keys.push({ layer: 'user', subject_key: userId, payer: funding, period: daily.day })
  let frozen = false
  for (const k of keys) {
    const layer = k.layer === 'team' ? 'team' : 'user'
    let bucket = await tx.selectFrom('budget_bucket').selectAll().where(e => e.and(k)).forUpdate().executeTakeFirst()
    if (!bucket && frozenOnly) continue
    if (!bucket) {
      if (originalDay !== undefined) throw new Error('missing_original_budget')
      // READ COMMITTED 下两个新主体可能同时首建日账。唯一键竞争只重开短事务。
      bucket = await insertBucket(tx, k, daily[layer].limit)
    }
    daily[layer] = balance(bucket)
    frozen ||= !!bucket.frozen
  }
  return { daily, keys, frozen }
}

export function decodeAttempt(
  row: RunTables['run_attempt'], funding: Funding, receipt?: RunTables['attempt_receipt'],
): StoredAttempt {
  const charge: AttemptCharge = {
    runId: row.run_id, step: row.step_no, attempt: row.attempt_no, day: row.billing_day,
    funding, call: JSON.parse(row.model_call), amount: row.amount, state: row.settlement,
  }
  if (receipt) charge.receipt = {
    ...(charge.call.tool && { toolCostMicros: receipt.paid }),
    provider: receipt.provider, billingAccountRef: receipt.billing_account_ref,
    ...(receipt.provider_request_id !== null && { providerRequestId: receipt.provider_request_id }),
    usage: { inputMissTokens: receipt.input_miss, inputHitTokens: receipt.input_hit, outputTokens: receipt.output_tokens },
  }
  if (charge.state === 'settled' && !receipt) throw new Error('missing_receipt')
  const [reason, retry] = (row.decision ?? '').split('/')
  if (retry === 'stop' || retry === 'cancelled') charge.retry = retry
  else if (retry !== undefined) {
    if (!/^\d+$/.test(retry) || !Number.isSafeInteger(Number(retry))) throw new Error('invalid_retry')
    charge.retry = { atMs: Number(retry) }
  }
  return {
    charge, guard: JSON.parse(row.guard), startedAt: row.started_at,
    missingReceipt: reason === 'missing', decision: row.decision ?? undefined,
  }
}

export async function receiptOwner(tx: RunTx, receipt?: Receipt | null): Promise<AttemptKey | undefined> {
  if (!receipt?.providerRequestId) return
  const row = await tx.selectFrom('attempt_receipt').select(['run_id', 'step_no', 'attempt_no'])
    .where('provider', '=', receipt.provider).where('billing_account_ref', '=', receipt.billingAccountRef)
    .where('provider_request_id', '=', receipt.providerRequestId).forUpdate().executeTakeFirst()
  return row && { runId: row.run_id, step: row.step_no, attempt: row.attempt_no }
}

async function saveAttempt(tx: RunTx, write: LedgerWrite, now: number, paid: number) {
  const { kind, attempt, update } = write
  const { charge } = attempt
  const id = attemptId(charge)
  const step = { run_id: id.run_id, step_no: id.step_no }
  if (kind === 'reserve') {
    if (charge.attempt === 1) {
      await tx.insertInto('run_step').values({
        ...step, logical_key: write.logicalKey ?? 'model-' + charge.step, attempts: 1, winner: null, result: null,
      }).execute()
    } else {
      const row = await tx.updateTable('run_step').set({ attempts: 2, logical_key: write.logicalKey })
        .where(e => e.and(step)).where('attempts', '=', 1).where('winner', 'is', null).executeTakeFirstOrThrow()
      if (row.numUpdatedRows !== 1n) reject('conflict')
    }
    await tx.insertInto('run_attempt').values({
      ...id, guard: JSON.stringify(attempt.guard), model_call: JSON.stringify(charge.call),
      billing_day: charge.day, amount: charge.amount, settlement: 'started', started_at: now,
      closed_at: null, decision: null,
    }).execute()
    return
  }
  // 迟到票不改变原业务裁定、结束时间或步骤结果。
  await tx.updateTable('run_attempt').set(e => ({
    settlement: charge.state,
    closed_at: e.fn.coalesce('closed_at', e.val(now)),
    decision: e.fn.coalesce('decision', e.val(attempt.decision!)),
  })).where(e => e.and(id)).execute()
  if (kind === 'settle') {
    const receipt = charge.receipt!
    await tx.insertInto('attempt_receipt').values({
      ...id, provider: receipt.provider, billing_account_ref: receipt.billingAccountRef,
      provider_request_id: receipt.providerRequestId ?? null,
      input_miss: receipt.usage.inputMissTokens, input_hit: receipt.usage.inputHitTokens,
      output_tokens: receipt.usage.outputTokens, paid, received_at: now,
    }).execute()
  } else if (kind === 'freeze') {
    await tx.insertInto('attempt_conflict').values({ ...id, incoming: JSON.stringify(write.incoming), received_at: now }).execute()
  }
  if (update) {
    const row = await tx.updateTable('run_step').set({ winner: charge.attempt, result: JSON.stringify(update) })
      .where(e => e.and(step)).where('winner', 'is', null).where('attempts', '=', charge.attempt).executeTakeFirstOrThrow()
    if (row.numUpdatedRows !== 1n) reject('conflict')
  } else if (write.stepResult !== undefined) {
    await tx.updateTable('run_step').set({ result: write.stepResult })
      .where(e => e.and(step)).where('winner', 'is', null).execute()
  }
}

export async function writeLedger(
  tx: RunTx, write: LedgerWrite, now: number, previous: StoredAttempt | undefined, dailyKeys: BucketKey[], run: Balance,
) {
  const { charge } = write.attempt
  const { amount, receipt, state } = charge
  const paid = receipt ? receipt.toolCostMicros ?? costMicroCny(charge.call.quote, receipt.usage) : 0
  await saveAttempt(tx, write, now, paid)
  // 原始 hold 记录每层的归属；三层镜像不是三份实付。
  for (const bucket of [...dailyKeys, runBucket(charge.runId, charge.funding)]) {
    const id = { ...attemptId(charge), ...bucket }
    const reserved = state === 'started' ? amount : 0
    const pending = state === 'pending' || (state === 'frozen' && !receipt) ? amount : 0
    const released = amount - reserved - pending - paid
    const hold = { reserved, pending, settled: paid, released, state }
    const old = write.kind === 'reserve' ? undefined
      : await tx.selectFrom('attempt_hold').selectAll().where(e => e.and(id)).forUpdate().executeTakeFirstOrThrow()
    if (old) {
      if (old.original !== amount || old.state !== previous?.charge.state) throw new Error('hold_mismatch')
      await tx.updateTable('attempt_hold').set(hold).where(e => e.and(id)).execute()
    } else {
      await tx.insertInto('attempt_hold').values({ ...id, ...hold, original: amount }).execute()
    }
    const target = bucket.layer === 'run' ? run : write.daily[bucket.layer]
    available(target)
    await tx.updateTable('budget_bucket').set(e => ({
      reserved: target.reserved, pending: target.pending, settled: target.settled,
      ...(write.kind === 'freeze' && { frozen: 1 }), version: e('version', '+', 1),
    })).where(e => e.and(bucket)).execute()
    const event = { ...id, event_no: 1, at_ms: now }
    const release = write.kind === 'settle' ? released : 0
    const fromPending = old?.state === 'pending'
    const events: RunTables['budget_event'][] = [{
      ...event, kind: write.kind,
      reserved_delta: reserved - (old?.reserved ?? 0) + (fromPending ? 0 : release),
      pending_delta: pending - (old?.pending ?? 0) + (fromPending ? release : 0),
      settled_delta: paid - (old?.settled ?? 0),
    }]
    if (release > 0) events.push({
      ...event, kind: 'release', settled_delta: 0,
      reserved_delta: fromPending ? 0 : -release, pending_delta: fromPending ? -release : 0,
    })
    await tx.insertInto('budget_event').values(events).execute()
  }
}
