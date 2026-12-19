import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import type { ContextRow, ResolvedSource, Scope } from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import { checkGate, isolation, DataError, type Db } from '@prism/db'
import { fakeEncoder, mysqlRetrieval, withTemporaryIndex, type Hit, type Transient } from '@prism/retrieval'
import { purpose } from './memory.ts'
import { decodeMaterialInput } from './material-file.ts'

// 联网搜索来源的出处元数据（仅标题、链接、站名、平台、抓取时间、搜索词，不含网页正文/摘要）。
export interface Provenance {
  id:string, title:string, url:string, site:string, siteName:string|null, provider:string, platform:'web'|'zhihu',
  publishedAt:number|null, fetchedAt:number, expiresAt:number, query:string, revoked?:boolean,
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
export interface MaterialItem {
  id: string
  version: number
  filename?: string
  excerpt: string
  chars: number
  createdAt: number
}
function makeExcerpt(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return Array.from(clean).slice(0, 30).join('')
}
export async function listMaterials(db:Db, scope:Scope):Promise<MaterialItem[]> {
  const now = Date.now(), isolated = !!isolation(db)
  let rows: { id: string, version: number, snippet: string, chars: number, recordedAt: number, filename?: string | null }[]
  try {
    rows = (await sql<{id:string,version:number,snippet:string,chars:number,recordedAt:number,filename:string|null}>`
      select d.source_id id, d.source_version version, left(d.original_text, 90) snippet,
        char_length(d.original_text) chars, d.recorded_at recordedAt, m.filename filename
      from retrieval_scope s join retrieval_head h using(scope_id,grant_version)
      join retrieval_source d using(scope_id,source_id,source_version)
      left join material_meta m on m.owner_id=s.owner_id and m.matter_id=s.matter_id and m.topic=s.topic
        and m.source_id=d.source_id and m.source_version=d.source_version
      where ${identity(scope)} and h.deleted_at is null and h.revoked_at is null
        and d.valid_from <= ${now} and (d.valid_to is null or d.valid_to > ${now})
        ${isolated?sql`and d.recorded_at>${now-lifetime}`:sql``}
      order by d.recorded_at,d.source_id`.execute(db)).rows
  } catch (err) {
    if ((err as { code?: string })?.code !== 'ER_NO_SUCH_TABLE') throw err
    rows = (await sql<{id:string,version:number,snippet:string,chars:number,recordedAt:number}>`
      select d.source_id id, d.source_version version, left(d.original_text, 90) snippet,
        char_length(d.original_text) chars, d.recorded_at recordedAt
      ${current(scope,isolated)}
      order by d.recorded_at,d.source_id`.execute(db)).rows
  }
  return rows.map(r => ({
    id: r.id,
    version: Number(r.version),
    ...(r.filename ? { filename: r.filename } : {}),
    excerpt: makeExcerpt(r.snippet ?? ''),
    chars: Number(r.chars ?? 0),
    createdAt: Number(r.recordedAt ?? 0),
  }))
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
    await retrieval.put(s,{kind:'material',id:c.requestId,version:1,text:decoded.text,validFrom:0,validTo,recordedAt},async tx => {
      await authorize(tx)
      if (decoded.filename) {
        const safeName = Array.from(decoded.filename).slice(0, 255).join('')
        try {
          await sql`insert into material_meta (owner_id,matter_id,topic,source_id,source_version,filename)
            values (${scope.userId},${scope.matterId},${scope.topicRevision},${c.requestId},1,${safeName})
            on duplicate key update filename=values(filename)`.execute(tx)
        } catch (err) {
          if ((err as { code?: string })?.code !== 'ER_NO_SUCH_TABLE') throw err
        }
      }
    })
    const excerpt = makeExcerpt(decoded.text)
    const chars = Array.from(decoded.text).length
    return decoded.filename
      ? {id:c.requestId,version:1,filename:decoded.filename,excerpt,chars,createdAt:recordedAt,encoding:decoded.encoding,bytes:decoded.bytes}
      // 粘贴材料的回执保持 {id,version}：客户端会把它原样放进决策调研的 materials，契约只收这两个字段。
      // 摘要、字数、加入时间由快照 materials 列表提供。
      : {id:c.requestId,version:1}
  }
  if (c.kind !== 'material_delete' && c.kind !== 'material_revoke') throw new DataError('invalid')
  const gate = isolation(db)
  await retrieval.invalidate(s,c.id,c.kind === 'material_delete' ? 'delete' : 'revoke',{
    authorize,nextGrant:s.grant+1,
    async beforeCommit(tx) {
      if (c.kind === 'material_delete') {
        try {
          await sql`delete from material_meta where owner_id=${scope.userId} and matter_id=${scope.matterId}
            and topic=${scope.topicRevision} and source_id=${c.id}`.execute(tx)
        } catch (err) {
          if ((err as { code?: string })?.code !== 'ER_NO_SUCH_TABLE') throw err
        }
      }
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
