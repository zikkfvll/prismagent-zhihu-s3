import { sql } from 'kysely'
import type { Scope } from '@prism/agent-core'
import { digest, identifier, reject } from '@prism/agent-core/run-store'
import type {
  Decision, DecisionCommand, DecisionReceipt, FrozenDecision, History, Job, Reference, Version,
} from '@prism/contracts/decision'
import type { DecisionTables } from '../migrations/decision_001.ts'
import type { Db } from './index.ts'
import { DataError, owner, type Session } from './matter/session.ts'
import type { RunTables, MatterKey } from './run/schema.ts'
import { bumpHistorySources, bumpScope, checkGate, isolation, touch } from './isolation/runtime.ts'
import { transactionRuns } from './run/store.ts'

export interface DecisionRecord extends Pick<Decision,'config'|'values'|'corrections'|'draft'|'board'|'research'|'scenarios'|'comparison'> {
  nextNumber:number
  researchGrant?:number
  boardGrant?:number
  initialQuestionId?:string
  currentComparison?:{version:number,grant:number}
  job?:Pick<Job,'runId'|'purpose'|'missing'> & {requestId:string,targetId?:string,pause?:boolean}
}
export interface DecisionChecks {
  assertReadable?(tx:Db,ownerId:string,matterId:string):Promise<void>
  assertWritable?(tx:Db,ownerId:string,matterId:string):Promise<void>
}

type Link = DecisionTables['decision_reference']
const scopeOf = (r:MatterKey) => ({owner_id:r.owner_id,matter_id:r.matter_id,topic:r.topic})
const sourceOf = (r:Reference | Omit<Reference,'id'|'used'>, owner_id:string) =>
  ({owner_id, matter_id:r.sourceMatterId,topic:r.sourceTopic,version_id:r.versionId})
const decoded = (r:DecisionTables['decision_version']):Version => ({...JSON.parse(r.payload),readOnly:!!r.blocked})
const reference = (r:Link):Reference => ({
  id:r.reference_id,sourceMatterId:r.source_matter_id,sourceTopic:r.source_topic,
  versionId:r.version_id,conditionId:r.condition_id,used:!!r.used,
})
const contains = (d:FrozenDecision, id:string) => d.values.some(x => x.referenceId === id)
const standalone = (d:Version) => !d.readOnly && d.values.every(x => !x.referenceId)

// 复制不传递。只允许原始版本授权，依赖外部条件的快照不能再转给第三个事项。
async function invalidate(tx:Db, link:Link, s:DecisionRecord, erase:boolean) {
  const q = tx.withTables<DecisionTables>(), key = scopeOf(link), id = link.reference_id
  if (s.values.some(x => x.referenceId === id)) {
    if (s.config) s.config.conditions = s.config.conditions.filter(x => x.id !== id)
    s.values = s.values.filter(x => x.referenceId !== id)
    s.corrections = s.corrections.filter(x => x.conditionId !== id)
    delete s.board
    delete s.research
    if (s.comparison?.rightId==='current') {
      delete s.comparison
      delete s.currentComparison
    }
  }
  s.scenarios = s.scenarios.filter(scenario => {
    if (!contains(scenario,id)) return true
    scenario.readOnly = true
    delete scenario.explanation
    return !erase
  })
  const versions = await q.selectFrom('decision_version').selectAll().where(e=>e.and(key)).forUpdate().execute()
  for (const row of versions) {
    if (!contains(decoded(row),id)) continue
    const version_id = row.version_id
    if (s.comparison && [s.comparison.leftId,s.comparison.rightId].includes(version_id)) delete s.comparison
    if (erase) await q.deleteFrom('decision_version').where(e=>e.and({...key,version_id})).execute()
    else await q.updateTable('decision_version').set({blocked:1}).where(e=>e.and({...key,version_id})).execute()
  }
  const target = {...key,reference_id:id}
  if (erase) await q.deleteFrom('decision_reference').where(e=>e.and(target)).execute()
  else await q.updateTable('decision_reference').set({active:0}).where(e=>e.and(target)).execute()
}

