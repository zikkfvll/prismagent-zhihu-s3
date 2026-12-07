// T-BOARD DB-19：evidence_relation.headline_text 用顺序迁移加入；旧库升级保留原关系，空库初始化直接带列。
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { MIGRATIONS, ensureSchema } from '../../../src/store/schema'

const matters = (env as unknown as Env).MATTERS
const columns = (sql: SqlStorage) => sql.exec('PRAGMA table_info(evidence_relation)').toArray().map(row => String(row.name))

test.each([4, 5])('旧库从版本 %d 升级：新增可空 headline_text，原有关系保留', async version => {
  await runInDurableObject(matters.getByName('headline-upgrade-' + uuidv7()), (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    for (const migration of MIGRATIONS.filter(m => m.version <= version)) {
      sql.exec(migration.sql)
      sql.exec('INSERT OR IGNORE INTO schema_migration VALUES(?,?,?)', migration.version, migration.name, now)
    }
    expect(columns(sql)).not.toContain('headline_text')
    sql.exec(`INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at)
      VALUES('m','u','要不要转产品','要不要转产品','career',?,?)`, now, now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,origin,depth,status,visibility,text,created_at,updated_at)
      VALUES('c','m','claim','user','surface','candidate','visible','转产品',?,?)`, now, now)
    sql.exec(`INSERT INTO material_source(source_id,matter_id,platform,retrieved_at,fetch_status,is_sample,created_at,updated_at)
      VALUES('s','m','zhihu',?,'not_fetched',0,?,?)`, now, now, now)
    sql.exec(`INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,is_sample,created_at,updated_at)
      VALUES('e','m','s','summary_only',0,?,?)`, now, now)
    sql.exec(`INSERT INTO evidence_relation(relation_id,matter_id,evidence_id,claim_node_id,relation,supports_text,review_status,created_at)
      VALUES('r','m','e','c','supports','旧的支持说明','valid',?)`, now)
    const transaction = <T>(work: () => T): T => ctx.storage.transactionSync(work)
    expect(ensureSchema(sql, now, transaction)).toBe(10)
    expect(columns(sql)).toContain('headline_text')
    expect(sql.exec('SELECT relation,supports_text,headline_text FROM evidence_relation').one())
      .toEqual({ relation: 'supports', supports_text: '旧的支持说明', headline_text: null })
    expect(sql.exec('SELECT version,name FROM schema_migration WHERE version=6').one())
      .toEqual({ version: 6, name: '0006_evidence_headline' })
    expect(ensureSchema(sql, now, transaction)).toBe(10)
  })
})

test('空库初始化直接得到 headline_text', async () => {
  await runInDurableObject(matters.getByName('headline-fresh-' + uuidv7()), (_, ctx) => {
    expect(ensureSchema(ctx.storage.sql, Date.now(), work => ctx.storage.transactionSync(work))).toBe(10)
    expect(columns(ctx.storage.sql)).toContain('headline_text')
  })
})
