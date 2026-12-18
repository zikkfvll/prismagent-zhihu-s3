import { closure } from './erase.ts'
import { withdraw } from './weights.ts'
import { sql, type RawBuilder } from 'kysely'
import { DataError, isolation, checkGate, type Db, type Session } from '@prism/db'
import { memoryFor, type Invalidate } from './index.ts'
import { empty, validateBinding, type Binding, type Driver, type State, type Tx } from './store.ts'

export { migrateMemory } from './migrate.ts'
type Key = { owner_id: string, domain_id: string, purpose_id: string }
type Row = Record<string, string | number | null>
type Group = 'memory_fact' | 'memory_decision' | 'memory_effect_dependency' | 'memory_erasure' | 'memory_outbox' | 'memory_profile'
type Tables = Record<Group, Map<string, Row>>
const filter = (key: Key) => sql`owner_id = ${key.owner_id} and domain_id = ${key.domain_id} and purpose_id = ${key.purpose_id}`
const position = (row: { id: string, revision: number }) => row.id + '@' + row.revision

function tables(state: State): Tables {
  const rows: Tables = {
    memory_fact: new Map(), memory_decision: new Map(), memory_effect_dependency: new Map(),
    memory_erasure: new Map(), memory_outbox: new Map(), memory_profile: new Map(),
  }
  function link(scope: { matterId: string, topic: number }, dependent: string, kind: string, key: string, version: number) {
    const edge = {
      matter_id: scope.matterId, topic: scope.topic, dependent_key: dependent,
      target_kind: kind, target_key: key, target_revision: version,
    }
    rows.memory_effect_dependency.set(JSON.stringify(edge), edge)
  }
  const versions = new Map(state.facts.map(f => [f.id, f.revision]))
  for (const f of state.facts) {
    rows.memory_fact.set(f.id, {
      row_key: f.id, payload: JSON.stringify(f), root_id: f.rootId, message_id: f.sourceId,
      source_version: f.sourceVersion, matter_id: f.scope.matterId, topic: f.scope.topic,
      revision: f.revision, consent_version: f.consentVersion, valid_from: f.validFrom, valid_to: f.validTo,
      recorded_at: f.recordedAt, superseded_at: f.supersededAt,
    })
    link(f.scope, f.id, 'message', f.sourceId, f.sourceVersion)
    for (const id of f.dependsOn ?? []) link(f.scope, f.id, 'fact', id, versions.get(id)!)
  }
  for (const d of state.decisions) {
    const id = position(d)
    rows.memory_decision.set(id, {
      row_key: id, payload: JSON.stringify(d), decision_id: d.id, revision: d.revision,
      matter_id: d.scope.matterId, topic: d.scope.topic, recorded_at: d.recordedAt,
    })
    for (const fact of d.factIds) link(d.scope, id, 'fact', fact, versions.get(fact)!)
    for (const ref of d.ledger) link(d.scope, id, 'ledger', ref.objectKey, ref.revision)
  }
  for (const e of state.erasures) rows.memory_erasure.set(e.id, {
    row_key: e.id, consent_version: e.version, payload: JSON.stringify(e),
  })
  for (const e of state.outbox) rows.memory_outbox.set(e.eventId, { row_key: e.eventId, payload: JSON.stringify(e) })
  for (const p of state.profiles) {
    rows.memory_profile.set(p.id, { row_key: p.id, payload: JSON.stringify(p), prior_version: p.serial })
    for (const v of p.pending?.votes ?? p.votes) {
      const d = state.decisions.find(d => d.id === v.ref.id && d.revision === v.ref.revision)
      if (d) link(d.scope, p.id, 'archive', d.id, d.revision)
    }
  }
  return rows
}

async function load(db: Db, key: Key): Promise<State> {
  const head = await sql<{ consent_version: number, tick: number, grants_json: string }>`
    select consent_version, tick, grants_json from memory_head where ${filter(key)}`.execute(db)
  const row = head.rows[0]
  if (!row) return empty()
  async function rows<T>(table: Exclude<Group, 'memory_effect_dependency'>, sort: RawBuilder<unknown>): Promise<T[]> {
    const data = await sql<{ payload: string }>`
      select payload from ${sql.table(table)} where ${filter(key)} order by ${sort}, row_key`.execute(db)
    return data.rows.map(row => JSON.parse(row.payload))
  }
  return {
    version: row.consent_version, tick: Number(row.tick), grants: JSON.parse(row.grants_json),
    facts: await rows('memory_fact', sql`recorded_at`),
    decisions: await rows('memory_decision', sql`recorded_at`),
    erasures: await rows('memory_erasure', sql`consent_version`),
    outbox: await rows('memory_outbox', sql`row_key`),
    profiles: await rows('memory_profile', sql`prior_version`),
  }
}

