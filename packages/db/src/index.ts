import { CompiledQuery, Kysely, MysqlDialect, sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { createPool } from 'mysql2'
import * as baseline from '../migrations/000.ts'
import * as visitors from '../migrations/001.ts'
import * as runs from '../migrations/002.ts'
import * as modelAccess from '../migrations/003.ts'
import type { Database } from './schema.ts'

export type { Database } from './schema.ts'
export { createGuest, verifySession, DataError, type Session } from './matter/session.ts'
export { changeMatter, type Change } from './matter/write.ts'
export { readMatter } from './matter/read.ts'
export { mysqlRunStore } from './run/store.ts'

const migrations = { '000': baseline, '001': visitors, '002': runs, '003': modelAccess }
export type Db = Kysely<Database>

export function connect(env = process.env, acquire?: (elapsedMs: number) => void): Db {
  const database = env.P1_DB_NAME ?? 'prism_p1'
  const port = Number(env.P1_DB_PORT ?? 33084)
  if (!/^prism_p1(_[a-z0-9_]+)?$/.test(database) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请检查 P1_DB_NAME 和 P1_DB_PORT')
  }
  const pool = createPool({
    host: '127.0.0.1', port, database, user: 'prism',
    password: env.P1_DB_PASSWORD ?? 'prism-local', charset: 'utf8mb4_0900_bin',
    // 仅本机 Compose 的公开开发口令允许现场取公钥。自定义口令使用指定的 PEM。
    allowPublicKeyRetrieval: !env.P1_DB_PASSWORD, serverPublicKey: env.P1_DB_PUBLIC_KEY,
    timezone: 'Z', connectionLimit: 8, connectTimeout: 3000,
  })
  return new Kysely<Database>({
    dialect: new MysqlDialect({
      // Measure the real eight-connection pool, excluding query execution.
      pool: acquire ? {
        getConnection(done) {
          const start = performance.now()
          pool.getConnection((error,connection) => {
            try { acquire(performance.now() - start) } catch { /* metrics must never hold a connection */ }
            done(error,connection)
          })
        },
        end: done => pool.end(done),
      } : pool,
      async onCreateConnection(connection) {
        await connection.executeQuery(CompiledQuery.raw("set time_zone = '+00:00'"))
      },
    }),
  })
}

export async function migrate(db: Db) {
  const migrator = new Migrator({ db, provider: { getMigrations: async () => migrations } })
  const { error } = await migrator.migrateToLatest()
  if (error) throw error
  await checkSchema(db)
}

export async function checkSchema(db: Db) {
  const latest = Object.keys(migrations).sort().at(-1)
  const { rows } = await sql`select name from kysely_migration where name = ${latest}`.execute(db)
  if (rows.length !== 1) throw new Error('待执行迁移')
}
export { migrateDecision } from '../migrations/decision_001.ts'
export { withDecision, purgeDecision, purgeDecisionVersion, decisionData, type DecisionRecord, type DecisionRepository, type DecisionChecks } from './decision.ts'
export { migrateSearch, searchLedger, queryDigest, requestDigest as searchRequestDigest, type SearchRequest, type SearchAttempt, type SearchState, type AttemptState } from './search.ts'
export { archiveAttempts } from './isolation/billing.ts'
export { attachIsolation, checkGate, isolation, touch, bumpScope, bumpHistorySources, type ErasedPart } from './isolation/runtime.ts'
export { dependencyKey } from './isolation/transaction.ts'
