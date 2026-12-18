import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { connect } from '@prism/db'
import { fakeEncoder } from '@prism/retrieval'
import { createMemoryRanker } from '../../src/index.ts'
import { migrateMemory, mysqlMemory } from '../../src/mysql.ts'
import { add, allow, at, binding, flag, may } from '../example.ts'
import { fixture } from './shared.ts'

const q = at('2026-05-07')

before(async () => {
  const db = connect()
  try { await migrateMemory(db) } finally { await db.destroy() }
})

test('MySQL · 生产 RRF 排序器显式传入才启用，更正、删除与撤权自动清理向量缓存', async t => {
  const { db, session } = await fixture(t)
  const ranker = createMemoryRanker(fakeEncoder())
  const m = mysqlMemory(db, session, binding, ranker.invalidate)
  await m.grant(0, allow)
  const a = await add(m)
  const hits1 = await m.search('周末', q, ranker.rank)
  assert.deepEqual(hits1.map(h => h.id), a.ids)
  assert.equal(ranker.cacheSize(), 1)

  const b = await m.confirmCorrection(await m.select(['b']), may, a.ids)
  assert.equal(b.action, 'UPDATE')
  assert.equal(ranker.cacheSize(), 0)

  const hits2 = await m.search('周三', q, ranker.rank)
  assert.deepEqual(hits2.map(h => h.id), b.ids)
  assert.equal(ranker.cacheSize(), 1)

  const del = await m.deleteFact(b.consentVersion, b.ids[0], 'all')
  assert.equal(del.action, 'DELETE')
  assert.equal(ranker.cacheSize(), 0)

  const c = await m.add(await m.select(['c']), flag('周五', '2026-05-01', '2026-06-01'))
  assert.equal(c.action, 'ADD')
  const hits3 = await m.search('周五', q, ranker.rank)
  assert.deepEqual(hits3.map(h => h.id), c.ids)
  assert.equal(ranker.cacheSize(), 1)

  await m.grant(c.consentVersion, { ...allow, retain: false })
  assert.equal(ranker.cacheSize(), 0)
  assert.deepEqual(await m.search('周五', q, ranker.rank), [])
})
