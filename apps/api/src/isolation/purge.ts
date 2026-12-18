import { sql } from 'kysely'
import { archiveAttempts, bumpHistorySources, dependencyKey, purgeDecision, type Db } from '@prism/db'
import { purgeMemory } from '@prism/memory/mysql'
import { targetKey } from './journal.ts'

export type Matter = { owner: string, matter: string }
const filter = ({ owner, matter }: Matter) => sql`owner_id=${owner} and matter_id=${matter}`
export const evaluation = (database: string) => sql.table(database + '_evaluation.approved_sample')

async function cancel(tx: Db, runIds: string[]) {
  if (!runIds.length) return
  const ids = sql.join(runIds)
  await sql`delete from active_task where run_id in (${ids})`.execute(tx)
  await sql`update agent_run set status='cancelled', generation=generation+1, version=version+1,
    lease_owner=null,lease_until=null,active_since=null,paused_at=null,pause=null
    where run_id in (${ids}) and status in ('running','paused')`.execute(tx)
}

// Invalidate complete replies that read erased evidence, not just a citation
// field. Keep unrelated messages, including independent edits by the owner.
export async function forgetDerived(tx: Db, owner: string, targets: string[]) {
  if (!targets.length) return [] as string[]
  const { rows } = await sql<{ run_id: string, matter_id: string }>`
    select distinct r.run_id,r.matter_id from isolation_dependency d join agent_run r using(run_id)
    where r.owner_id=${owner} and d.target in (${sql.join(targets)})`.execute(tx)
  if (!rows.length) return []
  const ids = rows.map(r => r.run_id)
  await cancel(tx, ids)
  await sql`update agent_run set plan='[]',notes='[]',pause=null where run_id in (${sql.join(ids)})`.execute(tx)
  await sql`update run_step set result=null,winner=null where run_id in (${sql.join(ids)})`.execute(tx)
  await sql`delete from isolation_dependency where run_id in (${sql.join(ids)})`.execute(tx)
  const affected=[...new Set(rows.map(r=>r.matter_id))]
  await sql`update isolation_activity set scope_revision=scope_revision+1 where owner_id=${owner}
    and matter_id in (${sql.join(affected)})`.execute(tx)
  return affected
}

// Called under the principal and matter locks in the seal transaction.
// Revocation also applies to already detached history links and other topics.
export async function seal(tx: Db, key: Matter) {
  const { owner, matter } = key
  const where = filter(key)
  const { rows } = await sql<{run_id: string}>`select run_id from agent_run where ${where}`.execute(tx)
  await sql`update agent_grant set version=version+1 where ${where}`.execute(tx)
  await sql`update retrieval_scope set grant_version=grant_version+1,revision=revision+1 where ${where}`.execute(tx)
  await cancel(tx, rows.map(r => r.run_id))
  const { rows: references } = await sql<{ matter_id:string }>`select distinct matter_id from decision_reference
    where owner_id=${owner} and source_matter_id=${matter}`.execute(tx)
  await bumpHistorySources(tx,owner,matter)
  await purgeDecision(tx, owner, matter)
  const copies=new Set<string>()
  const removed = await purgeMemory(tx, owner, matter,copies)
  const targets = removed.map(id => dependencyKey(owner,matter,{ kind: 'memory',id:'memory:' + id })!)
  const linked = await forgetDerived(tx, owner, targets)
  const affected = [...new Set([...linked,...copies,...references.map(r => r.matter_id)])].filter(id => id !== matter)
  if (affected.length) {
    await sql`update isolation_activity set scope_revision=scope_revision+1 where owner_id=${owner}
      and matter_id in (${sql.join(affected)})`.execute(tx)
    await sql`update agent_grant set version=version+1 where owner_id=${owner}
      and matter_id in (${sql.join(affected)})`.execute(tx)
  }
  return { affected, removed }
}

