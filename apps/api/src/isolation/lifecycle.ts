import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { bumpScope, touch, attachIsolation, checkGate, DataError, dependencyKey, type Db } from '@prism/db'
import { cleanOrphans, evaluation, forgetDerived, purge, seal, verifyDeletion, type Matter } from './purge.ts'
import { hash } from './access.ts'
import { expireAnonymous, expireBuckets, expireRun } from './closeout.ts'
import { items } from './items.ts'
import { openJournal, targetKey, type Marker } from './journal.ts'

const day = 86_400_000
export const retention = {
  matterDays: 30, temporaryDays: 7, traceDays: 7, evaluationDays: 30, billingDays: 90, backupDays: 7,
} as const

export type LifecycleOptions = {
  writable: (owner: string) => boolean
  invalidate: (owner: string, matter: string, linked: string[], facts: string[]) => void
  now?: () => number
  afterIntent?: () => void
  afterSeal?: () => void
}
type DeleteCommand = { requestId: string, expectedVersion: number, expectedScopeRevision:number, confirm: true }
const fingerprint = (c: DeleteCommand) => hash(JSON.stringify([c.requestId,c.expectedVersion,c.confirm,c.expectedScopeRevision]))
const date = (n: number) => new Date(n + 8 * 3600_000).toISOString().slice(0,10)

async function lock(tx: Db, key: Matter) {
  const { owner, matter } = key
  await tx.selectFrom('principal').select('owner_id').where('owner_id','=',owner).forUpdate().executeTakeFirstOrThrow()
  return tx.selectFrom('matter').select('version').where('owner_id','=',owner)
    .where('matter_id','=',matter).forUpdate().executeTakeFirst()
}

