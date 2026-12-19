import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import type { Db } from './index.ts'
import { up } from '../migrations/search_001.ts'
import { up as upSources } from '../migrations/t4b_search_sources.ts'
import { up as upMaterialMeta } from '../migrations/t4b_material_meta.ts'

export async function migrateSearch(db: Db) {
  await up(db as never)
  await upSources(db as never)
  await upMaterialMeta(db as never)
}

export type SearchState = 'running' | 'done' | 'empty' | 'cancelled' | 'revoked' | 'failed'
export type AttemptState = 'reserved' | 'settled' | 'pending' | 'empty' | 'failed' | 'skipped'
export interface SearchRequest {
  ownerId: string, requestId: string, matterId: string, topic: number, permissionRunId: string, grantVersion: number,
  carrierRunId: string | null, funding: 'team' | 'personal', state: SearchState, reason: string | null,
  queriesDigest: string, queryCount: number, worstMicros: number, paidMicros: number, pendingMicros: number,
  sourceCount: number, createdAt: number, updatedAt: number,
}
export interface SearchAttempt {
  seq: number, provider: string, platform: 'web' | 'zhihu', queryDigest: string, stepNo: number, state: AttemptState,
  heldMicros: number, paidMicros: number, resultCount: number, error: string | null,
}
export interface SearchSourceMeta {
  id: string, title: string, url: string, site: string, siteName: string | null, provider: string,
  platform: 'web' | 'zhihu', publishedAt: number | null, fetchedAt: number, expiresAt: number, query: string,
}
export interface SearchAnswerRecord {
  runId: string
  text: string
  cited: { ref: string, sourceId: string }[]
  question?: string
}
export interface OpenInput {
  ownerId: string, requestId: string, matterId: string, topic: number, permissionRunId: string, grantVersion: number,
  funding: 'team' | 'personal', queries: readonly string[], platforms: readonly string[], now?: number,
}
type Row = Record<string, unknown>
const num = (v: unknown) => Number(v)
const request = (r: Row): SearchRequest => ({
  ownerId: r.owner_id as string, requestId: r.request_id as string, matterId: r.matter_id as string, topic: num(r.topic),
  permissionRunId: r.permission_run_id as string, grantVersion: num(r.grant_version),
  carrierRunId: (r.carrier_run_id as string | null) ?? null, funding: r.funding as 'team' | 'personal',
  state: r.state as SearchState, reason: (r.reason as string | null) ?? null, queriesDigest: r.queries_digest as string,
  queryCount: num(r.query_count), worstMicros: num(r.worst_micros), paidMicros: num(r.paid_micros),
  pendingMicros: num(r.pending_micros), sourceCount: num(r.source_count), createdAt: num(r.created_at), updatedAt: num(r.updated_at),
})
export const queryDigest = (q: string) => createHash('sha256').update(q.normalize('NFC')).digest('hex')
export const requestDigest = (i: Pick<OpenInput, 'matterId' | 'topic' | 'permissionRunId' | 'queries' | 'platforms'>) =>
  createHash('sha256').update(JSON.stringify([i.matterId, i.topic, i.permissionRunId, [...i.queries], [...i.platforms].sort()])).digest('hex')

