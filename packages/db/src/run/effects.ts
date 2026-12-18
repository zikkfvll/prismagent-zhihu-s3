import { digest, opObjectKey, reject, type Message, type OperationRecord } from '@prism/agent-core/run-store'
import type { RunRecord } from '@prism/agent-core/ports'
import type { MatterKey, RunTx } from './schema.ts'

export async function lockMessages(tx: RunTx, key: MatterKey, ids: readonly string[]) {
  const messages = new Map<string, Message>()
  for (const id of ids) {
    const row = await tx.selectFrom('matter_message').select(['message_id as id', 'version', 'body as text'])
      .where(e => e.and(key)).where('message_id', '=', id)
      .orderBy('version', 'desc').limit(1).forUpdate().executeTakeFirst()
    if (row) messages.set(id, row)
  }
  return messages
}

export async function lockLedgerHeads(tx: RunTx, key: MatterKey, keys: readonly string[]) {
  const heads = new Map<string, number>()
  for (const ok of keys) {
    const row = await tx.selectFrom('ledger_head').select('revision')
      .where(e => e.and({ ...key, object_key: ok })).forUpdate().executeTakeFirst()
    if (row) heads.set(ok, row.revision)
  }
  return heads
}

// 一次业务提交只升一个事项版本。结构化操作与旧的纯文本 candidate 隔离。
export async function writeOperations(
  tx: RunTx, matter: MatterKey, run: RunRecord, step: number, operations: OperationRecord[],
) {
  const version = run.matterVersion
  const changed = await tx.updateTable('matter').set({ version }).where(e => e.and(matter))
    .where('version', '=', version - 1).executeTakeFirstOrThrow()
  if (changed.numUpdatedRows !== 1n) reject('conflict')
  for (const [op_no, op] of operations.entries()) {
    const id = { run_id: run.runId, step_no: step, op_no }
    await tx.insertInto('matter_op').values({
      ...matter, ...id, op_kind: op.op, schema_v: 1, payload: JSON.stringify(op.args), payload_hash: digest(op),
      expected_matter_version: version - 1, grant_version: run.grantVersion,
    }).execute()
    if (op.source) {
      const source = op.source
      await tx.insertInto('op_source').values({
        ...matter, ...id, message_id: source.id, source_version: source.version,
        start_offset: source.start, end_offset: source.end, quote: source.quote,
      }).execute()
    }
    for (const effect of op.effects) {
      const direct = effect.mode === 'direct'
      await tx.insertInto('op_effect').values({ ...id, ...effect, state: direct ? 'applied' : 'pending' }).execute()
      // 待确认的归属与理由内容是两个效果，确认前绝不把归属推进到当前指针。
      if (!direct) continue
      const object = { ...matter, object_key: opObjectKey(id.run_id, id.step_no, id.op_no, op) }
      const current = await tx.selectFrom('ledger_head').select('revision')
        .where(e => e.and(object)).forUpdate().executeTakeFirst()
      const revision = (current?.revision ?? 0) + 1
      await tx.insertInto('ledger_revision').values({
        ...object, revision, ...id, part: effect.part, matter_version: version,
      }).execute()
      if (current) await tx.updateTable('ledger_head').set({ revision }).where(e => e.and(object)).execute()
      else await tx.insertInto('ledger_head').values({ ...object, revision }).execute()
    }
  }
}
