import { isolation, checkGate } from '../isolation/runtime.ts'
import type { Db } from '../index.ts'
import { DataError, owner, type Session } from './session.ts'

export async function readMatter(db: Db, session: Session, matterId: string) {
  if (typeof matterId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(matterId)) throw new DataError('invalid')
  const read = async (trx: Db) => {
    const owner_id = await owner(trx, session)
    const gate = isolation(db)
    if (gate) checkGate(gate,owner_id,matterId,false)
    const matter = await trx.selectFrom('matter').select(['version', 'topic'])
      .where('owner_id', '=', owner_id).where('matter_id', '=', matterId).executeTakeFirst()
    if (!matter) throw new DataError('not_found')
    const key = { owner_id, matter_id: matterId, topic: matter.topic }

    const latest = trx.selectFrom('matter_message')
      .select(eb => ['message_id', eb.fn.max('version').as('last_version')])
      .where(eb => eb.and(key)).groupBy('message_id').as('latest')
    const messages = await trx.selectFrom('matter_message as m')
      .innerJoin(latest, join => join.onRef('m.message_id', '=', 'latest.message_id').onRef('m.version', '=', 'latest.last_version'))
      .where('m.owner_id', '=', owner_id).where('m.matter_id', '=', matterId).where('m.topic', '=', matter.topic)
      .select(['m.message_id as id', 'm.version', 'm.body as text']).orderBy('m.position').execute()

    const candidates = await trx.selectFrom('candidate')
      .select(['candidate_id as id', 'version', 'status', 'claim', 'message_id as messageId', 'source_version as sourceVersion',
        'start_offset as start', 'end_offset as end', 'quote', 'expires_at_ms as expiresAt'])
      .where(eb => eb.and(key)).orderBy('candidate_id').execute()
    const ledger = await trx.selectFrom('ledger_entry as l')
      .innerJoin('candidate as c', join => join.onRef('l.owner_id', '=', 'c.owner_id')
        .onRef('l.matter_id', '=', 'c.matter_id').onRef('l.topic', '=', 'c.topic').onRef('l.candidate_id', '=', 'c.candidate_id'))
      .select(['l.candidate_id as candidateId', 'l.accepted_version as acceptedVersion', 'c.claim'])
      .where('l.owner_id', '=', owner_id).where('l.matter_id', '=', matterId).where('l.topic', '=', matter.topic)
      .orderBy('l.accepted_version').execute()
    return { ...matter, matterId, messages, candidates, ledger }
  }
  return db.isTransaction ? read(db) : db.transaction().setIsolationLevel('repeatable read').execute(read)
}