// 一次批准一个请求号（幂等键）。相同请求号再来只回读，不再外发；参数不同视为冲突。
export function searchLedger(db: Db) {
  async function get(ownerId: string, requestId: string) {
    const { rows } = await sql<Row>`select * from search_request where owner_id=${ownerId} and request_id=${requestId}`.execute(db)
    return rows[0] ? request(rows[0]) : undefined
  }
  async function interrupted(owner: string, id: string, now: number) {
    await sql`update search_attempt set state='pending', updated_at=${now}
      where owner_id=${owner} and request_id=${id} and state='reserved'`.execute(db)
    const { rows: [sum] } = await sql<Row>`select coalesce(sum(case when state='pending' then held_micros else 0 end),0) pending,
      coalesce(sum(paid_micros),0) paid from search_attempt where owner_id=${owner} and request_id=${id}`.execute(db)
    await sql`update search_request set state='failed', reason='interrupted', paid_micros=${num(sum.paid)},
      pending_micros=${num(sum.pending)}, updated_at=${now} where owner_id=${owner} and request_id=${id} and state='running'`.execute(db)
  }
  return {
    get,
    async open(input: OpenInput) {
      const now = input.now ?? Date.now(), digest = requestDigest(input)
      const res = await sql`insert ignore into search_request (owner_id,request_id,matter_id,topic,permission_run_id,grant_version,
        funding,state,queries_digest,query_count,worst_micros,paid_micros,pending_micros,source_count,created_at,updated_at)
        values (${input.ownerId},${input.requestId},${input.matterId},${input.topic},${input.permissionRunId},${input.grantVersion},
        ${input.funding},'running',${digest},${input.queries.length},0,0,0,0,${now},${now})`.execute(db)
      const row = await get(input.ownerId, input.requestId)
      if (!row) throw new Error('not_found')
      if (!res.numAffectedRows && (row.queriesDigest !== digest || row.matterId !== input.matterId || row.topic !== input.topic)) {
        throw new Error('conflict')
      }
      return { row, created: !!res.numAffectedRows }
    },
    async carrier(ownerId: string, requestId: string, runId: string, worstMicros: number, now = Date.now()) {
      await sql`update search_request set carrier_run_id=${runId}, worst_micros=${worstMicros}, updated_at=${now}
        where owner_id=${ownerId} and request_id=${requestId} and state='running'`.execute(db)
    },
    // 外发前先写 reserved，返回后改写。重复写同一序号只会更新，不会多出一笔。
    async attempt(ownerId: string, requestId: string, a: Omit<SearchAttempt, 'error'> & { error?: string | null }, now = Date.now()) {
      await sql`insert into search_attempt (owner_id,request_id,seq,provider,platform,query_digest,step_no,state,held_micros,paid_micros,
        result_count,error,created_at,updated_at) values (${ownerId},${requestId},${a.seq},${a.provider},${a.platform},${a.queryDigest},
        ${a.stepNo},${a.state},${a.heldMicros},${a.paidMicros},${a.resultCount},${a.error ?? null},${now},${now})
        on duplicate key update state=values(state),held_micros=values(held_micros),paid_micros=values(paid_micros),
        result_count=values(result_count),error=values(error),updated_at=values(updated_at)`.execute(db)
    },
    async attempts(ownerId: string, requestId: string): Promise<SearchAttempt[]> {
      const { rows } = await sql<Row>`select * from search_attempt where owner_id=${ownerId} and request_id=${requestId} order by seq`.execute(db)
      return rows.map(r => ({
        seq: num(r.seq), provider: r.provider as string, platform: r.platform as 'web' | 'zhihu', queryDigest: r.query_digest as string,
        stepNo: num(r.step_no), state: r.state as AttemptState, heldMicros: num(r.held_micros), paidMicros: num(r.paid_micros),
        resultCount: num(r.result_count), error: (r.error as string | null) ?? null,
      }))
    },
    // 只能从 running 收尾一次，之后的收尾和取消都不生效。
    async close(ownerId: string, requestId: string, state: Exclude<SearchState, 'running'>,
      totals: { reason?: string, paidMicros: number, pendingMicros: number, sourceCount: number }, now = Date.now()) {
      const res = await sql`update search_request set state=${state}, reason=${totals.reason ?? null}, paid_micros=${totals.paidMicros},
        pending_micros=${totals.pendingMicros}, source_count=${totals.sourceCount}, updated_at=${now}
        where owner_id=${ownerId} and request_id=${requestId} and state='running'`.execute(db)
      return !!res.numAffectedRows
    },
    async revokeRunning(ownerId: string, matterId: string, topic: number, now = Date.now()) {
      const res = await sql`update search_request set state='revoked', reason='revoked', updated_at=${now}
        where owner_id=${ownerId} and matter_id=${matterId} and topic=${topic} and state='running'`.execute(db)
      return Number(res.numAffectedRows ?? 0)
    },
    async recent(ownerId: string, sinceMs: number) {
      const { rows } = await sql<{ n: number }>`select count(*) n from search_request where owner_id=${ownerId} and created_at>=${sinceMs}`.execute(db)
      return num(rows[0].n)
    },
    // 重启或超时后认领在途请求：外发过但没有结果的逐次记录转待核，请求记为中断。不重发。
    async interrupt(olderThanMs: number, now = Date.now()) {
      const { rows } = await sql<Row>`select owner_id,request_id from search_request where state='running' and updated_at<${olderThanMs}`.execute(db)
      for (const r of rows) await interrupted(r.owner_id as string, r.request_id as string, now)
      return rows.length
    },
    async interruptCarrier(ownerId: string, carrierRunId: string, now = Date.now()) {
      const { rows } = await sql<Row>`select request_id from search_request where owner_id=${ownerId}
        and carrier_run_id=${carrierRunId} and state='running'`.execute(db)
      for (const r of rows) await interrupted(ownerId, r.request_id as string, now)
      return rows.length
    },
    async saveSources(ownerId: string, requestId: string, sources: readonly SearchSourceMeta[]) {
      const clip = (s: string, max: number) => Array.from(s).slice(0, max).join('')
      for (const [seq, src] of sources.entries()) {
        await sql`insert into search_source (owner_id,request_id,source_id,seq,title,url,site,site_name,provider,platform,
          published_at,fetched_at,expires_at,query) values (${ownerId},${requestId},${clip(src.id, 64)},${seq},
          ${clip(src.title, 512)},${clip(src.url, 1024)},${clip(src.site, 255)},${src.siteName ? clip(src.siteName, 255) : null},
          ${clip(src.provider, 40)},${src.platform},${src.publishedAt},${src.fetchedAt},${src.expiresAt},${clip(src.query, 200)})
          on duplicate key update seq=values(seq),title=values(title),url=values(url),site=values(site),
          site_name=values(site_name),provider=values(provider),platform=values(platform),published_at=values(published_at),
          fetched_at=values(fetched_at),expires_at=values(expires_at),query=values(query)`.execute(db)
      }
    },
    async saveAnswer(ownerId: string, requestId: string, answer: SearchAnswerRecord) {
      await sql`insert into search_answer (owner_id,request_id,run_id,answer_text,cited_source_ids,question)
        values (${ownerId},${requestId},${answer.runId},${answer.text},${JSON.stringify(answer.cited)},${answer.question ?? null})
        on duplicate key update run_id=values(run_id),answer_text=values(answer_text),
          cited_source_ids=values(cited_source_ids),question=values(question)`.execute(db)
    },
    async listByMatter(ownerId: string, matterId: string, topic: number) {
      const { rows: reqRows } = await sql<Row>`select * from search_request
        where owner_id=${ownerId} and matter_id=${matterId} and topic=${topic} order by created_at`.execute(db)
      const map = new Map<string, { row: SearchRequest, sources: SearchSourceMeta[], answer?: SearchAnswerRecord }>()
      if (!reqRows.length) return map
      for (const r of reqRows) map.set(r.request_id as string, { row: request(r), sources: [] })
      const { rows: srcRows } = await sql<Row>`select s.* from search_source s
        join search_request r on r.owner_id=s.owner_id and r.request_id=s.request_id
        where r.owner_id=${ownerId} and r.matter_id=${matterId} and r.topic=${topic}
        order by s.request_id, s.seq`.execute(db)
      for (const s of srcRows) {
        const entry = map.get(s.request_id as string)
        if (!entry) continue
        entry.sources.push({
          id: s.source_id as string,
          title: s.title as string,
          url: s.url as string,
          site: s.site as string,
          siteName: (s.site_name as string | null) ?? null,
          provider: s.provider as string,
          platform: s.platform as 'web' | 'zhihu',
          publishedAt: s.published_at === null || s.published_at === undefined ? null : num(s.published_at),
          fetchedAt: num(s.fetched_at),
          expiresAt: num(s.expires_at),
          query: s.query as string,
        })
      }
      const { rows: ansRows } = await sql<Row>`select a.* from search_answer a
        join search_request r on r.owner_id=a.owner_id and r.request_id=a.request_id
        where r.owner_id=${ownerId} and r.matter_id=${matterId} and r.topic=${topic}`.execute(db)
      for (const a of ansRows) {
        const entry = map.get(a.request_id as string)
        if (!entry) continue
        const rawCited = typeof a.cited_source_ids === 'string' ? JSON.parse(a.cited_source_ids) : a.cited_source_ids
        entry.answer = {
          runId: a.run_id as string,
          text: a.answer_text as string,
          cited: Array.isArray(rawCited) ? rawCited : [],
          ...(a.question ? { question: a.question as string } : {}),
        }
      }
      return map
    },
  }
}
