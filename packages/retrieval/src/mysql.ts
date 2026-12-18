import { randomUUID } from 'node:crypto'
import { permittedAt, VectorCache, type CacheOptions, type CacheRow } from './ann/cache.ts'
import { sql, type Transaction } from 'kysely'
import type { Db, Database } from '@prism/db'
import { CHUNK_VERSION, prepare, type Indexed } from './chunk.ts'
import { byRank } from './rank.ts'
import { checkQuote, search } from './search.ts'
import { asBlob, bind, dot, field, fromBlob, sha256, space, tieKey, time, uint, validate } from './types.ts'
import type { Encoder, Fresh, Hit, Material, QueryOptions, Ranked, Reader, Scope, Snapshot, Source } from './types.ts'

function identity(s: Scope) {
  return sql`s.scope_id = ${space(s)} and s.owner_id = ${s.owner} and s.matter_id = ${s.matter}
    and s.topic = ${s.topic} and s.purpose = ${s.purpose} and s.grant_version = ${s.grant}`
}

const current = sql`from retrieval_scope s
  join retrieval_head h on h.scope_id = s.scope_id and h.grant_version = s.grant_version
  join retrieval_source d on d.scope_id = h.scope_id and d.source_id = h.source_id
    and d.source_version = h.source_version`
const live = sql`h.revoked_at is null and h.deleted_at is null`

// Shared by lexical recall, vector scan, pre-rerank fetch, final fetch and later citation checks.
// Limit after the joins and predicates. Never use a caller-supplied list as the authority.
function visible(s: Scope, index: string, at: number) {
  time(at)
  return sql`${current}
    join retrieval_chunk c on c.scope_id = d.scope_id and c.index_id = s.index_id
      and c.source_id = d.source_id and c.source_version = d.source_version
      and c.content_hash = d.content_hash and c.grant_version = s.grant_version
      and c.chunk_version = s.chunk_version and c.vector_version = s.vector_version
    where ${identity(s)} and s.index_id = ${index} and ${live}
      and d.valid_from <= ${at} and (d.valid_to is null or d.valid_to > ${at})`
}

// Internal statement shared with the manual EXPLAIN probe. Both plans enforce identical visibility.
export function permittedRows(s: Scope, index: string, at: number, sourceFirst: boolean) {
  return sql<{ id: string, source: string, start: number }>`
    select ${sourceFirst ? sql`straight_join` : sql``} c.chunk_id as id, c.source_id as source, c.start_offset as start
    ${visible(s, index, at)} order by c.source_id, c.start_offset`
}

async function snapshot(db: Db, s: Scope, lock = false) {
  const { rows } = await sql<Snapshot>`select s.index_id as ${sql.id('index')},
    s.chunk_version as chunkVersion, s.vector_version as vectorVersion, s.revision
    from retrieval_scope s where ${identity(s)} ${lock ? sql`for update` : sql``}`.execute(db)
  return rows[0] ?? null
}

async function insertChunks(tx: Transaction<Database>, s: Scope, chunks: Indexed[]) {
  for (let i = 0; i < chunks.length; i += 64) {
    const values = chunks.slice(i, i + 64).map(c => sql`(
      ${c.key}, ${space(s)}, ${c.id}, ${c.version}, ${c.index}, ${c.hash}, ${s.grant},
      ${c.start}, ${c.end}, ${c.chunkVersion}, ${c.vectorVersion}, ${c.body},
      ${JSON.stringify(c.anchors)}, ${asBlob(c.vector)})`)
    await sql`insert into retrieval_chunk (chunk_id, scope_id, source_id, source_version,
      index_id, content_hash, grant_version, start_offset, end_offset, chunk_version,
      vector_version, body, anchors, embedding) values ${sql.join(values)}`.execute(tx)
  }
}

function assertEncoder(snap: Snapshot, encoder: Encoder) {
  if (snap.vectorVersion !== encoder.version) throw new Error('encoder_mismatch')
}

