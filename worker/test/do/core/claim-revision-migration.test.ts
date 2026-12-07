import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import type { Env } from '../../../src/env'
import { MIGRATIONS, ensureSchema } from '../../../src/store/schema'

const matters = (env as unknown as Env).MATTERS
const version = (sql: SqlStorage) => sql.exec('SELECT MAX(version) AS version FROM schema_migration').one().version
const columns = (sql: SqlStorage) => sql.exec('PRAGMA table_info(evidence_relation)').toArray().map(row => row.name)

function legacy(sql: SqlStorage) {
  for (const migration of MIGRATIONS.filter(m => m.version <= 6)) {
    sql.exec(migration.sql)
    sql.exec('INSERT OR IGNORE INTO schema_migration VALUES(?,?,1)', migration.version, migration.name)
  }
  sql.exec(`INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at)
    VALUES('m','u','比较宠物','比较宠物','research',1,1);
    INSERT INTO strata_node(node_id,matter_id,layer,origin,depth,status,visibility,text,original_text,revision,created_at,updated_at)
    VALUES('unchanged','m','claim','user','surface','accepted','visible','养狗',NULL,1,1,1),
          ('edited','m','claim','user','surface','edited','visible','养马','养猫',2,1,1);
    INSERT INTO material_source(source_id,matter_id,platform,retrieved_at,fetch_status,created_at,updated_at)
    VALUES('s','m','web',1,'not_fetched',1,1);
    INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,created_at,updated_at)
    VALUES('e','m','s','summary_only',1,1);
    INSERT INTO evidence_relation(relation_id,matter_id,evidence_id,claim_node_id,relation,review_status,created_at)
    VALUES('r1','m','e','unchanged','supports','valid',1),('r2','m','e','edited','supports','valid',1);
    INSERT INTO lab_route(route_id,matter_id,text,origin,sort_order,created_at,updated_at)
    VALUES('route','m','养狗','board',0,1,1);
    INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,node_id,sort_order,created_at,updated_at)
    VALUES('reason','m','route','旧的理由','node','edited',0,1,1);
    INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,sort_order,created_at,updated_at)
    VALUES('condition','m','时间','有','无','user',0,1,1);
    INSERT INTO reason_condition VALUES('reason','condition',0);
    INSERT INTO message(message_id,matter_id,role,kind,text,place,created_at,updated_at)
    VALUES('message','m','user','answer','新的理由','chat',1,1);
    INSERT INTO pending_change(change_id,matter_id,from_reason_id,from_text,to_text,quote,source_message_id,status,created_at)
    VALUES('change','m','reason','旧的理由','新的理由','新的理由','message','pending',1);`)
}

test('0007 升级 0006，保留关系与理由外键，只补可证明的版本', async () => {
  await runInDurableObject(matters.getByName('claim-revision-upgrade'), (_, ctx) => {
    const sql = ctx.storage.sql, tx = <T>(work: () => T) => ctx.storage.transactionSync(work)
    legacy(sql)
    expect(ensureSchema(sql, 2, tx)).toBe(10)
    expect(sql.exec('SELECT relation_id,claim_revision FROM evidence_relation ORDER BY relation_id').toArray()).toEqual([
      { relation_id: 'r1', claim_revision: 1 }, { relation_id: 'r2', claim_revision: null },
    ])
    expect(sql.exec('SELECT route_id FROM lab_reason').one().route_id).toBeNull()
    expect(sql.exec('SELECT reason_id FROM reason_condition').one().reason_id).toBe('reason')
    expect(sql.exec('SELECT from_reason_id FROM pending_change').one().from_reason_id).toBe('reason')
    expect(sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
    expect(ensureSchema(sql, 3, tx)).toBe(10)
  })
})

test('0007 空库初始化', async () => {
  await runInDurableObject(matters.getByName('claim-revision-empty'), (_, ctx) => {
    expect(ensureSchema(ctx.storage.sql, 1, work => ctx.storage.transactionSync(work))).toBe(10)
    expect(columns(ctx.storage.sql)).toContain('claim_revision')
  })
})

test('0007 写版本前失败时回滚，重试可正常升级', async () => {
  await runInDurableObject(matters.getByName('claim-revision-rollback'), (_, ctx) => {
    const sql = ctx.storage.sql, tx = <T>(work: () => T) => ctx.storage.transactionSync(work)
    legacy(sql)
    const fail = { exec(query: string, ...args: unknown[]) {
      if (query.startsWith('INSERT OR IGNORE INTO schema_migration') && args[0] === 7) throw Error('migration interrupted')
      return sql.exec(query, ...args as SqlStorageValue[])
    } }
    expect(() => ensureSchema(fail, 2, tx)).toThrow('migration interrupted')
    expect(version(sql)).toBe(6)
    expect(columns(sql)).not.toContain('claim_revision')
    expect(sql.exec('SELECT from_reason_id FROM pending_change').one().from_reason_id).toBe('reason')
    expect(ensureSchema(sql, 3, tx)).toBe(10)
  })
})
