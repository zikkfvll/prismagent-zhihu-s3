import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import type { ContextRow, ResolvedSource, Scope } from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import { checkGate, isolation, DataError, type Db } from '@prism/db'
import { fakeEncoder, mysqlRetrieval, withTemporaryIndex, type Hit, type Transient } from '@prism/retrieval'
import { purpose } from './memory.ts'
import { decodeMaterialInput } from './material-file.ts'

// 联网搜索来源的出处。只随本次响应交付，不进 MySQL，不进历史。
export interface Provenance {
  id:string, title:string, url:string, site:string, siteName:string|null, provider:string, platform:'web'|'zhihu',
  publishedAt:number|null, fetchedAt:number, expiresAt:number, query:string,
}
export type Original = Pick<Transient,'kind'|'id'|'version'|'text'> & {meta?:Provenance}
export type MaterialCommand = {kind:'material_add',requestId:string,text?:string,filename?:string,contentBase64?:string} |
  {kind:'material_revoke'|'material_delete',id:string}
const hash = (text:string) => createHash('sha256').update(text).digest('hex')
const day=86_400_000
const lifetime=7*day
type ScopeFilter=Pick<Scope,'userId'|'matterId'> & Partial<Pick<Scope,'topicRevision'>>
const identity = (s:ScopeFilter) => sql`s.owner_id=${s.userId} and s.matter_id=${s.matterId}
  and s.purpose=${purpose} ${s.topicRevision===undefined?sql``:sql`and s.topic=${s.topicRevision}`}`
function current(s:ScopeFilter,isolated:boolean) {
  const now=Date.now()
  return sql`from retrieval_scope s join retrieval_head h using(scope_id,grant_version)
    join retrieval_source d using(scope_id,source_id,source_version) where ${identity(s)} and h.deleted_at is null
    and h.revoked_at is null and d.valid_from <= ${now} and (d.valid_to is null or d.valid_to > ${now})
    ${isolated?sql`and d.recorded_at>${now-lifetime}`:sql``}`
}
async function bind(db:Db,s:Scope) {
  const {rows:[grant]} = await sql<{version:number}>`select s.grant_version version from retrieval_scope s
    where ${identity(s)}`.execute(db)
  return {owner:s.userId,matter:s.matterId,topic:s.topicRevision,purpose,grant:grant?.version ?? 1}
}
export async function listMaterials(db:Db, scope:Scope) {
  return (await sql<{id:string,version:number}>`select d.source_id id,d.source_version version ${current(scope,!!isolation(db))}
    order by d.recorded_at,d.source_id`.execute(db)).rows
}
// 已撤权记录只给本人清理入口，不加载正文、检索片段或旧向量。
export async function revokedMaterials(db:Db,scope:Scope) {
  return (await sql<{id:string,version:number}>`select h.source_id id,h.source_version version
    from retrieval_scope s join retrieval_head h using(scope_id) where ${identity(scope)}
      and h.revoked_at is not null and h.deleted_at is null order by h.source_id`.execute(db)).rows
}
// Snapshot, export and per-hit verification share the same time, grant and
// content-integrity rules. An export covers all authorized topics at once.
async function originals(db:Db,scope:ScopeFilter,match?:{id:string,version:number}) {
  const {rows}=await sql<{topic:number,id:string,version:number,text:string,proof:string}>`
    select s.topic,d.source_id id,d.source_version version,d.original_text text,d.content_hash proof
    ${current(scope,!match || !!isolation(db))}
    ${match?sql`and d.source_id=${match.id} and d.source_version=${match.version}`:sql``}
    order by s.topic,d.recorded_at,d.source_id`.execute(db)
  return rows.filter(r=>hash(r.text)===r.proof).map(({topic,id,version,text})=>({topic,id,version,text}))
}
export async function readMaterial(db:Db,scope:Scope,id:string,version:number):Promise<string|null> {
  return (await originals(db,scope,{id,version}))[0]?.text ?? null
}
export function exportMaterials(db:Db,userId:string,matterId:string) {
  return originals(db,{userId,matterId})
}

// 事务外分块。写入前与本人授权、事项版本和幂等回执共用同一短事务。
export async function materialCommand(db:Db,scope:Scope,c:MaterialCommand,authorize:(tx:Db)=>Promise<void>) {
  const s = await bind(db,scope), retrieval = mysqlRetrieval(db,fakeEncoder())
  if (c.kind === 'material_add') {
    const decoded = decodeMaterialInput(c)
    const gate = isolation(db)
    await retrieval.create(s,gate ? async tx=>{
      await tx.selectFrom('principal').select('owner_id').where('owner_id','=',scope.userId).forUpdate().executeTakeFirstOrThrow()
      checkGate(gate,scope.userId,scope.matterId,true)
    } : undefined)
    const recordedAt = Date.now()
    const validTo = gate ? recordedAt + lifetime : null
    await retrieval.put(s,{kind:'material',id:c.requestId,version:1,text:decoded.text,validFrom:0,validTo,recordedAt},authorize)
    return decoded.filename
      ? {id:c.requestId,version:1,filename:decoded.filename,encoding:decoded.encoding,bytes:decoded.bytes,chars:decoded.text.length}
      : {id:c.requestId,version:1}
  }
  if (c.kind !== 'material_delete' && c.kind !== 'material_revoke') throw new DataError('invalid')
  const gate = isolation(db)
  await retrieval.invalidate(s,c.id,c.kind === 'material_delete' ? 'delete' : 'revoke',{
    authorize,nextGrant:s.grant+1,
    async beforeCommit(tx) {
      if (!gate) return
      checkGate(gate,scope.userId,scope.matterId,true)
      if (c.kind==='material_delete') await gate.remember?.(tx,scope.userId,scope.matterId,scope.topicRevision,'source',c.id)
    },
  })
  return {id:c.id}
}