async function insert(db: Db, name: string, row: Row) {
  const columns = Object.keys(row).map(k => sql.id(k))
  await sql`insert into ${sql.table(name)} (${sql.join(columns)}) values (${sql.join(Object.values(row))})`.execute(db)
}
async function persist(db: Db, key: Key, before: State, after: State) {
  const grants = JSON.stringify(after.grants)
  if (!before.version && after.version) {
    await insert(db, 'memory_head', { ...key, tick: after.tick, consent_version: after.version, grants_json: grants })
  } else if (before.tick !== after.tick) {
    await sql`update memory_head set tick = ${after.tick}, consent_version = ${after.version},
      grants_json = ${grants} where ${filter(key)}`.execute(db)
  }
  const old = tables(before)
  const next = tables(after)
  for (const name of Object.keys(next) as Group[]) {
    for (const [id, prev] of old[name]) {
      if (next[name].has(id)) continue
      const where = name === 'memory_effect_dependency'
        ? sql`dependent_key = ${prev.dependent_key} and target_kind = ${prev.target_kind}
            and target_key = ${prev.target_key} and target_revision = ${prev.target_revision}`
        : sql`row_key = ${id}`
      await sql`delete from ${sql.table(name)} where ${filter(key)} and ${where}`.execute(db)
    }
    for (const [id, row] of next[name]) {
      const prev = old[name].get(id)
      if (!prev) await insert(db, name, { ...key, ...row })
      else if (prev.payload !== row.payload) {
        const changes = Object.entries(row).filter(([k, v]) => prev[k] !== v).map(([k, v]) => sql`${sql.id(k)} = ${v}`)
        await sql`update ${sql.table(name)} set ${sql.join(changes)} where ${filter(key)} and row_key = ${id}`.execute(db)
      }
    }
  }
}

// 先锁会话和主体，再核验当前事项、来源和授权。与 #8 写入使用同一锁顺序，不跨连接缓存内容。
export function mysqlDriver(db: Db, session: Session, binding: Binding): Driver {
  const { tokenHash } = session
  const config = structuredClone(binding)
  validateBinding(config)
  const { scope } = config
  return {
    transaction<T>(write: boolean, work: (tx: Tx) => T | Promise<T>) {
      const apply = async (trx: Db) => {
        if (!/^[a-f0-9]{64}$/.test(tokenHash)) throw new DataError('unauthenticated')
        const owner = await trx.selectFrom('guest_session as s').innerJoin('principal as p', 'p.owner_id', 's.owner_id')
          .select('p.owner_id').where('s.token_hash', '=', tokenHash).forUpdate().executeTakeFirst()
        if (!owner) throw new DataError('unauthenticated')
        const { owner_id } = owner
        const gate = isolation(db)
        if (gate) checkGate(gate,owner_id,scope.matterId,write)
        const scoped = { owner_id, matter_id: scope.matterId, topic: scope.topic }
        const matter = await trx.selectFrom('matter').select('version').where(e => e.and(scoped)).forUpdate().executeTakeFirst()
        if (!matter) throw new DataError('not_found')
        const key = { owner_id, domain_id: scope.domain, purpose_id: scope.purpose }
        const state = await load(trx, key)
        const before = write && structuredClone(state)
        const time = await sql<{ ms: number }>`select cast(unix_timestamp(current_timestamp(3)) * 1000 as unsigned) ms`.execute(trx)
        const result = await work({
          ...config, now: Number(time.rows[0].ms), state, owner: owner_id, matterVersion: matter.version,
          async source(id) {
            const row = await trx.selectFrom('matter_message').select(['message_id', 'version', 'body',
              sql<Date | null>`memory_spoken_at`.as('spokenAt')])
              .where(e => e.and({ ...scoped, message_id: id })).orderBy('version', 'desc').limit(1).executeTakeFirst()
            return row && {
              id: row.message_id, version: row.version, role: 'user', text: row.body,
              spokenAt: row.spokenAt?.getTime() ?? null,
            }
          },
          async ledger(ref) {
            const data = await sql`select 1 from ledger_revision where owner_id = ${owner_id}
              and matter_id = ${scope.matterId} and topic = ${scope.topic} and object_key = ${ref.objectKey}
              and revision = ${ref.revision} and matter_version <= ${matter.version}`.execute(trx)
            return data.rows.length === 1
          },
        })
        if (before) await persist(trx, key, before, state)
        if (gate) checkGate(gate,owner_id,scope.matterId,write)
        if (before && gate?.remember) for (const event of state.erasures.slice(before.erasures.length)) {
          for (const fact of before.facts) {
            const kind = event.originals.includes(fact.id) ? 'fact' : event.copies.includes(fact.id) ? 'sharing' : null
            if (kind) await gate.remember(trx,owner_id,fact.scope.matterId,fact.scope.topic,kind,fact.id)
          }
          for (const id of new Set(event.decisions.map(d=>d.id))) {
            const decision = before.decisions.find(d=>d.id===id)
            if (decision) await gate.remember(trx,owner_id,decision.scope.matterId,decision.scope.topic,'archive',id)
          }
        }
        return structuredClone(result)
      }
      return db.isTransaction ? apply(db) : db.transaction().setIsolationLevel('read committed').execute(apply)
    },
  }
}