export function mysqlRetrieval(db: Db, encoder: Encoder, clock = Date.now, options?: CacheOptions) {
  if (db.isTransaction) throw new Error('requires_fresh_reads')
  const cache = options ? new VectorCache(options) : undefined
  let maintenance: Promise<'ready' | 'conflict' | 'failed'> | undefined
  let maintenanceStatus: 'idle' | 'ready' | 'conflict' | 'failed' = 'idle'
  let builders = 0
  async function rebuildCache(scope: Scope, progress?: (count: number) => void | Promise<void>) {
    // A cold search must not start a second graph while an explicit prewarm is in flight.
    builders++
    try { return await loadCache(scope, progress) } finally { builders-- }
  }
  async function loadCache(scope: Scope, progress?: (count: number) => void | Promise<void>) {
    const s = bind(scope), snap = await snapshot(db, s)
    if (!cache) throw Error('cache_disabled')
    if (!snap) throw Error('grant_mismatch')
    assertEncoder(snap, encoder)
    const at = time(clock())
    return cache.replace(s, snap, encoder.dimensions, at, async () => {
      const { rows } = await sql<CacheRow>`select c.chunk_id as ${sql.id('key')}, c.source_id as source, c.embedding,
        c.start_offset as start, d.valid_to as untilMs
        ${visible(s, snap.index, at)} order by c.source_id, c.start_offset`.execute(db)
      if (cache.options.eligibility !== 'revision') return { rows, nextStart: null }
      const { rows: [future] } = await sql<{ nextStart: number | null }>`select min(d.valid_from) as nextStart
        ${current} where ${identity(s)} and ${live} and d.valid_from > ${at}`.execute(db)
      return { rows, nextStart: future.nextStart }
    }, () => snapshot(db, s), progress)
  }

  async function exact(s: Scope, snap: Snapshot, query: Float32Array, keys?: string[]) {
    if (keys && !keys.length) return []
    const { rows } = await sql<{ id: string, source: string, start: number, embedding: Buffer }>`
      select c.chunk_id as id, c.source_id as source, c.start_offset as start, c.embedding
      ${visible(s, snap.index, clock())}
      ${keys ? sql`and c.chunk_id in (${sql.join(keys)})` : sql``}`.execute(db)
    return rows.map(r => ({
      key: r.id, tie: tieKey(r.source, r.start), score: dot(fromBlob(r.embedding, encoder.dimensions), query),
    })).sort(byRank).slice(0, 20)
  }

  // A cold or ageing graph must not stall the current request for a full rebuild.
  // Coalesce automatic builds. During a build, read the last safe snapshot or scan MySQL.
  function refreshInBackground(s: Scope) {
    if (maintenance || builders) return
    maintenance = rebuildCache(s).then(
      () => 'ready' as const,
      (error: unknown) => error instanceof Error &&
        ['cache_rebuild_conflict', 'grant_mismatch', 'encoder_mismatch'].includes(error.message)
        ? 'conflict' as const : 'failed' as const,
    ).then(status => {
      maintenance = undefined
      maintenanceStatus = status
      return status
    })
  }

  const reader: Reader = {
    snapshot: s => snapshot(db, s),
    async keywords(s, snap, query) {
      const match = sql`match(c.body) against (${query} in natural language mode)`
      const { rows } = await sql<Ranked & { source: string, start: number }>`
        select c.chunk_id as ${sql.id('key')}, ${match} as score, c.source_id as source, c.start_offset as start
        ${visible(s, snap.index, clock())} and ${match} > 0
        order by score desc, c.source_id, c.start_offset limit 20`.execute(db)
      return rows.map(r => ({ key: r.key, score: r.score, tie: tieKey(r.source, r.start) }))
    },
    async nearest(s, snap, query) {
      if (!cache) return exact(s, snap, query)
      const state = cache.read(s, snap)
      if (!state || cache.due(clock())) refreshInBackground(s)
      if (!state) return exact(s, snap, query)
      let eligibility: ReturnType<typeof permittedAt>
      if (state.intervals) {
        // The encoder may have awaited for a long time. Pin a new authority read here.
        const fresh = await snapshot(db, s)
        if (!fresh || fresh.index !== snap.index) return []
        eligibility = permittedAt(state, fresh, clock())
      }
      if (!eligibility) {
        // For a stale snapshot, apply the source interval before touching large chunk
        // rows. Otherwise MySQL may read every vector page even at 0.1% retention.
        const stale = state.revision !== snap.revision || state.intervals !== undefined
        const { rows } = await permittedRows(s, snap.index, clock(), stale).execute(db)
        const ids = new Uint32Array(rows.length), ties: string[] = []
        for (const [i, r] of rows.entries()) {
          const id = state.ids.get(r.id)
          // Newly eligible or changed material must not disappear behind an old cache.
          if (id === undefined || state.ann.tombstones[id]) return exact(s, snap, query)
          ids[i] = id
          ties[id] = tieKey(r.source, r.start)
        }
        eligibility = { ids, ties }
      }
      const { ids, ties } = eligibility
      const short = state.ann.shortlist(query, ids, 20, cache.options)
      if (state.ann.format !== 'float32') {
        if (short.method === 'exact' && cache.options.strategy !== 'exact') return exact(s, snap, query)
        return exact(s, snap, query, short.rows.map(r => state.keys[r.id]))
      }
      return short.rows.map(r => ({ key: state.keys[r.id], score: r.score, tie: ties[r.id] }))
    },
    async resolve(s, index, keys) {
      if (!keys.length) return []
      const { rows } = await sql<Fresh>`select c.chunk_id as ${sql.id('key')}, d.source_id as id,
        d.source_version as version, d.content_hash as hash, c.index_id as ${sql.id('index')},
        c.start_offset as start, c.end_offset as ${sql.id('end')}, d.original_text as original,
        c.chunk_version as chunkVersion, c.vector_version as vectorVersion
        ${visible(s, index, clock())} and c.chunk_id in (${sql.join(keys)})`.execute(db)
      return rows
    },
  }

  async function create(scope: Scope, authorize?: (tx:Db) => Promise<void>) {
    const s = bind(scope)
    async function apply(tx:Db) {
      await authorize?.(tx)
      await sql`insert into retrieval_scope (scope_id, owner_id, matter_id, topic, purpose, grant_version,
        index_id, chunk_version, vector_version, revision)
        values (${space(s)}, ${s.owner}, ${s.matter}, ${s.topic}, ${s.purpose}, ${s.grant}, ${randomUUID()},
          ${CHUNK_VERSION}, ${field(encoder.version)}, 1)
        on duplicate key update scope_id = scope_id`.execute(tx)
      const snap = await snapshot(tx, s)
      if (!snap) throw new Error('grant_mismatch')
      assertEncoder(snap, encoder)
      return snap
    }
    return authorize ? db.transaction().execute(apply) : apply(db)
  }

  async function put(scope: Scope, input: Material, authorize?: (tx:Db) => Promise<void>) {
    const src = { ...input }, s = bind(scope)
    if (src.kind !== 'material') throw new Error('non_persistent_source')
    validate(src)
    const snap = await snapshot(db, s)
    if (!snap) throw new Error('grant_mismatch')
    assertEncoder(snap, encoder)
    const parts = await prepare(src, encoder, snap.index, snap.chunkVersion)
    await db.transaction().execute(async tx => {
      await authorize?.(tx)
      const now = await snapshot(tx, s, true)
      if (!now || now.index !== snap.index) throw new Error('stale_index')
      const { rows: blocked } = await sql`select 1 from retrieval_denial
        where scope_id = ${space(s)} and source_id = ${src.id} and
          (deleted_at is not null or grant_version >= ${s.grant}) for update`.execute(tx)
      if (blocked.length) throw new Error('source_unavailable')
      const { rows: [head] } = await sql<{
        version: number, grantVersion: number, revoked: number | null, deleted: number | null,
      }>`select source_version as version, grant_version as grantVersion, revoked_at as revoked, deleted_at as deleted
        from retrieval_head where scope_id = ${space(s)} and source_id = ${src.id} for update`.execute(tx)
      if (head && (head.deleted !== null || (head.grantVersion === s.grant && head.revoked !== null))) {
        throw new Error('source_unavailable')
      }
      if (head && head.version >= src.version) throw new Error('stale_version')
      await sql`insert into retrieval_source (scope_id, source_id, source_version, content_hash, original_text,
        valid_from, valid_to, recorded_at) values (${space(s)}, ${src.id}, ${src.version}, ${sha256(src.text)},
          ${src.text}, ${src.validFrom}, ${src.validTo}, ${src.recordedAt})`.execute(tx)
      await insertChunks(tx, s, parts)
      await sql`insert into retrieval_head (scope_id, source_id, source_version, grant_version)
        values (${space(s)}, ${src.id}, ${src.version}, ${s.grant})
        on duplicate key update source_version = ${src.version}, grant_version = ${s.grant}, revoked_at = null`.execute(tx)
      await sql`update retrieval_scope set revision = revision + 1 where scope_id = ${space(s)}`.execute(tx)
    })
    cache?.invalidate(snap.index, src.id)
  }

  async function invalidate(scope: Scope, id: string, reason: 'revoke' | 'delete',
    change?: { authorize(tx:Db):Promise<void>, nextGrant:number, beforeCommit?(tx:Db):Promise<void> }) {
    const s = bind(scope)
    field(id)
    if (reason !== 'delete' && reason !== 'revoke') throw new Error('invalid_reason')
    const column = sql.id(reason === 'delete' ? 'deleted_at' : 'revoked_at')
    const index = await db.transaction().execute(async tx => {
      await change?.authorize(tx)
      const active = await snapshot(tx, s, true)
      if (!active && change) throw new Error('grant_mismatch')
      if (!active) return false
      const at = time(clock())
      const target = sql`scope_id = ${space(s)} and source_id = ${id}`
      const where = reason === 'delete' ? target : sql`${target} and grant_version = ${s.grant}`
      const { rows: head } = await sql`select 1 from retrieval_head where ${where} for update`.execute(tx)
      if (!head.length && change) throw new Error('source_unavailable')
      if (head.length) {
        const { numAffectedRows } = await sql`update retrieval_head set ${column} = ${at}
          where ${where} and ${column} is null`.execute(tx)
        if (!numAffectedRows && change) throw new Error('source_unavailable')
        if (!numAffectedRows) return false
      } else {
        const { rows: prior } = await sql`select 1 from retrieval_denial
          where ${where} and ${column} is not null for update`.execute(tx)
        if (prior.length) return false
        await sql`insert into retrieval_denial (scope_id, source_id, grant_version, ${column})
          values (${space(s)}, ${id}, ${s.grant}, ${at})
          on duplicate key update grant_version = ${s.grant}, ${column} = ${at}`.execute(tx)
      }
      if (reason === 'delete') {
        await sql`delete from retrieval_chunk where ${target}`.execute(tx)
        await sql`delete from retrieval_source where ${target}`.execute(tx)
      }
      if (change) {
        // 单条撤销只迁移当前仍获准的材料。旧授权从此不能再读，旧墓碑也不得复活。
        const next = uint(change.nextGrant,s.grant+1)
        await sql`update retrieval_chunk c join retrieval_head h using(scope_id,source_id,source_version)
          set c.grant_version=${next} where c.scope_id=${space(s)} and c.index_id=${active.index} and
          c.grant_version=${s.grant} and h.grant_version=${s.grant} and ${live}`.execute(tx)
        await sql`update retrieval_head h set grant_version=${next} where h.scope_id=${space(s)}
          and h.grant_version=${s.grant} and ${live}`.execute(tx)
        await sql`update retrieval_scope s set grant_version=${next} where ${identity(s)}`.execute(tx)
      }
      await sql`update retrieval_scope set revision = revision + 1 where scope_id = ${space(s)}`.execute(tx)
      await change?.beforeCommit?.(tx)
      return active.index
    })
    if (index) cache?.invalidate(index, id)
    return Boolean(index)
  }

  async function rotateGrant(scope: Scope, next: number) {
    const s = bind(scope)
    uint(next, s.grant + 1)
    const before = cache && await snapshot(db, s)
    const { numAffectedRows } = await sql`update retrieval_scope s set grant_version = ${next},
      revision = revision + 1, index_id = ${randomUUID()} where ${identity(s)}`.execute(db)
    if (!numAffectedRows) throw new Error('grant_mismatch')
    if (before) cache?.invalidate(before.index)
  }

  async function rebuild(scope: Scope, next: Encoder, chunkVersion = CHUNK_VERSION) {
    const s = bind(scope), index = randomUUID()
    field(chunkVersion)
    field(next.version)
    const base = await snapshot(db, s)
    if (!base) throw new Error('grant_mismatch')
    const { rows: sources } = await sql<Source & { hash: string }>`select d.source_id as id,
      d.source_version as version, d.original_text as text, d.content_hash as hash, d.valid_from as validFrom,
      d.valid_to as validTo, d.recorded_at as recordedAt
      ${current} where ${identity(s)} and ${live} order by d.source_id`.execute(db)
    // Build off the active path. Every staged row is invisible until the one pointer swap.
    try {
      for (const src of sources) {
        if (sha256(src.text) !== src.hash) throw new Error('corrupt_original')
        const parts = await prepare(src, next, index, chunkVersion)
        await db.transaction().execute(async tx => {
          const now = await snapshot(tx, s, true)
          if (!now || now.index !== base.index || now.revision !== base.revision) {
            throw new Error('rebuild_conflict')
          }
          await insertChunks(tx, s, parts)
        })
      }
      const { numAffectedRows } = await sql`update retrieval_scope s set index_id = ${index},
        chunk_version = ${chunkVersion}, vector_version = ${next.version}, revision = revision + 1
        where ${identity(s)} and s.index_id = ${base.index} and s.revision = ${base.revision}`.execute(db)
      if (!numAffectedRows) throw new Error('rebuild_conflict')
    } catch (error) {
      // An ambiguous commit must never clean up whichever generation is now authoritative.
      await discardInactive(db, s, index)
      throw error
    }
    cache?.invalidate(base.index)
    await discardInactive(db, s, base.index)
    return index
  }

  return {
    create, put, invalidate, rotateGrant, rebuild, rebuildCache,
    settleCache: async () => maintenance ?? maintenanceStatus,
    search: (s: Scope, q: string, opts?: QueryOptions) => search(reader, s, encoder, q, opts),
    quote: (s: Scope, hit: Hit, q: string) => checkQuote(reader, s, hit, q),
  }
}

async function discardInactive(db: Db, s: Scope, index: string) {
  await sql`delete c from retrieval_chunk c join retrieval_scope s on c.scope_id = s.scope_id
    where s.scope_id = ${space(s)} and c.index_id = ${index} and c.index_id <> s.index_id`.execute(db)
}
