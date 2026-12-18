import { sql } from 'kysely'
import type { ResolvedSource } from '@prism/agent-core'
import { digest, type ChangeSet, type Locked, type LockRequest } from '@prism/agent-core/run-store'
import { bumpScope, checkGate, type Isolation } from './runtime.ts'
import type { Db } from '../index.ts'
import { invoiceTaken } from './billing.ts'

export function dependencyKey(owner: string, matter: string, source: Pick<ResolvedSource, 'kind'|'id'|'originId'>) {
  return source.kind === 'memory' ? digest([owner,'memory',source.id]) :
    source.kind === 'source' && source.originId ? digest([owner,matter,'source',source.originId]) : undefined
}

export async function beforeDecision(gate: Isolation, tx: Db, state: Locked, keys: LockRequest) {
  const { userId, matterId } = state.scope
  const billing = keys.accounting
  if (billing?.stage !== 'finish') {
    checkGate(gate, userId, matterId, false)
    return
  }
  // Closing a cohort or deleting the matter must not block accounting. A
  // frozen decision disallows the business projection, not the receipt.
  state.frozen ||= gate.sealed(userId, matterId) || !gate.writable(userId)
  if (billing.receipt && await invoiceTaken(tx, billing.receipt, billing.key)) {
    state.claimedBy = { runId: 'archived', step: 0, attempt: 1 }
  }
}

export async function beforeCommit(
  gate: Isolation, tx: Db, state: Locked, keys: LockRequest, changes: ChangeSet, dependencies?: () => ResolvedSource[],
) {
  const { userId, matterId } = state.scope
  const record = changes.save?.record
  const write = changes.ledger
  const charge = write?.attempt.charge
  if (write?.kind === 'settle' && charge?.receipt && await invoiceTaken(tx,charge.receipt,charge,state.now)) {
    throw Object.assign(new Error('invoice_conflict'), { code: 'ER_DUP_ENTRY' })
  }
  if (record && write?.kind === 'reserve' && charge) {
    const id = digest([record.runId, charge.step, charge.attempt])
    await sql`insert into isolation_trace values(${id},${userId},${matterId},${record.budget.profile.mode},
      ${charge.step},${charge.attempt},${state.now})`.execute(tx)
  }
  if (record && record.budget.profile.mode === 'task' && !['running','paused'].includes(record.status)) {
    await sql`insert into isolation_result values(${record.runId},${state.now})
      on duplicate key update finished_at=finished_at`.execute(tx)
  }
  if (record && (write?.kind === 'reserve' || changes.chatCommit)) {
    const related = [...(keys.finish?.external ?? []), ...(dependencies?.() ?? [])]
    const targets=new Set<string>()
    for (const source of related) {
      const target=dependencyKey(userId,matterId,source)
      if (!target || targets.has(target)) continue
      targets.add(target)
      await sql`insert into isolation_dependency values(${target},${record.runId})
        on duplicate key update target=target`.execute(tx)
      if (source.kind==='memory' && source.id.startsWith('memory:')) {
        await sql`update isolation_activity a join memory_fact f using(owner_id,matter_id)
          set a.scope_revision=a.scope_revision+1 where a.owner_id=${userId} and a.matter_id<>${matterId}
          and f.row_key=${source.id.slice(7)}`.execute(tx)
      }
    }
  }
  if (write?.kind==='reserve' || write?.update || changes.chatCommit || changes.grantVersion!==undefined ||
      record && record.status!==state.saved?.record.status) await bumpScope(tx,userId,matterId)
  const financialOnly = keys.accounting?.stage === 'finish' && !write?.update
  if (!financialOnly && (changes.save || changes.grantVersion !== undefined)) {
    checkGate(gate,userId,matterId,record?.status !== 'cancelled' && record?.status !== 'failed')
  }
}