export const mysqlMemory = (db: Db, session: Session, binding: Binding, hook?: Invalidate) =>
  memoryFor(mysqlDriver(db, session, binding), hook)

// Operations only. The caller has locked the owner and sealed the matter.
// Remove transitive copies, including archives made in a different matter
// and all revisions of the affected series. Independent decisions survive.
export async function purgeMemory(db: Db, owner_id: string, matterId: string, affected?: Set<string>) {
  if (!db.isTransaction) throw new Error('need_owner_transaction')
  const { rows } = await sql<Key>`select owner_id, domain_id, purpose_id from memory_head
    where owner_id=${owner_id} order by domain_id, purpose_id for update`.execute(db)
  const removed: string[] = []
  const local = (row: { scope: { matterId: string } }) => row.scope.matterId === matterId
  for (const key of rows) {
    const old = await load(db, key)
    const next = structuredClone(old)
    const facts = closure(old.facts, new Set(old.facts.filter(local).map(f => f.rootId)))
    const ids = new Set(facts.map(f => f.id))
    const series = new Set(old.decisions.filter(d => local(d) || d.factIds.some(id => ids.has(id))).map(d => d.id))
    const copies = old.decisions.filter(d => series.has(d.id))
    const decisions = copies.map(({ id,revision }) => ({ id,revision }))
    for (const entry of [...facts,...copies]) if (!local(entry)) affected?.add(entry.scope.matterId)
    next.grants = next.grants.filter(g => !local(g))
    next.outbox = next.outbox.filter(e => !local(e))
    next.erasures = next.erasures.filter(e => !local(e))
    if (!ids.size && !decisions.length && next.grants.length === old.grants.length &&
        next.outbox.length === old.outbox.length && next.erasures.length === old.erasures.length) continue
    next.facts = next.facts.filter(f => !ids.has(f.id))
    next.decisions = next.decisions.filter(d => !series.has(d.id))
    next.version++
    next.tick++
    withdraw(next.profiles, {
      eventId: '', owner: owner_id, domain: key.domain_id, purpose: key.purpose_id,
      scope: { matterId, topic: 1 }, reason: 'delete', consentVersion: next.version, targets: [],
      factIds: [...ids], decisions,
    })
    for (const p of next.profiles) if (p.pending && local(p.pending)) p.pending = null
    await persist(db, key, old, next)
    removed.push(...ids)
  }
  return removed
}

// Re-apply opaque item deletions to an older backup under its visitor lock.
// Shared copies can be withdrawn without deleting the visitor's original fact.
export async function replayMemoryDeletion(db:Db,owner_id:string,matterId:string,topic:number,
  kind:'fact'|'sharing'|'archive',matches:(id:string)=>boolean) {
  if (!db.isTransaction) throw new Error('need_owner_transaction')
  const {rows}=await sql<Key>`select owner_id,domain_id,purpose_id from memory_head
    where owner_id=${owner_id} order by domain_id,purpose_id for update`.execute(db)
  const removed:string[]=[]
  for (const key of rows) {
    const old=await load(db,key)
    const local=(row:{scope:{matterId:string,topic:number},id:string}) =>
      row.scope.matterId===matterId && row.scope.topic===topic && matches(row.id)
    const facts=kind==='archive'?[]:closure(old.facts,new Set(old.facts.filter(local).map(f=>f.rootId)))
    const ids=new Set(facts.map(f=>f.id))
    const linked=new Set(old.decisions.filter(d=>kind==='archive' && local(d) || d.factIds.some(id=>ids.has(id))).map(d=>d.id))
    if (!ids.size && !linked.size) continue
    const decisions=old.decisions.filter(d=>linked.has(d.id)).map(({id,revision})=>({id,revision}))
    const next=structuredClone(old)
    if (kind==='sharing') {
      for (const f of next.facts) if (ids.has(f.id)) f.shared=false
    } else next.facts=next.facts.filter(f=>!ids.has(f.id))
    next.decisions=next.decisions.filter(d=>!linked.has(d.id))
    next.version++
    next.tick++
    withdraw(next.profiles,{eventId:'',owner:owner_id,domain:key.domain_id,purpose:key.purpose_id,
      scope:{matterId,topic},reason:'delete',consentVersion:next.version,targets:[],factIds:[...ids],decisions})
    await persist(db,key,old,next)
    removed.push(...ids)
  }
  return removed
}
