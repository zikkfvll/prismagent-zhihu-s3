import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import type { Env } from '../../../src/env'
import { MIGRATIONS, ensureSchema } from '../../../src/store/schema'
import { dropAnswerFromBackground, saveAnswerSlot, saveNote } from '../../../src/modules/b2/checklist'

const matters = (env as unknown as Env).MATTERS

test('0011 保留原行，升级失败可回滚，旧数据不猜来源；直记覆盖时清空记录，随事项清理', async () => {
  await runInDurableObject(matters.getByName('source-upgrade'), async (_, { storage }) => {
    const sql = storage.sql, tx = <T>(work: () => T) => storage.transactionSync(work)
    for (const m of MIGRATIONS.filter(m => m.version <= 10)) {
      sql.exec(m.sql)
      sql.exec('INSERT OR IGNORE INTO schema_migration VALUES(?,?,1)', m.version, m.name)
    }
    sql.exec(`INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at)
      VALUES('m','u','比较方案','比较方案','research',1,1);
      INSERT INTO message(message_id,matter_id,role,kind,text,created_at,updated_at)
      VALUES('a','m','user','answer','我有经验',1,1),('b','m','user','answer','只在周末做过',2,2);
      INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,note_status,updated_at)
      VALUES('m','experience','曾经参与；仅限周末','confirmed','note','b','answered',2)`)
    const fail = { exec(query: string, ...args: unknown[]) {
      if (query.startsWith('INSERT OR IGNORE INTO schema_migration') && args[0] === 11) throw Error('0011 interrupted')
      return sql.exec(query, ...args as SqlStorageValue[])
    } }
    expect(() => ensureSchema(fail, 3, tx)).toThrow('0011 interrupted')
    expect(sql.exec('PRAGMA table_info(checklist_item)').toArray().map(r => r.name)).not.toContain('background_sources_json')
    expect(ensureSchema(sql, 4, tx)).toBe(11)
    expect(ensureSchema(sql, 5, tx)).toBe(11)
    const row = () => sql.exec('SELECT value_text,source_message_id,background_sources_json FROM checklist_item').one()
    expect(row()).toEqual({ value_text: '曾经参与；仅限周末', source_message_id: 'b', background_sources_json: null })
    expect(dropAnswerFromBackground(sql, 'm', 'a', 6)).toContain('复核')
    expect(row().value_text).toBe('仅限周末')
    expect(sql.exec("SELECT text FROM message WHERE message_id='a'").one().text).toBe('我有经验')
    saveNote(sql, 'm', { slot: 'experience', value: '现在负责维护', status: 'answered', source_message_id: 'a' }, 7)
    expect(row().value_text).toBe('仅限周末；现在负责维护')
    expect(row().background_sources_json).toBe('[["b"],["a"]]')
    saveAnswerSlot(sql, 'm', 'experience', '直接填写；第二部分', 'b', 8)
    expect(row().background_sources_json).toBeNull()
    expect(dropAnswerFromBackground(sql, 'm', 'b', 9)).toBeUndefined()
    expect(sql.exec('SELECT * FROM checklist_item').toArray()).toEqual([])
    saveNote(sql, 'm', { slot: 'experience', value: '此前做过', status: 'answered', source_message_id: 'a' }, 10)
    expect(row().background_sources_json).toBe('[["a"]]')
    expect(sql.exec('PRAGMA foreign_key_check').toArray()).toEqual([])
    await storage.deleteAll()
    expect(ensureSchema(sql, 11, tx)).toBe(11)
    expect(sql.exec('SELECT background_sources_json FROM checklist_item').toArray()).toEqual([])
  })
})