export async function lifecycle(db: Db, database: string, dir: string, options: LifecycleOptions) {
  const now = options.now ?? Date.now
  const journal = await openJournal(db,dir)
  const parts = items(journal,now)
  // Independent intents under one visitor may fail at different commits.
  // Do not release the cross-matter guard until all links are invalidated.
  const blocked = new Map<string, string>()
  // 目录快照跨越删除提交时，即使另一请求已确认清理完毕，也不能发布旧版本。
  const deletions = new Map<string,number>()
  const revision = (owner:string) => deletions.get(owner) ?? 0
  const changed = (owner:string) => deletions.set(owner,revision(owner)+1)
  const ownerBlocked = (owner: string) => [...blocked.values()].includes(owner)
  const gate = {
    sealed: (owner: string, matter: string) => ownerBlocked(owner) || !!journal.get(targetKey(owner,matter)),
    writable: options.writable,
    async remember(...args: Parameters<typeof parts.remember>) {
      try { await parts.remember(...args) } finally { changed(args[1]) }
    },
  }
  const context = attachIsolation(db,gate)
  const transaction = <T>(fn: (tx: Db) => Promise<T>) =>
    db.transaction().setIsolationLevel('read committed').execute(fn)

  async function directoryRevision(owner:string) {
    await parts.confirm(db,owner)
    if (ownerBlocked(owner) || parts.pending(owner)) throw new DataError('not_found')
    return revision(owner)
  }

  async function readable(tx: Db, owner: string, matter: string) {
    checkGate(gate,owner,matter,false)
    await parts.confirm(tx,owner)
    const { rows: [row] } = await sql<{active_at: number}>`select active_at from isolation_activity
      where owner_id=${owner} and matter_id=${matter}`.execute(tx)
    if (row && row.active_at <= now() - day * retention.matterDays) throw new DataError('not_found')
  }

  async function writable(tx: Db, owner: string, matter: string) {
    await readable(tx,owner,matter)
    checkGate(gate,owner,matter,true)
  }

  async function review(target: string) {
    await verifyDeletion(db,database,target)
    await sql`update isolation_tombstone set reviewed_at=${now()} where target=${target}`.execute(db)
  }

  async function clean(key: Matter | undefined, entry: Marker) {
    const { target } = entry
    await sql`update isolation_tombstone set attempts=attempts+1 where target=${target}`.execute(db)
    await transaction(async tx => {
      if (key && await lock(tx,key)) await purge(tx,database,key)
      else await sql`delete from ${evaluation(database)} where target=${target}`.execute(tx)
      await sql`update isolation_tombstone set purged_at=${now()} where target=${target}`.execute(tx)
    })
    await review(target)
  }

  async function erase(key: Matter, command?: DeleteCommand, expiredBefore?: number) {
    const { owner, matter } = key, target = targetKey(owner,matter)
    const requestHash = command ? fingerprint(command) : hash('expiry:' + target)
    let committed = false
    try {
      const result = await transaction(async tx => {
        const row = await lock(tx,key)
        const known = journal.get(target)
        if (known) {
          if (known.requestHash !== requestHash) throw new DataError('not_found')
          return
        }
        if (!row) throw new DataError('not_found')
        if (command) {
          const {rows:[activity]}=await sql<{scope_revision:number}>`select scope_revision from isolation_activity
            where owner_id=${owner} and matter_id=${matter} for update`.execute(tx)
          if (row.version!==command.expectedVersion || !activity || activity.scope_revision!==command.expectedScopeRevision)
            throw new DataError('conflict')
        }
        if (expiredBefore !== undefined) {
          const { rows } = await sql`select 1 from isolation_activity where owner_id=${owner} and
            matter_id=${matter} and active_at<=${expiredBefore} for update`.execute(tx)
          if (!rows.length) return
        }
        const entry = { target, requestHash, createdAt: now() }
        blocked.set(target,owner)
        changed(owner)
        journal.append(entry)
        options.afterIntent?.()
        await sql`insert into isolation_tombstone(target,request_hash,created_at)
          values(${target},${requestHash},${entry.createdAt})`.execute(tx)
        return { entry, ...await seal(tx,key) }
      })
      committed = true
      if (result) {
        blocked.delete(target)
        options.invalidate(owner,matter,result.affected,result.removed)
        options.afterSeal?.()
        await clean(key,result.entry)
      }
    } catch (error) {
      if (journal.get(target)?.requestHash !== requestHash) {
        if (!journal.get(target)) blocked.delete(target)
        throw error
      }
      if (!committed) options.invalidate(owner,matter,[],[])
      // The external intent is durable. A fresh boot or the next sweep
      // resumes the exact operation. Never disclose the failing SQL.
      return false
    }
    const { rows } = await sql`select 1 from isolation_tombstone
      where target=${target} and reviewed_at is not null`.execute(db)
    return rows.length !== 0
  }

  // The journal is authoritative even if an older snapshot lacks the
  // tombstone row entirely. No request is served until this recovery succeeds.
  async function recover() {
    const entries=[...journal.values()]
    await cleanOrphans(db,database)
    const {rows: tombstones} = await sql<{target:string, reviewed_at:number|null}>`
      select target,reviewed_at from isolation_tombstone`.execute(db)
    const done = new Set(tombstones.filter(t => t.reviewed_at !== null).map(t => t.target))
    const {rows} = await sql<Matter>`select owner_id owner, matter_id matter from matter`.execute(db)
    const live = new Map(rows.map(k => [targetKey(k.owner,k.matter),k]))
    for (const entry of entries) {
      if (entry.part) {
        if (done.has(entry.target)) continue
        const item=live.get(entry.part.parent)
        await transaction(async tx=>{
          const found=item && await lock(tx,item)
          await parts.replay(tx,found ? item:undefined,entry)
        })
        if (item) options.invalidate(item.owner,item.matter,[],[])
        continue
      }
      const { target, requestHash, createdAt } = entry
      const key = live.get(target)
      if (done.has(target) && !key) continue
      const result = await transaction(async tx => {
        const found = key && await lock(tx,key)
        await sql`insert into isolation_tombstone(target,request_hash,created_at)
          values(${target},${requestHash},${createdAt}) on duplicate key update reviewed_at=null`.execute(tx)
        if (key && found) return seal(tx,key)
      })
      if (key && result) {
        blocked.delete(target)
        options.invalidate(key.owner,key.matter,result.affected,result.removed)
      }
      await clean(key,entry)
    }
  }

  async function recordReview(key: Matter, approved: boolean) {
    if (approved !== true) throw new DataError('invalid')
    await transaction(async tx => {
      if (!await lock(tx,key)) throw new DataError('not_found')
      await writable(tx,key.owner,key.matter)
      const result=await sql`insert into ${evaluation(database)}
        select ${hash(randomUUID())},${targetKey(key.owner,key.matter)},${now()},
          case status when 'done' then 'answered' when 'cancelled' then 'cancelled' else 'incomplete' end, calls
        from agent_run where owner_id=${key.owner} and matter_id=${key.matter}
        order by expected_matter_version desc, run_id desc limit 1`.execute(tx)
      if (!result.numAffectedRows) throw new DataError('not_found')
      await touch(tx,key.owner,key.matter)
      checkGate(gate,key.owner,key.matter,true)
    })
  }

  async function expireMaterials(cutoff: number) {
    const { rows } = await sql<(Matter & { scope_id:string,source_id:string })>`
      select distinct s.owner_id owner,s.matter_id matter,d.scope_id,d.source_id from retrieval_source d
      join retrieval_scope s using(scope_id) where d.recorded_at<=${cutoff}`.execute(db)
    for (const row of rows) await transaction(async tx => {
      if (!await lock(tx,row)) return
      const where = sql`scope_id=${row.scope_id} and source_id=${row.source_id}`
      await sql`update retrieval_head h join retrieval_source d using(scope_id,source_id,source_version)
        set h.deleted_at=${now()} where h.scope_id=${row.scope_id} and h.source_id=${row.source_id}
        and d.recorded_at<=${cutoff}`.execute(tx)
      await sql`delete c from retrieval_chunk c join retrieval_source d using(scope_id,source_id,source_version)
        where d.scope_id=${row.scope_id} and d.source_id=${row.source_id} and d.recorded_at<=${cutoff}`.execute(tx)
      await sql`delete from retrieval_source where ${where} and recorded_at<=${cutoff}`.execute(tx)
      await sql`update retrieval_scope set revision=revision+1 where scope_id=${row.scope_id}`.execute(tx)
      const id = dependencyKey(row.owner,row.matter,{kind:'source',id:'',originId:row.source_id})!
      const affected = await forgetDerived(tx,row.owner,[id])
      await sql`update agent_grant set version=version+1
        where owner_id=${row.owner} and matter_id=${row.matter}`.execute(tx)
      await bumpScope(tx,row.owner,row.matter)
      options.invalidate(row.owner,row.matter,affected,[])
    })
  }

  // A visitor can keep a matter active for more than 90 days. Expiry of the
  // original receipt and its holds must not depend on eventual matter erasure.
  async function expireBills(before:number) {
    const {rows}=await sql<Matter & {id:string}>`select distinct r.owner_id owner,r.matter_id matter,r.run_id id
      from agent_run r join run_attempt a using(run_id) where a.started_at<=${before}`.execute(db)
    for (const row of rows) await transaction(async tx=>{
      if (await lock(tx,row)) await expireRun(tx,row,before)
    })
    while (await transaction(tx=>expireAnonymous(tx,before))) { /* process the next bounded batch */ }
    await sql`delete from isolation_invoice where at_ms<=${before}`.execute(db)
    await expireBuckets(db,date(before))
  }

  async function sweep() {
    await recover()
    const cutoff = now() - day * retention.matterDays
    const { rows } = await sql<Matter>`select owner_id owner,matter_id matter from isolation_activity
      where active_at<=${cutoff}`.execute(db)
    for (const key of rows) await erase(key,undefined,cutoff)
    const temporary = now() - day * retention.temporaryDays
    await expireMaterials(temporary)
    await transaction(async tx => {
      await sql`update agent_run r join isolation_result t using(run_id)
        set r.plan='[]',r.notes='[]' where t.finished_at<=${temporary}`.execute(tx)
      await sql`update run_step s join isolation_result t using(run_id)
        set s.result=null where t.finished_at<=${temporary}`.execute(tx)
      await sql`delete from isolation_result where finished_at<=${temporary}`.execute(tx)
    })
    await sql`delete from isolation_trace where at_ms<=${now() - day * retention.traceDays}`.execute(db)
    await sql`delete from ${evaluation(database)} where at_ms<=${now() - day * retention.evaluationDays}`.execute(db)
    const billing = now() - day * retention.billingDays
    await expireBills(billing)
    const pending = await sql`select 1 from isolation_tombstone where reviewed_at is null and created_at<=${now()-day} limit 1`.execute(db)
    if (pending.rows.length) throw new Error('erasure_review_overdue')
  }

  await sweep()
  return { context, gate, directoryRevision, revision, pending:parts.pending, erase, readable, writable, recordReview, sweep }
}
