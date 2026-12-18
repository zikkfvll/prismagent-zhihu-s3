import { sql } from 'kysely'
import { connect, migrateDecision, migrateSearch, type Db } from '@prism/db'
import { migrateMemory } from '@prism/memory/mysql'
import { migrateRetrieval } from '@prism/retrieval'
import { isolationName, up } from '../../../../packages/db/migrations/isolation_001.ts'
import { up as upgrade } from '../../../../packages/db/migrations/isolation_002.ts'
import { up as closeout } from '../../../../packages/db/migrations/isolation_003.ts'
import { providerConfig } from '../config.ts'
import { betaConfig } from './access.ts'

export async function migrateIsolation(db: Db) {
  const { rows: [row] } = await sql<{ name:string }>`select database() name`.execute(db)
  isolationName(row.name)
  await migrateMemory(db)
  await migrateRetrieval(db)
  await migrateDecision(db)
  await migrateSearch(db)
  const name = await up(db)
  await upgrade(db)
  await closeout(db)
  return name
}

if (import.meta.main) {
  providerConfig()
  if (!betaConfig(process.env)) throw new Error('isolated_mode_required')
  const db = connect()
  try { await migrateIsolation(db) } finally { await db.destroy() }
}
