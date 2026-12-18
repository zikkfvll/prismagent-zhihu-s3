import { sql } from 'kysely'
import { checkGate, isolation, touch, changeMatter, DataError, mysqlRunStore, readMatter, type Db, type Session } from '@prism/db'
import { digest, identifier } from '@prism/agent-core/run-store'
import type { Scope } from '@prism/agent-core'
import { fail, type CommandContext, type Context } from './types.ts'

export const key = (s:Scope) => ({owner_id:s.userId,matter_id:s.matterId,topic:s.topicRevision})
export const target = (s:Scope) => sql`owner_id=${s.userId} and matter_id=${s.matterId} and topic=${s.topicRevision}`
export const internal = (kind:string,id:string) => '__prism_' + digest([kind,id]).slice(0,56)
export const requestDigest = (ctx:CommandContext) => digest([ctx.scope.matterId,ctx.command])
export async function userId(db:Db,session:Session,lock=false) {
  let q = db.selectFrom('guest_session as s').innerJoin('principal as p','s.owner_id','p.owner_id')
    .select('p.owner_id').where('s.token_hash','=',session.tokenHash)
  if (lock) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) throw new DataError('unauthenticated')
  return row.owner_id
}
export async function grantVersion(db:Db,s:Scope) {
  return (await sql<{version:number}>`select version from agent_grant where ${target(s)}`.execute(db)).rows[0]?.version ?? 0
}
export async function advanceGrant(ctx:Context) {
  const old = await grantVersion(ctx.db,ctx.scope)
  await mysqlRunStore(ctx.db,ctx.session).setGrantVersion(ctx.scope,old,old+1)
}
export async function receipt(ctx:CommandContext,tx = ctx.db) {
  const {command:c,scope:s} = ctx
  const {rows:[old]} = await sql<{digest:string,runId:string|null,version:number,topic:number,matterId:string}>`
    select q.digest,r.run_id as runId,q.version,q.topic,q.matter_id as matterId from request_receipt q
    left join run_request r using(owner_id,request_id) where q.owner_id=${s.userId} and q.request_id=${c.requestId}`.execute(tx)
  if (old && (old.digest !== requestDigest(ctx) || old.matterId !== s.matterId || old.topic !== s.topicRevision)) throw new DataError('conflict')
  return old
}
export async function authorize(tx:Db,ctx:CommandContext,opening=false,ignoreVersion=false) {
  const {scope:s,session,command:c} = ctx
  if (await userId(tx,session,true) !== s.userId) throw new DataError('unauthenticated')
  const gate = isolation(tx)
  if (gate) checkGate(gate,s.userId,s.matterId,!ignoreVersion)
  if (await receipt(ctx,tx)) throw new DataError('conflict')
  const matter = await tx.selectFrom('matter').select(['topic','version']).where('owner_id','=',s.userId)
    .where('matter_id','=',s.matterId).forUpdate().executeTakeFirst()
  if (!matter) {
    if (!opening || c.topic !== 1 || c.expectedVersion !== 0) throw new DataError('not_found')
  } else if (matter.topic !== s.topicRevision || !ignoreVersion && matter.version !== c.expectedVersion) throw new DataError('conflict')
  return matter
}
export async function acknowledge(tx:Db,ctx:CommandContext,runId?:string) {
  const {scope:s,command:c} = ctx
  const {version} = await tx.selectFrom('matter').select('version').where(e=>e.and(key(s))).executeTakeFirstOrThrow()
  await tx.insertInto('request_receipt').values({...key(s),request_id:c.requestId,digest:requestDigest(ctx),version}).execute()
  if (runId) await sql`insert into run_request (owner_id,request_id,run_id) values (${s.userId},${c.requestId},${runId})`.execute(tx)
  const gate = isolation(tx)
  if (gate) {
    await touch(tx,s.userId,s.matterId)
    checkGate(gate,s.userId,s.matterId,c.kind !== 'chat_cancel' && c.kind !== 'task_cancel')
  }
  return {version,requestId:c.requestId}
}
export function text(input:unknown,limit=4000) {
  if (typeof input !== 'string' || !input.trim() || input.length > limit || /[\uD800-\uDFFF]/u.test(input)) fail(400,'invalid')
  return input
}
export async function writeMessage(tx:Db,ctx:CommandContext) {
  const {command:c,scope:{matterId},session} = ctx
  const message = {matterId,messageId:c.requestId,text:text(c.text)}
  const version = {topic:c.topic,expectedVersion:c.expectedVersion}
  if (c.kind === 'edit' && (typeof c.messageId !== 'string' || !Number.isSafeInteger(c.sourceVersion) ||
    (c.sourceVersion as number) < 1)) fail(400,'invalid')
  const existing = c.expectedVersion > 0 || await tx.selectFrom('matter').select('version')
    .where(e=>e.and(key(ctx.scope))).executeTakeFirst()
  return changeMatter(tx,session,internal('message',c.requestId), c.kind === 'edit' ?
    {...message,...version,kind:'edit',messageId:identifier(c.messageId as string),sourceVersion:c.sourceVersion as number}
    : existing ? {...message,...version,kind:'append'} : {...message,kind:'open'})
}
export const read = ({db,session,scope}:Context) => readMatter(db,session,scope.matterId)
export async function runFor(ctx:CommandContext) {
  const {scope:s,command:c} = ctx
  if (typeof c.runId === 'string') return identifier(c.runId)
  if (typeof c.targetRequestId !== 'string' || c.targetRequestId.startsWith('__prism_')) fail(400,'invalid')
  const {rows:[record]} = await sql<{run_id:string}>`select run_id from run_request
    where owner_id=${s.userId} and request_id=${identifier(c.targetRequestId)}`.execute(ctx.db)
  if (!record) throw new DataError('not_found')
  return record.run_id
}
