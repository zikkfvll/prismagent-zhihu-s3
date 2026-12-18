import { sql } from 'kysely'
import { DataError, type Db } from '@prism/db'
import { exportMaterials } from '../adapters/materials.ts'
import type { Decision } from '@prism/contracts/decision'
import type { commands } from '../routes/commands.ts'
import { retention, type lifecycle } from './lifecycle.ts'
import { evaluation, type Matter } from './purge.ts'
import { targetKey } from './journal.ts'

type Lifecycle = Awaited<ReturnType<typeof lifecycle>>
export type Snapshot = ReturnType<typeof commands>['snapshot']

// A history link can be viewed read-only after consent is revoked. It must
// not create a new exportable copy or a comparison against a hidden version.
function activeDecision(item?: Decision) {
  if (!item) return
  const {config,values,corrections,draft,board,research,comparison,references} = item
  const versions = item.versions.filter(v=>!v.readOnly)
  const scenarios = item.scenarios.filter(s=>!s.readOnly)
  const visible = comparison && [comparison.leftId,comparison.rightId].every(id=>versions.some(v=>v.id===id))
  return {config,values,corrections,draft,board,research,scenarios,references,versions,comparison:visible ? comparison:undefined}
}

// Export user-authored data and approved results. Never serialize an entire
// session, checkpoint, review sample, billing record, or model input.
export async function privacy(
  db: Db, key: Matter, life: Lifecycle, download = false,
  project?: (tx:Db,topic:number) => ReturnType<Snapshot>,
) {
  const { owner, matter } = key
  return db.transaction().setIsolationLevel('read committed').execute(async tx => {
    await tx.selectFrom('principal').select('owner_id').where('owner_id','=',owner).forUpdate().executeTakeFirstOrThrow()
    await life.readable(tx,owner,matter)
    const where = sql`owner_id=${owner} and matter_id=${matter}`
    const { rows: [item] } = await sql<{version:number,topic:number,active_at:number,scope_revision:number}>`
      select version,topic,active_at,scope_revision from matter join isolation_activity using(owner_id,matter_id)
      where ${where}`.execute(tx)
    if (!item) throw new DataError('not_found')
    const { rows: [counts] } = await sql<Record<string,number>>`select
      (select count(*) from matter_message where ${where}) messages,
      (select count(*) from memory_fact where ${where}) memories,
      (select count(distinct d.source_id,d.scope_id) from retrieval_source d join retrieval_scope s using(scope_id)
        where s.owner_id=${owner} and s.matter_id=${matter}) materials,
      (select count(*) from agent_run where ${where} and mode='task') tasks,
      (select count(*) from decision_version where ${where}) decisions,
      (select count(*) from decision_reference where owner_id=${owner}
        and (source_matter_id=${matter} or matter_id=${matter})) as ${sql.id('references')}`.execute(tx)
    const result = {
      version: item.version, scopeRevision:item.scope_revision, expiresAt: item.active_at + retention.matterDays * 86_400_000,
      retention, counts, readonly: !life.gate.writable(owner),
    }
    if (!download) return result
    const { rows: messages } = await sql`select topic,message_id id,version,position,body text from matter_message
      where ${where} order by topic,position,version`.execute(tx)
    const { rows: candidates } = await sql`select c.topic,c.candidate_id id,c.version,c.status,c.claim,c.quote,
      c.message_id,c.source_version from candidate c join ledger_entry e using(owner_id,matter_id,topic,candidate_id)
      where c.owner_id=${owner} and c.matter_id=${matter} and c.topic=${item.topic} and c.status='accepted'
        and c.source_version=(select max(m.version) from matter_message m
          where m.owner_id=c.owner_id and m.matter_id=c.matter_id and m.topic=c.topic and m.message_id=c.message_id)`.execute(tx)
    const { rows: ledger } = await sql`select topic,object_key,revision,part,matter_version from ledger_revision
      where ${where}`.execute(tx)
    // Use precisely the live view for all derived content. Raw checkpoints
    // may include revoked evidence or out-of-date interpretations.
    const view = await project?.(tx,item.topic)
    const decision = activeDecision(view?.extensions?.decision as Decision | undefined)
    const tasks = view?.tasks.filter(t=>t.status==='done' || t.status==='partial')
      .map(({status,report,plan})=>({status,report,plan}))
    checkVisible(life,key)
    return {
      ...result, matterId: matter, topic:item.topic, messages, candidates, ledger,
      materials: view && !view.features.retrieval ? [] : await exportMaterials(tx,owner,matter), memories:view?.memories ?? [],
      answers:view?.answers ?? [], tasks:tasks ?? [], decision,
    }
  })
}

function checkVisible(life: Lifecycle, { owner,matter }: Matter) {
  if (life.gate.sealed(owner,matter)) throw new DataError('not_found')
}

export async function traces(db: Db, database: string, key: Matter, life: Lifecycle) {
  await life.readable(db,key.owner,key.matter)
  const found = await db.selectFrom('matter').select('version').where('owner_id','=',key.owner)
    .where('matter_id','=',key.matter).executeTakeFirst()
  if (!found) throw new DataError('not_found')
  const { rows } = await sql`select mode,step,attempt,at_ms from isolation_trace
    where owner_id=${key.owner} and matter_id=${key.matter} order by at_ms desc limit 100`.execute(db)
  const { rows: reviews } = await sql`select at_ms,outcome,call_count from ${evaluation(database)}
    where target=${targetKey(key.owner,key.matter)} order by at_ms desc limit 100`.execute(db)
  checkVisible(life,key)
  return { traces: rows, reviews }
}
