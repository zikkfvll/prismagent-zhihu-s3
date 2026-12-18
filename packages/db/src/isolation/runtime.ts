import { AsyncLocalStorage } from 'node:async_hooks'
import { sql } from 'kysely'
import type { Db } from '../index.ts'
import { DataError } from '../matter/session.ts'

export type ErasedPart = 'fact' | 'sharing' | 'archive' | 'source' | 'version'
export type Isolation = {
  sealed: (owner: string, matter: string) => boolean
  writable: (owner: string) => boolean
  remember?(tx:Db,owner:string,matter:string,topic:number,kind:ErasedPart,id:string):Promise<void>
}

const local = new AsyncLocalStorage<Isolation>()
const attached = new WeakMap<Db, Isolation>()

// A nested transaction gets a fresh Kysely object. Keep the same boundary
// through extensions and their callbacks without a process-wide mode flag.
export function attachIsolation(db: Db, gate: Isolation) {
  attached.set(db, gate)
  return <T>(fn: () => T) => local.run(gate, fn)
}

export function isolation(db: Db) { return attached.get(db) ?? (db.isTransaction ? local.getStore() : undefined) }

export function checkGate(gate: Isolation, owner: string, matter: string, write: boolean) {
  if (gate.sealed(owner, matter)) throw new DataError('not_found')
  if (write && !gate.writable(owner)) throw Object.assign(new Error('read_only'), { statusCode: 503 })
}

export function touch(tx: Db, owner: string, matter: string) {
  return sql`insert into isolation_activity (owner_id,matter_id,active_at)
    select owner_id,matter_id,cast(unix_timestamp(current_timestamp(3))*1000 as unsigned)
    from matter where owner_id=${owner} and matter_id=${matter}
    on duplicate key update scope_revision=scope_revision+1,active_at=cast(unix_timestamp(current_timestamp(3))*1000 as unsigned)`.execute(tx)
}

export function bumpScope(tx:Db,owner:string,matter:string) {
  return sql`update isolation_activity set scope_revision=scope_revision+1
    where owner_id=${owner} and matter_id=${matter}`.execute(tx)
}

// Revisions protect the full deletion scope. A link written in B can change
// what erasing A will remove, without being a new visit to A.
export function bumpHistorySources(tx:Db,owner:string,matter:string,reference?:string) {
  return sql`update isolation_activity a join decision_reference r
    on r.owner_id=a.owner_id and r.source_matter_id=a.matter_id
    set a.scope_revision=a.scope_revision+1
    where r.owner_id=${owner} and r.matter_id=${matter}
    ${reference===undefined?sql``:sql`and r.reference_id=${reference}`}`.execute(tx)
}