// All source versions and all topics. Every SQL identifier comes from these
// fixed lists. Leave FK checking enabled so a new unhandled child blocks purge.
export async function purge(tx: Db, database: string, key: Matter) {
  const { owner, matter } = key
  const where = filter(key)
  await archiveAttempts(tx, owner, matter)
  await purgeSources(tx,key)
  for (const child of [
    'ledger_head','ledger_revision','op_source','ledger_entry','candidate',
  ]) await sql`delete from ${sql.table(child)} where ${where}`.execute(tx)
  for (const child of [
    'op_effect','matter_op','budget_event','attempt_hold','attempt_conflict','attempt_receipt',
    'run_attempt','run_step','run_request',
  ]) {
    await sql`delete c from ${sql.table(child)} c join agent_run r using(run_id)
      where r.owner_id=${owner} and r.matter_id=${matter}`.execute(tx)
  }
  await sql`delete b from budget_bucket b join agent_run r on b.subject_key=r.run_id and b.layer='run'
    where r.owner_id=${owner} and r.matter_id=${matter}`.execute(tx)
  for (const child of ['model_personal_matter','agent_run','agent_grant','request_receipt','matter_message','matter']) {
    await sql`delete from ${sql.table(child)} where ${where}`.execute(tx)
  }
  await sql`delete from ${evaluation(database)} where target=${targetKey(owner,matter)}`.execute(tx)
}

async function purgeSources(tx: Db, key: Matter) {
  const { owner, matter } = key
  for (const child of ['retrieval_chunk','retrieval_head','retrieval_source','retrieval_denial']) {
    await sql`delete c from ${sql.table(child)} c join retrieval_scope s using(scope_id)
      where s.owner_id=${owner} and s.matter_id=${matter}`.execute(tx)
  }
  await sql`delete from retrieval_scope where ${filter(key)}`.execute(tx)
}

// retrieval_scope and the approved sample store intentionally have no FK to
// matter. Recheck them even when only these stores were restored from backup.
export async function cleanOrphans(db: Db, database: string) {
  await sql`delete a from ${evaluation(database)} a
    where not exists (select 1 from matter m where sha2(concat(m.owner_id,'/',m.matter_id),256)=a.target)
      or exists (select 1 from isolation_tombstone t where t.target=a.target)`.execute(db)
  const { rows } = await sql<Matter>`select distinct s.owner_id owner,s.matter_id matter from retrieval_scope s
    left join matter m using(owner_id,matter_id) where m.owner_id is null`.execute(db)
  for (const key of rows) await db.transaction().execute(async tx => {
    const found = await tx.selectFrom('matter').select('matter_id').where('owner_id','=',key.owner)
      .where('matter_id','=',key.matter).forUpdate().executeTakeFirst()
    if (!found) await purgeSources(tx,key)
  })
}

// Verify scoped rows and FK descendants independently, including an incomplete
// logical restore where formerly mandatory parents might be missing.
export async function verifyDeletion(db: Db, database: string, target: string) {
  const scoped = [
    'matter','matter_message','candidate','ledger_entry','ledger_revision','ledger_head','op_source',
    'matter_op','request_receipt','agent_grant','agent_run','active_task','memory_fact','memory_decision',
    'memory_effect_dependency','decision_state','decision_version','decision_receipt','decision_reference',
    'isolation_trace','isolation_activity','retrieval_scope','model_personal_matter',
  ]
  const joined = [
    ...['run_step','run_request','run_attempt','attempt_hold','attempt_receipt','attempt_conflict','budget_event',
      'op_effect','isolation_result','isolation_dependency'].map(child => [child,'agent_run','run_id']),
    ...['retrieval_chunk','retrieval_head','retrieval_source','retrieval_denial'].map(child =>
      [child,'retrieval_scope','scope_id']),
  ]
  const checks = [
    ...scoped.map(name => sql`select 1 from ${sql.table(name)}
      where sha2(concat(owner_id,'/',matter_id),256)=${target}`),
    sql`select 1 from decision_reference where sha2(concat(owner_id,'/',source_matter_id),256)=${target}`,
    sql`select 1 from ${evaluation(database)} where target=${target}`,
    ...joined.map(([child,parent,id]) => sql`select 1 from ${sql.table(child)} c
      left join ${sql.table(parent)} p using(${sql.id(id)}) where ${sql.ref('p.'+id)} is null`),
  ]
  if ((await sql`${sql.join(checks,sql` union all `)} limit 1`.execute(db)).rows.length) throw new Error('erasure_incomplete')
}