// 本人行已锁。删除时还必须沿已撤销的引用清理冻结副本。
async function eraseCopies(tx:Db, owner_id:string, source_matter_id:string, version?:{topic:number,id:string}) {
  const q = tx.withTables<DecisionTables>()
  const links = await q.selectFrom('decision_reference').selectAll()
    .where(e=>e.and({owner_id,source_matter_id,...(version && {source_topic:version.topic,version_id:version.id})}))
    .orderBy('matter_id').orderBy('topic').forUpdate().execute()
  for (const link of links) {
    const key = scopeOf(link)
    const row = await q.selectFrom('decision_state').select('payload').where(e=>e.and(key)).forUpdate().executeTakeFirstOrThrow()
    const s:DecisionRecord = JSON.parse(row.payload)
    await invalidate(tx,link,s,true)
    if (isolation(tx)) await bumpScope(tx,owner_id,link.matter_id)
    await q.updateTable('decision_state').set({payload:JSON.stringify(s)}).where(e=>e.and(key)).execute()
    await q.updateTable('matter').set(e=>({version:e('version','+',1)})).where(e=>e.and(key)).execute()
  }
}

export async function purgeDecision(tx:Db, owner_id:string, matter_id:string) {
  const q = tx.withTables<DecisionTables>()
  await eraseCopies(tx,owner_id,matter_id)
  for (const name of ['decision_reference','decision_receipt','decision_version','decision_state'] as const) {
    await q.deleteFrom(name).where('owner_id','=',owner_id).where('matter_id','=',matter_id).execute()
  }
}

// Disaster recovery of a single erased version must retain independent edits
// and the rest of its series. Remove its copies even after a prior revocation.
export async function purgeDecisionVersion(tx:Db,owner_id:string,matter_id:string,topic:number,id:string) {
  if (!tx.isTransaction) throw new Error('need_owner_transaction')
  const key={owner_id,matter_id,topic}, q=tx.withTables<DecisionTables>()
  await eraseCopies(tx,owner_id,matter_id,{topic,id})
  await q.deleteFrom('decision_version').where(e=>e.and({...key,version_id:id})).execute()
  const row=await q.selectFrom('decision_state').select('payload').where(e=>e.and(key)).forUpdate().executeTakeFirst()
  if (!row) return
  const data:DecisionRecord=JSON.parse(row.payload)
  if (data.comparison && [data.comparison.leftId,data.comparison.rightId].includes(id)) {
    delete data.comparison
    await q.updateTable('decision_state').set({payload:JSON.stringify(data)}).where(e=>e.and(key)).execute()
  }
}

export async function decisionData(tx:Db, owner_id:string, matter_id:string) {
  const q = tx.withTables<DecisionTables>()
  const versions = await q.selectFrom('decision_version').selectAll()
    .where(e=>e.and({owner_id,matter_id})).orderBy('topic').orderBy('series_no').execute()
  const references = await q.selectFrom('decision_reference').selectAll()
    .where(e=>e.and({owner_id,matter_id,active:1})).execute()
  return {versions:versions.map(v=>({...decoded(v),topic:v.topic})),references:references.map(r=>({...reference(r),topic:r.topic}))}
}

// 事务只持有当前会话、本人和事项。任务派发必须在返回以后，提交时再进入并重验。
export async function withDecision<T>(db:Db, session:Session, scope:Scope, checks:DecisionChecks,
  fn:(repo:DecisionRepository)=>Promise<T>) {
  try {
    const apply = async (tx:Parameters<typeof transactionRuns>[0]) => {
      const owner_id = await owner(tx,session,true)
      if (owner_id !== scope.userId) reject('not_found')
      const matter_id = identifier(scope.matterId), topic = scope.topicRevision
      const row = await tx.selectFrom('matter').selectAll().where(e=>e.and({owner_id,matter_id})).forUpdate().executeTakeFirst()
      if (row && row.topic !== topic) reject('conflict')
      await checks.assertReadable?.(tx,owner_id,matter_id)
      return fn(await repository(tx,session,{owner_id,matter_id,topic},row?.version ?? 0,checks))
    }
    return db.isTransaction ? await apply(db as Parameters<typeof transactionRuns>[0])
      : await db.transaction().setIsolationLevel('read committed').execute(apply)
  } catch (e) {
    if (['ER_DUP_ENTRY','ER_LOCK_DEADLOCK'].includes((e as NodeJS.ErrnoException).code ?? '')) throw new DataError('conflict')
    throw e
  }
}

