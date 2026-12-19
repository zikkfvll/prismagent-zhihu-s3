import { sql } from 'kysely'
import { DataError, mysqlRunStore, type Db, type Session } from '@prism/db'
import type { ContextRow, ResolvedSource, Scope } from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import { mysqlMemory } from '@prism/memory/mysql'
import type { FactView, Invalidate, Mark, Purge, Ranker, Rights, Visible } from '@prism/memory'

export const purpose = 'decision'
export const domain = 'personal'
export function memoryBinding(db: Db, session: Session, s: Scope, turn: string, notify?: Invalidate) {
  const scope = { matterId: s.matterId, topic:s.topicRevision, domain, purpose }
  const memory = mysqlMemory(db, session, {scope, turn}, notify)
  // 修改来源原话使旧版摘录失效。包括经本人共享、原件在其他事项的情形。
  async function current(f: FactView) {
    const origin = { owner_id:s.userId,matter_id:f.scope.matterId,topic:f.scope.topic,message_id:f.sourceId }
    const target = await db.selectFrom('matter').select('topic').where('owner_id','=',s.userId)
      .where('matter_id','=',f.scope.matterId).executeTakeFirst()
    if (target?.topic !== f.scope.topic) return false
    const latest = await db.selectFrom('matter_message').select('version').where(e => e.and(origin))
      .orderBy('version','desc').limit(1).executeTakeFirst()
    return latest?.version === f.sourceVersion
  }
  return { ...memory, current, scope }
}
type Binding = ReturnType<typeof memoryBinding>

type Save = Omit<Mark,'ref'> & { messageId:string, sourceVersion:number }
export type MemoryCommand = { expectedConsentVersion:number } & (
  | { kind:'memory_grant', rights:Rights }
  | { kind:'memory_delete', id:string, range:Purge }
  | Save & ({kind:'memory_save'} | {kind:'memory_correct', oldIds:string[]})
)
export async function memoryCommand(memory: Binding, c: MemoryCommand) {
  const expected = c.expectedConsentVersion
  if ((await memory.context()).consentVersion !== expected) throw new DataError('conflict')
  if (c.kind === 'memory_grant') {
    if (c.rights?.crossDomain !== false) throw new DataError('invalid')
    const { consentVersion, rights } = await memory.grant(expected,c.rights)
    return {consentVersion, rights}
  }
  if (c.kind === 'memory_delete') return memory.deleteFact(expected,c.id,c.range)
  if (c.kind !== 'memory_save' && c.kind !== 'memory_correct') throw new DataError('invalid')
  const selection = await memory.select([c.messageId])
  const source = selection.sources[0]
  if (!source || source.version !== c.sourceVersion || selection.consentVersion !== expected) throw new DataError('conflict')
  const mark = {ref:source.ref,quote:c.quote,shared:c.shared,label:c.label}
  if (c.kind === 'memory_save') return memory.add(selection,mark)
  if (!Array.isArray(c.oldIds) || !c.oldIds.length) throw new DataError('invalid')
  return memory.confirmCorrection(selection,mark,c.oldIds)
}

const lexical: Ranker = (query, items) => {
  const terms = new Set(query.toLowerCase().match(/[a-z0-9]+|[\u3400-\u9fff]/g))
  return items.map(i => {
    const text = [i.subject,i.slot,i.value,i.quote].join(' ').toLowerCase()
    return { id:i.id, score:[...terms].filter(word => text.includes(word)).length }
  }).filter(i => i.score > 0).sort((a,b) => b.score - a.score).map(i => i.id)
}
const evidence = (f: Visible, matterId:string): ResolvedSource => ({
  local:f.scope.matterId === matterId,
  kind:'memory', id:'memory:' + f.id, version:f.revision, ...f.exactSpan, originId:f.sourceId, sourceVersion:f.sourceVersion,
  hash:digest([f.scope,f.consentVersion,f.validFrom,f.validTo,f.validity,f.conflicts]),
})
function row(scope: Scope, f: Visible): ContextRow {
  const e = evidence(f,scope.matterId)
  return { scope, kind:'memory', id:e.id, version:e.version, text:e.quote, evidence:e, memoryValidity:f.validity,
    allowed:true, purpose, expiresAtMs:f.validTo ?? undefined,
    field:{slot:f.slot,value:f.value,validFrom:f.validFrom,conflicts:!!f.conflicts.length} }
}

