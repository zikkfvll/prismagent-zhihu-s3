import { sql } from 'kysely'
import { bumpScope, DataError, dependencyKey, purgeDecisionVersion, type Db, type ErasedPart } from '@prism/db'
import { replayMemoryDeletion } from '@prism/memory/mysql'
import { hash } from './access.ts'
import { type DeletionJournal, type Item, type Marker, objectHash, targetKey } from './journal.ts'
import { forgetDerived, type Matter } from './purge.ts'

const itemKey = ({parent,topic,kind}:Item,id:string) => objectHash(parent,kind+':'+topic,id)
const memory = (key:Matter,id:string) => dependencyKey(key.owner,key.matter,{kind:'memory',id:'memory:'+id})!
const source = (key:Matter,id:string) => dependencyKey(key.owner,key.matter,{kind:'source',id:'',originId:id})!

async function restoreItem(tx:Db,key:Matter,part:Item,target:string,at:number) {
  const {owner,matter}=key
  const matches = (id:string) => itemKey(part,id)===target
  if (part.kind==='version') {
    const {rows}=await sql<{version_id:string}>`select version_id from decision_version
      where owner_id=${owner} and matter_id=${matter} and topic=${part.topic} for update`.execute(tx)
    for (const row of rows) if (matches(row.version_id)) {
      await purgeDecisionVersion(tx,owner,matter,part.topic,row.version_id)
    }
    return
  }
  const dependencies:string[]=[]
  if (part.kind==='source') {
    const {rows}=await sql<{scope_id:string,source_id:string}>`select h.scope_id,h.source_id
      from retrieval_head h join retrieval_scope s using(scope_id)
      where s.owner_id=${owner} and s.matter_id=${matter} and s.topic=${part.topic} for update`.execute(tx)
    for (const row of rows) if (matches(row.source_id)) {
      const where=sql`scope_id=${row.scope_id} and source_id=${row.source_id}`
      await sql`update retrieval_head set deleted_at=${at} where ${where}`.execute(tx)
      await sql`delete from retrieval_chunk where ${where}`.execute(tx)
      await sql`delete from retrieval_source where ${where}`.execute(tx)
      await sql`update retrieval_scope set revision=revision+1 where scope_id=${row.scope_id}`.execute(tx)
      dependencies.push(source(key,row.source_id))
    }
  } else {
    const removed=await replayMemoryDeletion(tx,owner,matter,part.topic,part.kind,matches)
    dependencies.push(...removed.map(id=>memory(key,id)))
  }
  const affected = await forgetDerived(tx,owner,dependencies)
  if (dependencies.length) await sql`update agent_grant set version=version+1
    where owner_id=${owner} and matter_id in (${sql.join([matter,...affected])})`.execute(tx)
}

// The external journal carries no source id or body. Content hashes are
// matched only against the visitor, matter, topic and class they came from.
export function items(journal:DeletionJournal,now:()=>number) {
  const pending = new Map<string,string>()
  async function confirm(tx:Db,owner:string) {
    const ids = [...pending].filter(([,o])=>o===owner).map(([id])=>id)
    if (!ids.length) return
    const {rows}=await sql<{target:string}>`select target from isolation_tombstone
      where target in (${sql.join(ids)}) and reviewed_at is not null`.execute(tx)
    for (const row of rows) pending.delete(row.target)
    if (rows.length!==ids.length) throw new DataError('not_found')
  }
  async function complete(tx:Db,{target,requestHash,createdAt}:Marker) {
    const at=now()
    await sql`insert into isolation_tombstone(target,request_hash,created_at,attempts,purged_at,reviewed_at)
      values(${target},${requestHash},${createdAt},1,${at},${at}) on duplicate key update
      attempts=attempts+1,purged_at=${at},reviewed_at=${at}`.execute(tx)
  }
  async function remember(tx:Db,owner:string,matter:string,topic:number,kind:ErasedPart,id:string) {
    if (!tx.isTransaction) throw new Error('need_owner_transaction')
    const part = {parent:targetKey(owner,matter),topic,kind}
    const target=itemKey(part,id)
    const entry=journal.get(target) ?? {target,part,requestHash:hash('erase:'+target),createdAt:now()}
    const key={owner,matter}
    if (kind==='source') await forgetDerived(tx,owner,[source(key,id)])
    if (kind==='fact' || kind==='sharing') await forgetDerived(tx,owner,[memory(key,id)])
    await complete(tx,entry)
    // An fsync can succeed even when the head replacement then fails.
    // Block publication until a separate read sees the commit or replay.
    try { journal.append(entry) }
    finally { if (journal.get(target)) pending.set(target,owner) }
  }
  async function replay(tx:Db,key:Matter|undefined,entry:Marker) {
    if (key && entry.part) {
      await restoreItem(tx,key,entry.part,entry.target,entry.createdAt)
      await bumpScope(tx,key.owner,key.matter)
    }
    await complete(tx,entry)
  }
  return {remember,confirm,replay,pending:(owner:string)=>[...pending.values()].includes(owner)}
}