export type DecisionRepository = Awaited<ReturnType<typeof repository>>
async function repository(tx:Parameters<typeof transactionRuns>[0], session:Session, key:MatterKey, version:number, checks:DecisionChecks) {
  const q = tx.withTables<DecisionTables & RunTables>(), {owner_id,matter_id,topic} = key
  const row = await q.selectFrom('decision_state').select('payload').where(e=>e.and(key)).forUpdate().executeTakeFirst()
  const grant = await q.selectFrom('agent_grant').select('version').where(e=>e.and(key)).forUpdate().executeTakeFirst()
  const latest = await q.selectFrom('matter_message').select(['message_id as id','version','body as text'])
    .where(e=>e.and(key)).orderBy('position','desc').orderBy('version','desc').limit(1).executeTakeFirst()
  const versions = async () => (await q.selectFrom('decision_version').selectAll().where(e=>e.and(key))
    .orderBy('series_no').execute()).map(decoded)
  const hash = (c:DecisionCommand) => digest([key,c])
  async function source(r:Omit<Reference,'id'|'used'>) {
    if (r.sourceMatterId === matter_id) reject('invalid')
    await checks.assertReadable?.(tx,owner_id,r.sourceMatterId)
    const row = await q.selectFrom('decision_version').selectAll()
      .where(e=>e.and(sourceOf(r,owner_id))).forUpdate().executeTakeFirst()
    if (!row) reject('not_found')
    const v = decoded(row)
    if (!standalone(v)) reject('permission')
    const condition = v.config.conditions.find(c => c.id === r.conditionId)
    const value = v.values.find(x => x.conditionId === r.conditionId)
    if (!condition || !value) reject('not_found')
    return {condition,value}
  }
  async function linkBy(id:string) {
    const r = await q.selectFrom('decision_reference').selectAll()
      .where(e=>e.and({...key,reference_id:id,active:1})).forUpdate().executeTakeFirst()
    if (!r) reject('not_found')
    return r
  }
  const state:DecisionRecord|undefined = row ? JSON.parse(row.payload) : undefined
  const grantVersion=grant?.version ?? 0
  if (state?.comparison?.rightId==='current' &&
      (state.currentComparison?.version!==version || state.currentComparison.grant!==grantVersion)) {
    delete state.comparison
    delete state.currentComparison
  }
  const runs = transactionRuns(tx,session)
  return {
    version,state,latest,versions,runs,grantVersion,
    read<T>(query:(db:Db)=>Promise<T>) { return query(tx) },
    writable:() => checks.assertWritable?.(tx,owner_id,matter_id),
    async open(id:string,text:string) {
      // J 允许先贴材料，此时已有本人锁定的空事项（v0），可能也已撤回全部材料。
      if (version || latest || topic !== 1) reject('conflict')
      await q.insertInto('matter').values({...key,version:1}).onDuplicateKeyUpdate({version:1}).execute()
      await q.insertInto('matter_message').values({...key,message_id:id,version:1,position:1,body:text}).execute()
    },
    async prior(c:DecisionCommand):Promise<DecisionReceipt|undefined> {
      const match = {owner_id,request_id:c.requestId}
      const old = await q.selectFrom('decision_receipt').select(['command_hash','payload']).where(e=>e.and(match)).executeTakeFirst()
      if (old) {
        if (old.command_hash !== hash(c)) reject('conflict')
        return JSON.parse(old.payload)
      }
      if (await q.selectFrom('request_receipt').select('request_id').where(e=>e.and(match)).executeTakeFirst()) reject('conflict')
    },
    async record(c:DecisionCommand,receipt:DecisionReceipt) {
      const match = {...key,request_id:c.requestId}, command_hash = hash(c)
      // create/resume 已在同一事务登记运行回执，不能占用第二个访客请求号。
      if (c.kind !== 'decision_run' && c.kind !== 'decision_resume') {
        await q.insertInto('request_receipt').values({...match,digest:command_hash,version:receipt.version}).execute()
      }
      await q.insertInto('decision_receipt').values({...match,command_hash,payload:JSON.stringify(receipt)}).execute()
      const gate = isolation(tx)
      if (gate) {
        await touch(tx,owner_id,matter_id)
        if (c.kind==='decision_history_grant') await bumpScope(tx,owner_id,c.sourceMatterId)
        if (c.kind==='decision_history_revoke' || c.kind==='decision_history_use') {
          await bumpHistorySources(tx,owner_id,matter_id,c.referenceId)
        }
        if (['decision_save','decision_freeze','decision_delete_version','decision_archive',
          'decision_compare','decision_classify'].includes(c.kind)) await bumpHistorySources(tx,owner_id,matter_id)
        checkGate(gate,owner_id,matter_id,c.kind!=='decision_cancel')
        if (c.kind==='decision_delete_version') await gate.remember?.(tx,owner_id,matter_id,topic,'version',c.versionId)
      }
    },
    async resolve(requestId:string,status:Job['status']) {
      // 首次结束后回执不可改写。这里只能填状态，不能捎上临时原文或授权。
      await q.updateTable('decision_receipt').set({payload:sql<string>`json_set(payload,'$.status',${status})`})
        .where(e=>e.and({...key,request_id:requestId}))
        .where(sql<boolean>`json_unquote(json_extract(payload,'$.status')) collate utf8mb4_0900_bin='running'`).execute()
    },
    async save(data:DecisionRecord, advance=false) {
      if (data.comparison?.rightId==='current') data.currentComparison={version:version+Number(advance),grant:grantVersion}
      else delete data.currentComparison
      const payload=JSON.stringify(data)
      if (Buffer.byteLength(payload)>8_000_000) reject('invalid')
      await q.insertInto('decision_state').values({...key,payload}).onDuplicateKeyUpdate({payload}).execute()
      if (advance && version) await q.updateTable('matter').set({version:version+1}).where(e=>e.and(key)).execute()
    },
    async append(v:Version) {
      await q.insertInto('decision_version').values({...key,version_id:v.id,series_no:v.number,payload:JSON.stringify({...v,savedAt:Date.now()}),blocked:0}).execute()
    },
    async remove(id:string) {
      await eraseCopies(tx,owner_id,matter_id,{topic,id})
      const deleted = await q.deleteFrom('decision_version').where(e=>e.and({...key,version_id:id})).executeTakeFirst()
      if (!deleted.numDeletedRows) reject('not_found')
    },
    async directory() {
      // 目录只给名称。是否具备周数只对明确授权的条件返回，复用同一次来源与权限检查。
      const links=await q.selectFrom('decision_reference').selectAll().where(e=>e.and({...key,active:1})).execute()
      const granted=new Map(links.map(reference).map(r=>[JSON.stringify([r.sourceMatterId,r.sourceTopic,r.versionId,r.conditionId]),r]))
      const rows = await q.selectFrom('decision_version').selectAll().where('owner_id','=',owner_id)
        .where('matter_id','!=',matter_id).where('blocked','=',0)
        .orderBy('matter_id').orderBy('topic','desc').orderBy('series_no','desc').execute()
      const history:History[]=[], references:Reference[]=[]
      const access=new Map<string,boolean>()
      for (const row of rows) {
        const {matter_id:matterId,topic}=row
        if (!access.has(matterId)) {
          try { await checks.assertReadable?.(tx,owner_id,matterId); access.set(matterId,true) }
          catch { access.set(matterId,false) }
        }
        if (!access.get(matterId)) continue
        const v=decoded(row)
        if (!standalone(v)) continue
        const conditions=v.config.conditions.map(({id,label,weeks})=>{
          const ref=granted.get(JSON.stringify([matterId,topic,v.id,id]))
          if (ref) references.push({...ref,hasWeeks:!!weeks})
          return {id,label}
        })
        history.push({matterId,topic,versionId:v.id,number:v.number,conditions})
      }
      return {history,references}
    },
    async grant(r:Reference) {
      await source(r)
      const fields = {...key,source_matter_id:r.sourceMatterId,source_topic:r.sourceTopic,version_id:r.versionId,
        condition_id:r.conditionId,active:1}
      if (await q.selectFrom('decision_reference').select('reference_id').where(e=>e.and(fields)).executeTakeFirst()) reject('conflict')
      await q.insertInto('decision_reference').values({...fields,reference_id:r.id,used:0}).execute()
    },
    async use(id:string) {
      const link = await linkBy(id)
      if (link.used) reject('conflict')
      const chosen = await source(reference(link))
      await q.updateTable('decision_reference').set({used:1}).where(e=>e.and({...key,reference_id:id})).execute()
      return chosen
    },
    async revoke(id:string,s:DecisionRecord) { await invalidate(tx,await linkBy(id),s,false) },
  }
}
