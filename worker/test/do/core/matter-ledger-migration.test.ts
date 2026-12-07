import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import type { Env } from '../../../src/env'
import { projectClues, projectLabInputs } from '../../../src/modules/b1/core/projection'
import { exportMatter } from '../../../src/modules/b1/lifecycle/export'
import { MIGRATIONS, ensureSchema } from '../../../src/store/schema'

const matters = (env as unknown as Env).MATTERS

function seedV7(sql: SqlStorage) {
  for (const migration of MIGRATIONS.filter(m => m.version <= 7)) {
    sql.exec(migration.sql)
    sql.exec('INSERT OR IGNORE INTO schema_migration VALUES(?,?,1)', migration.version, migration.name)
  }
  sql.exec(`INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,seq_high,lab_setup_json,created_at,updated_at)
    VALUES('m','u','比较宠物','比较宠物','research',5,'{"routes":[]}',1,1);
    INSERT INTO message(message_id,matter_id,role,kind,text,created_at,updated_at)
    VALUES('said','m','user','answer','养狗或养猫',1,1);
    INSERT INTO strata_node(node_id,matter_id,layer,kind,origin,depth,status,text,is_lean,created_at,updated_at)
    VALUES('dog-node','m','claim','route','user','surface','accepted','养狗',1,1,1),
          ('cat-node','m','claim','route','user','surface','accepted','养猫',1,1,1),
          ('ai-node','m','claim','route','ai','middle','accepted','养兔',0,1,1);
    INSERT INTO lab_route(route_id,matter_id,text,node_id,origin,sort_order,created_at,updated_at)
    VALUES('dog','m','养狗','dog-node','board',0,1,1);
    INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,sort_order,created_at,updated_at)
    VALUES('linked','m','dog','已养过狗','user',0,1,1),('unlinked','m',NULL,'偏好小动物','user',1,1,1);
    INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,sort_order,created_at,updated_at)
    VALUES('review/time','m','每周能否安排足够的时间照顾宠物','成立','不成立','direct',0,1,1);
    INSERT INTO reason_condition VALUES('linked','review/time',0);
    INSERT INTO pending_change(change_id,matter_id,from_reason_id,from_text,to_text,quote,source_message_id,status,created_at)
    VALUES('change','m','linked','已养过狗','需要更多时间','需要更多时间','said','pending',1);`)
}

test('0008 沿用旧路线和条件编号，迁移理由外键与游标', async () => {
  await runInDurableObject(matters.getByName('ledger-upgrade'), (_, { storage }) => {
    const sql = storage.sql
    seedV7(sql)
    const oldNodes = sql.exec("SELECT node_id AS nodeId,text FROM strata_node WHERE matter_id='m' AND kind='route' ORDER BY node_id").toArray()
    const oldRoutes = sql.exec("SELECT route_id AS routeId,text FROM lab_route WHERE matter_id='m' ORDER BY route_id").toArray()
    expect(ensureSchema(sql, 2, work => storage.transactionSync(work))).toBe(10)
    expect(sql.exec('SELECT DISTINCT text FROM strata_node WHERE route_id IS NOT NULL').toArray()).toEqual([{text:'路线'}])
    const clues = projectClues(sql, 'm')
    const exported = exportMatter(sql, 'm')
    for (const { nodeId, text } of oldNodes) {
      expect(clues).toContainEqual(expect.objectContaining({id:nodeId,text}))
      expect(exported.nodes).toContainEqual(expect.objectContaining({nodeId,text}))
    }
    const lab = projectLabInputs(sql, 'm')
    for (const route of oldRoutes) {
      expect(lab.routes).toContainEqual(expect.objectContaining({id:route.routeId,text:route.text}))
      expect(exported.routes).toContainEqual(expect.objectContaining(route))
    }
    expect(sql.exec('SELECT route_id,status,is_lean FROM matter_route ORDER BY route_id').toArray()).toEqual([
      {route_id:'ai-node',status:'candidate',is_lean:0}, {route_id:'cat-node',status:'accepted',is_lean:0},
      {route_id:'dog',status:'accepted',is_lean:1},
    ])
    expect(sql.exec("SELECT route_id FROM strata_node WHERE node_id='dog-node'").one().route_id).toBe('dog')
    expect(sql.exec('SELECT route_id FROM lab_reason ORDER BY reason_id').toArray()).toEqual([{route_id:'dog'},{route_id:null}])
    expect(sql.exec('SELECT from_reason_id FROM pending_change').one().from_reason_id).toBe('linked')
    expect(sql.exec('SELECT condition_id FROM reason_condition').one().condition_id).toBe('review/time')
    expect(sql.exec('SELECT label,detail FROM lab_condition').one()).toMatchObject({detail:'每周能否安排足够的时间照顾宠物'})
    expect(sql.exec('SELECT COUNT(*) AS n FROM condition_effect').one().n).toBe(0)
    expect(sql.exec('SELECT event_floor_seq,lab_setup_json FROM matter_state').one()).toEqual({event_floor_seq:6,lab_setup_json:null})
    expect(sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
  })
})

test('0008 可初始化空库，旧库升级失败会整体回滚', async () => {
  await runInDurableObject(matters.getByName('ledger-empty'), (_, { storage }) => {
    expect(ensureSchema(storage.sql, 1, work => storage.transactionSync(work))).toBe(10)
    expect(storage.sql.exec('SELECT * FROM matter_route').toArray()).toEqual([])
  })
  await runInDurableObject(matters.getByName('ledger-rollback'), (_, { storage }) => {
    const sql = storage.sql, tx = <T>(work: () => T) => storage.transactionSync(work)
    seedV7(sql)
    const interrupted = { exec(query: string, ...args: unknown[]) {
      if (query.startsWith('INSERT OR IGNORE INTO schema_migration') && args[0] === 8) throw Error('migration interrupted')
      return sql.exec(query, ...args as SqlStorageValue[])
    } }
    expect(() => ensureSchema(interrupted, 2, tx)).toThrow('migration interrupted')
    expect(sql.exec('SELECT MAX(version) AS version FROM schema_migration').one().version).toBe(7)
    expect(sql.exec('SELECT text FROM lab_route').one().text).toBe('养狗')
    expect(ensureSchema(sql, 3, tx)).toBe(10)
    expect(sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
  })
})
