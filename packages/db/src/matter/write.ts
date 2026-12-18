import { isolation, checkGate, touch } from '../isolation/runtime.ts'
import { createHash } from 'node:crypto'
import type { Db } from '../index.ts'
import { DataError, owner, type Session } from './session.ts'

interface Target { matterId: string, topic: number, expectedVersion: number }
interface Message { messageId: string, text: string }
export type Change =
  | ({ kind: 'open', matterId: string } & Message)
  | (Target & { kind: 'append' } & Message)
  | (Target & { kind: 'edit', sourceVersion: number } & Message)
  | (Target & {
      kind: 'propose', candidateId: string, claim: string, expiresAt: number,
      messageId: string, sourceVersion: number, start: number, end: number, quote: string
    })
  | (Target & { kind: 'accept' | 'reject', candidateId: string, candidateVersion: number })

interface Key { owner_id: string, matter_id: string, topic: number }

function id(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new DataError('invalid')
  return value
}

function original(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new DataError('invalid')
  return value
}

async function currentMessage(db: Db, key: Key, messageId: string, version: number) {
  const message = await db.selectFrom('matter_message').selectAll()
    .where(eb => eb.and({ ...key, message_id: id(messageId) }))
    .orderBy('version', 'desc').limit(1).forUpdate().executeTakeFirst()
  if (!message) throw new DataError('not_found')
  if (message.version !== version) throw new DataError('conflict')
  return message
}

async function apply(db: Db, key: Key, change: Change, version: number) {
  switch (change.kind) {
    case 'open':
    case 'append':
      await db.insertInto('matter_message').values({
        ...key, message_id: id(change.messageId), version: 1, position: version, body: original(change.text),
      }).execute()
      return
    case 'edit': {
      const prior = await currentMessage(db, key, change.messageId, change.sourceVersion)
      await db.insertInto('matter_message').values({
        ...prior, version: prior.version + 1, body: original(change.text),
      }).execute()
      await db.updateTable('candidate').set(eb => ({ status: 'stale', version: eb('version', '+', 1) }))
        .where(eb => eb.and({ ...key, message_id: prior.message_id, status: 'pending' })).execute()
      return
    }
    case 'propose': {
      const message = await currentMessage(db, key, change.messageId, change.sourceVersion)
      const { start, end, quote, expiresAt } = change
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
          || end > message.body.length || message.body.slice(start, end) !== original(quote)) throw new DataError('invalid')
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new DataError('conflict')
      await db.insertInto('candidate').values({
        ...key, candidate_id: id(change.candidateId), version: 1, status: 'pending', claim: original(change.claim),
        message_id: message.message_id, source_version: message.version, start_offset: start, end_offset: end,
        quote, expires_at_ms: expiresAt,
      }).execute()
      return
    }
    case 'reject':
    case 'accept': {
      const target = { ...key, candidate_id: id(change.candidateId) }
      const candidate = await db.selectFrom('candidate').selectAll()
        .where(eb => eb.and(target)).forUpdate().executeTakeFirst()
      if (!candidate) throw new DataError('not_found')
      if (candidate.status !== 'pending' || candidate.version !== change.candidateVersion
        || candidate.expires_at_ms <= Date.now()) throw new DataError('conflict')
      await currentMessage(db, key, candidate.message_id, candidate.source_version)
      await db.updateTable('candidate').set({
        version: candidate.version + 1, status: change.kind === 'accept' ? 'accepted' : 'rejected',
      }).where(eb => eb.and(target)).execute()
      if (change.kind === 'accept') {
        await db.insertInto('ledger_entry').values({ ...target, accepted_version: version }).execute()
      }
      return
    }
    default:
      throw new DataError('invalid')
  }
}

// 仅收扁平的内部数据变更。请求摘要不依赖字段顺序，原话保留空白与换行。
export async function changeMatter(db: Db, session: Session, requestId: string, input: Change) {
  const change = { ...input }
  const digest = createHash('sha256').update(JSON.stringify(change, Object.keys(change).sort())).digest('hex')
  try {
    // 主体行已串行化本人写入。新回执尚不存在，无需锁住其他访客也要插入的索引间隙。
    const write = async (trx: Db) => {
      const owner_id = await owner(trx, session, true)
      const gate = isolation(db)
      if (gate) checkGate(gate,owner_id,id(change.matterId),false)
      const request = { owner_id, request_id: id(requestId) }
      const prior = await trx.selectFrom('request_receipt').selectAll()
        .where(eb => eb.and(request)).executeTakeFirst()
      if (prior) {
        if (prior.digest !== digest) throw new DataError('conflict')
        return { matterId: prior.matter_id, topic: prior.topic, version: prior.version }
      }
      const matter = { owner_id, matter_id: id(change.matterId) }
      const key = { ...matter, topic: change.kind === 'open' ? 1 : change.topic }
      let version = 1
      if (change.kind === 'open') {
        await trx.insertInto('matter').values({ ...key, version }).execute()
      } else {
        const row = await trx.selectFrom('matter').selectAll().where(eb => eb.and(matter)).forUpdate().executeTakeFirst()
        if (!row) throw new DataError('not_found')
        if (row.topic !== change.topic || row.version !== change.expectedVersion) throw new DataError('conflict')
        version = row.version + 1
        await trx.updateTable('matter').set({ version }).where(eb => eb.and(key)).execute()
      }
      await apply(trx, key, change, version)
      await trx.insertInto('request_receipt').values({ ...request, ...key, digest, version }).execute()
      if (gate) {
        await touch(trx,owner_id,key.matter_id)
        checkGate(gate,owner_id,key.matter_id,true)
      }
      return { matterId: key.matter_id, topic: key.topic, version }
    }
    return await (db.isTransaction ? write(db) : db.transaction().setIsolationLevel('read committed').execute(write))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ER_DUP_ENTRY') throw new DataError('conflict')
    throw error
  }
}