export interface Materials {
  count:number
  rows:ContextRow[]
  searchMaterials(query:string):Promise<{hits:{ref:string,kind:string,excerpt:string,start:number,end:number,score:number}[],rerank:'off'}>
  verify(tx:Db,sources:ResolvedSource[]):Promise<boolean>
}
export async function withMaterials<T>(db:Db,scope:Scope,signal:AbortSignal,originals:Original[],run:(m:Materials)=>Promise<T>) {
  const s = await bind(db,scope), encoder = fakeEncoder(), index = mysqlRetrieval(db,encoder)
  const listed = await listMaterials(db,scope)
  return withTemporaryIndex(s,encoder,() => signal.aborted ? null : s,async temp => {
    const rows:ContextRow[] = [], held = new Map<string,{hit:Hit,temporary:boolean}>()
    let closed = false
    const ensure = () => { if (closed || signal.aborted) throw new Error('stale_authority') }
    try {
      if (originals.length > 10) throw new DataError('invalid')
      for (const original of originals) {
        if (original.text.length > 100_000) throw new DataError('invalid')
        const {meta:_,...source} = original
        await temp.put({...source,validFrom:0,validTo:null,recordedAt:Date.now()})
      }
      const m:Materials = {
        count:listed.length + originals.length, rows,
        async searchMaterials(query) {
          ensure()
          const opts = {mode:'keyword' as const,perSource:2,limit:5}
          const [local, live] = await Promise.all([listed.length ? index.search(s,query,opts) : {hits:[] as Hit[]},
            originals.length ? temp.search(s,query,opts) : {hits:[]}])
          ensure()
          // 短备忘按换行分块，概括词可能只命中相邻条款。仅在单份本地材料命中时
          // 补齐其余短段，仍由原索引定位、逐段校验版本、哈希与唯一引文。
          if (listed.length === 1 && !originals.length && local.hits.length) {
            const {id,version} = listed[0]
            const body = await readMaterial(db,scope,id,version)
            if (body && body.length <= 256 && body.includes('\n')) {
              const more = await index.search(s,body,{...opts,perSource:5})
              ensure()
              for (const h of more.hits) if (h.id === id && h.version === version &&
                !local.hits.some(x => x.start === h.start && x.end === h.end)) local.hits.push(h)
            }
          }
          const result:Awaited<ReturnType<Materials['searchMaterials']>> = {hits:[],rerank:'off'}
          // 两套分数不可直接比较。交错取各自排序靠前的原文，保持本轮短代号不变。
          for (const i of [0,1,2,3,4]) for (const temporary of [false,true]) {
            const hit = (temporary ? live : local).hits[i]
            if (!hit || result.hits.length === 5) continue
            if (!temporary) {
              if (!listed.some(item=>item.id===hit.id && item.version===hit.version)) continue
              // Even if the index contains a legacy row with no valid_to,
              // recheck age and integrity before any text reaches a tool.
              const body=await readMaterial(db,scope,hit.id,hit.version)
              ensure()
              if (!body || hash(body)!==hit.hash || body.slice(hit.start,hit.end)!==hit.text) continue
            }
            const kind = temporary ? originals.find(o => o.id === hit.id)?.kind : 'material'
            if (!kind) continue
            const key = 'source:' + digest([kind,hit.id,hit.version,hit.start,hit.end,hit.hash])
            const position = rows.findIndex(r => r.id === key)
            const ref = 's' + (position < 0 ? rows.length+1 : position+1)
            const excerpt = Array.from(hit.text).slice(0,280).join(''), end = hit.start + excerpt.length
            const item = {ref,kind,excerpt,start:hit.start,end,score:hit.score}
            const wire = JSON.stringify([...result.hits,item]).replaceAll('<','\\u003c').replaceAll('>','\\u003e')
            if (Buffer.byteLength(wire) > 1100) continue
            try { await (temporary ? temp : index).quote(s,hit,excerpt) }
            catch (e) { if (e instanceof Error && e.message === 'quote_ambiguous') continue; throw e }
            ensure()
            if (position < 0) {
              held.set(key,{hit,temporary})
              const evidence:ResolvedSource = {kind:temporary ? 'temporary' : 'source',id:key,originId:hit.id,version:hit.version,
                start:hit.start,end,quote:excerpt,hash:hit.hash}
              rows.push({scope,id:key,kind:'source',allowed:true,purpose,text:excerpt,version:hit.version,evidence,fromSearch:true})
            }
            result.hits.push(item)
          }
          return result
        },
        async verify(tx,sources) {
          ensure()
          for (const e of sources) {
            const stored = held.get(e.id)
            if (!stored || digest(rows.find(r => r.id === e.id)?.evidence ?? null) !== digest(e)) return false
            if (stored.temporary) await temp.quote(s,stored.hit,e.quote)
            else {
              const text = await readMaterial(tx,scope,stored.hit.id,e.version)
              if (!text || hash(text) !== e.hash || text.slice(e.start,e.end) !== e.quote) return false
            }
          }
          ensure()
          return true
        },
      }
      return await run(m)
    } finally { closed = true; held.clear(); rows.length = 0 }
  })
}
