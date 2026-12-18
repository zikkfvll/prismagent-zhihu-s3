import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { connect } from '@prism/db'
import { migrateRetrieval } from '@prism/retrieval'
import { listMaterials, materialCommand, readMaterial, withMaterials } from '../src/adapters/materials.ts'

test('本地关键字只读授权材料，撤掉一份保留另一份，临时来源离开回调即清空',async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrateRetrieval(db)
  const scope = {userId:randomUUID(),matterId:'file',topicRevision:1}
  const first = '当地博物馆周二闭馆，周三开放。'
  const write = async () => {}
  await materialCommand(db,scope,{kind:'material_add',requestId:'first',text:first},write)
  await materialCommand(db,scope,{kind:'material_add',requestId:'second',text:'桥梁维修通知。'},write)
  const controller = new AbortController()
  const tmp = [{id:'temporary',kind:'web' as const,version:1,text:'外部博物馆仅限预约。'}]
  const card = await withMaterials(db,scope,controller.signal,tmp,async m => {
    const a = await m.searchMaterials('博物馆')
    assert.equal(a.rerank,'off')
    assert.equal(a.hits.length,2)
    assert.deepEqual(a.hits.map(h => h.ref),['s1','s2'])
    assert.deepEqual((await m.searchMaterials('博物馆')).hits,a.hits)
    assert.equal(await m.verify(db,m.rows.map(r => r.evidence!)),true)
    return m
  })
  assert.equal((await listMaterials(db,scope)).length,2)
  assert.equal((await listMaterials(db,{...scope,userId:randomUUID()})).length,0)
  assert.equal(card.rows.length,0)
  await assert.rejects(card.searchMaterials('博物馆'))
  await materialCommand(db,scope,{kind:'material_delete',id:'first'},write)
  assert.equal(await readMaterial(db,scope,'first',1),null)
  assert.equal(await readMaterial(db,scope,'second',1),'桥梁维修通知。')
})