export interface Selection { memoryIds:string[], expectedConsentVersion:number }
export async function recallMemory(memory: Binding, scope: Scope, text:string, selected?:Selection, rank:Ranker = lexical) {
  const context = await memory.context()
  if (!selected && !context.rights.recommend) return []
  const at = Date.now()
  if (selected && (!context.rights.cite || context.consentVersion !== selected.expectedConsentVersion ||
    !Array.isArray(selected.memoryIds) || !selected.memoryIds.length || selected.memoryIds.length > 3)) throw new DataError('conflict')
  const facts = selected ? await memory.visible({use:'cite',validAt:at,knownAt:at,selected:selected.memoryIds}) :
    await memory.search(text,{use:'recommend',validAt:at,knownAt:at},rank,3)
  const result: ContextRow[] = []
  for (const f of facts) if (await memory.current(f)) result.push(row(scope,f))
  if (selected && result.length !== selected.memoryIds.length) throw new DataError('conflict')
  return result
}
export async function validMemories(memory: Binding, sources: ResolvedSource[], nowMs:number, selected?:Selection) {
  if (!sources.length) return true
  if (selected && ((await memory.context()).consentVersion !== selected.expectedConsentVersion ||
    sources.some(s => !selected.memoryIds.includes(s.id.slice(7))))) return false
  const live = await memory.visible({use:selected ? 'cite' : 'recommend',validAt:nowMs,selected:sources.map(s => s.id.slice(7))})
  for (const source of sources) {
    const f = live.find(item => digest(evidence(item,memory.scope.matterId)) === digest(source))
    if (!f || !await memory.current(f)) return false
  }
  return true
}

// 只清最终带有外部依赖的聊天存档，保留操作账本及结算所需的步骤和摘要。
export async function eraseExternal(db:Db,s:Scope,kind?:'memory'|'source') {
  const filter = kind ? sql`json_contains(p.result,json_object('kind',${kind}),'$.external')`
    : sql`json_length(p.result,'$.external') > 0`
  await sql`update run_step p join agent_run r on p.run_id=r.run_id
    set p.result=sha2(p.result,256) where r.owner_id=${s.userId} and r.matter_id=${s.matterId}
      and r.mode='chat' and r.team_id='team' and p.step_no=r.step_no-1 and p.winner is not null
      and if(json_valid(p.result),${filter},false)`.execute(db)
}

// 使用已有 request_receipt 去重。主体锁下的代次提升与签收一起提交，失败由 outbox 重投。
export function invalidateMemory(db: Db, session: Session, abort:(s:Scope)=>void): Invalidate {
  return async event => {
    const scopes = await db.transaction().setIsolationLevel('read committed').execute(async tx => {
      const owner = await tx.selectFrom('guest_session as s').innerJoin('principal as p','s.owner_id','p.owner_id')
        .select('p.owner_id').where('s.token_hash','=',session.tokenHash).forUpdate().executeTakeFirstOrThrow()
      if (owner.owner_id !== event.owner || event.domain !== domain || event.purpose !== purpose) throw new DataError('invalid')
      const key = { ...owner, request_id:'__prism_' + digest(['invalidation',event.eventId]).slice(0,56) }
      const prior = await tx.selectFrom('request_receipt').select('digest').where(e => e.and(key)).executeTakeFirst()
      if (prior) {
        if (prior.digest !== digest(event)) throw new DataError('conflict')
        return []
      }
      const {rows} = await sql<{matter_id:string,topic:number,version:number,grantVersion:number}>`
        select m.matter_id,m.topic,m.version,coalesce(g.version,0) as grantVersion from matter m
        left join agent_grant g using(owner_id,matter_id,topic)
        where m.owner_id=${event.owner} order by m.matter_id for update`.execute(tx)
      const runs = mysqlRunStore(tx,session)
      const list = []
      for (const m of rows) {
        const scope = {userId:event.owner,matterId:m.matter_id,topicRevision:m.topic}
        await runs.setGrantVersion(scope,m.grantVersion,m.grantVersion+1)
        await eraseExternal(tx,scope,'memory')
        list.push(scope)
      }
      const here = rows.find(m => m.matter_id === event.scope.matterId) ?? rows[0]
      if (here) await tx.insertInto('request_receipt').values({ ...key, matter_id:here.matter_id,
        topic:here.topic, version:here.version, digest:digest(event) }).execute()
      return list
    })
    scopes.forEach(abort)
  }
}

export interface MemoryOrigin { matterId: string, topic: number }

export async function currentEvidence(memory:Binding,s:ResolvedSource) {
  const id = s.id.slice(7)
  const [f] = await memory.visible({use:'recommend',validAt:Date.now(),selected:[id]})
  if (!f || !await memory.current(f)) return
  const current = evidence(f,memory.scope.matterId)
  return digest({...s,quote:current.quote}) === digest(current) ? current : undefined
}

export async function memoryOrigins(memory:Binding, sources:readonly ResolvedSource[], selected?:Selection) {
  const ids = [...new Set(sources.filter(s => s.kind === 'memory' && s.id.startsWith('memory:')).map(s => s.id.slice(7)))]
  const out = new Map<string, MemoryOrigin>()
  if (!ids.length) return out
  const list = await memory.visible({use:selected ? 'cite' : 'recommend', validAt:Date.now(), selected:ids})
  for (const f of list) out.set('memory:' + f.id, { matterId: f.scope.matterId, topic: f.scope.topic })
  return out
}
