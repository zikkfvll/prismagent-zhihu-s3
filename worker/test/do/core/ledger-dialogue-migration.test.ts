import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Env } from '../../../src/env'
import { projectKnown, projectKnownNotes, projectMatter } from '../../../src/modules/b1/core/projection'
import { projectRouteLedger } from '../../../src/modules/b5/route-ledger'
import { ensureSchema, MIGRATIONS } from '../../../src/store/schema'

const matters = (env as unknown as Env).MATTERS

function seedV8(sql: SqlStorage) {
  for (const migration of MIGRATIONS.filter(m => m.version <= 8)) {
    sql.exec(migration.sql)
    sql.exec('INSERT OR IGNORE INTO schema_migration VALUES(?,?,1)', migration.version, migration.name)
  }
  sql.exec(`INSERT INTO matter_state
      (matter_id,user_id,topic,original_topic,topic_revision,scenario,seq_high,lab_ready,created_at,updated_at)
    VALUES('m','u','问卷和公开数据怎么选','比较研究方法',3,'research',6,1,1,1);
    INSERT INTO message(message_id,matter_id,role,kind,text,created_at,updated_at)
    VALUES ('intro','m','user','intro','比较研究方法',1,1),
           ('reason','m','user','answer','我能联系上受访者',2,2),
           ('limit','m','user','answer','没有特别的限制',3,3),
           ('deadline','m','user','answer','还不确定什么时候截止',4,4);
    INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,note_status,updated_at)
    VALUES ('m','topic','问卷和公开数据怎么选','confirmed','claim_edit',NULL,NULL,1),
           ('m','lean','倾向问卷','confirmed','answer',NULL,NULL,2),
           ('m','reason','我能联系上受访者','confirmed','note','reason','answered',2),
           ('m','limit','没有特别的限制','confirmed','note','limit','none',3),
           ('m','deadline','还不确定什么时候截止','confirmed','note','deadline','unsure',4),
           ('m','experience','去年做过问卷','confirmed','answer',NULL,NULL,4);
    INSERT INTO matter_route
      (route_id,matter_id,label,status,origin,topic_revision,sort_order,created_at,updated_at)
    VALUES ('a','m','问卷','accepted','user',2,0,1,1), ('b','m','公开数据','accepted','user',3,1,1,1);
    INSERT INTO lab_route(route_id,matter_id,sort_order,created_at,updated_at)
    VALUES ('a','m',0,1,1), ('b','m',1,1,1);
    INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,sort_order,created_at,updated_at)
    VALUES ('explicit','m','a','便于直接收集输入','user',0,1,1),
           ('unlinked','m',NULL,'还想兼顾时间','user',1,1,1);
    INSERT INTO lab_condition
      (condition_id,matter_id,label,value_a,value_b,origin,sort_order,in_lab,created_at,updated_at)
    VALUES ('permit','m','样本许可','已有','待确认','direct',0,1,1,1);`)
}

it('0008 升级到 0009 后，七槽位、原话出处、未关联理由和实验编号原样可读', async () => {
  await runInDurableObject(matters.getByName('l3-upgrade'), (_, { storage }) => {
    const { sql } = storage
    seedV8(sql)
    const rows = sql.exec("SELECT slot,value_text,note_status,source_message_id FROM checklist_item WHERE status='confirmed'").toArray()
    const routes = sql.exec("SELECT label FROM matter_route WHERE status='accepted' ORDER BY sort_order,route_id").toArray()
    const known = { ...Object.fromEntries(rows.map(row => [row.slot,row.value_text])),
      routes: routes.map(route => route.label).join(' / ') }
    const notes = Object.fromEntries(rows.filter(row => row.note_status).map(row =>
      [row.slot, { status: row.note_status, source: row.source_message_id }]))
    expect(ensureSchema(sql, 10, work => storage.transactionSync(work))).toBe(10)
    expect(projectKnown(sql, 'm')).toEqual(known)
    expect(projectKnownNotes(sql, 'm')).toEqual(notes)
    expect(projectMatter(sql, 'm', 6)).toMatchObject({
      topicRevision: 3, topicBasis: { revision: 1, needsReframe: false, labBasedOnOldTopic: false },
      routes: [{ id: 'a', text: '问卷' }, { id: 'b', text: '公开数据' }],
      reasons: expect.arrayContaining([{ id: 'explicit', route: 'a' }, { id: 'unlinked', route: '' }]
        .map(reason => expect.objectContaining(reason))),
      conditions: [expect.objectContaining({ id: 'permit', values: ['已有', '待确认'] })],
    })
    expect(projectRouteLedger(sql, 'm').every(route => !route.basedOnOldTopic)).toBe(true)
    expect(sql.exec('SELECT route_id,topic_revision FROM matter_route ORDER BY route_id').toArray()).toEqual([
      { route_id: 'a', topic_revision: 1 }, { route_id: 'b', topic_revision: 1 },
    ])
    expect(sql.exec('SELECT event_floor_seq,seq_high FROM matter_state').one()).toEqual({ event_floor_seq: 7, seq_high: 6 })
    expect(sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
  })
})

it('0009 能初始化空库', async () => {
  await runInDurableObject(matters.getByName('l3-empty'), (_, { storage }) => {
    expect(ensureSchema(storage.sql, 1, work => storage.transactionSync(work))).toBe(10)
    expect(storage.sql.exec('SELECT * FROM checklist_item').toArray()).toEqual([])
    expect(storage.sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
  })
})

it('0009 写版本时被中断会原子回滚，重新升级后保留旧笔记', async () => {
  await runInDurableObject(matters.getByName('l3-rollback'), (_, { storage }) => {
    const { sql } = storage
    seedV8(sql)
    const before = sql.exec("SELECT * FROM checklist_item ORDER BY slot").toArray()
    const tx = <T>(work: () => T) => storage.transactionSync(work)
    const interrupted = { exec(query: string, ...args: unknown[]) {
      if (query.startsWith('INSERT OR IGNORE INTO schema_migration') && args[0] === 9) throw Error('0009 interrupted')
      return sql.exec(query, ...args as SqlStorageValue[])
    } }
    expect(() => ensureSchema(interrupted, 2, tx)).toThrow('0009 interrupted')
    expect(sql.exec('SELECT MAX(version) AS version FROM schema_migration').one().version).toBe(8)
    expect(sql.exec('SELECT * FROM checklist_item ORDER BY slot').toArray()).toEqual(before)
    expect(ensureSchema(sql, 3, tx)).toBe(10)
    expect(projectKnown(sql, 'm').reason).toBe('我能联系上受访者')
    expect(sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
  })
})
