import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createMemoryRanker } from '../../memory/src/index.ts'
import { run } from '../src/memory/replay.ts'
import { stableIds } from '../src/memory/vector-eval.ts'

test('同分回放跨进程 ID 无关，跨人独立，缓存失效和查询均使用同一映射', async () => {
  async function replay(owner: string) {
    const item = () => ({
      id: randomUUID(), subject: '本人', slot: '同分', unit: '', value: '甲', quote: '选甲', polarity: 'positive' as const,
    })
    const a = item(), b = item()
    const ids: string[][] = []
    const adapter = stableIds(owner, (_q, rows) => {
      ids.push(rows.map(r => r.id))
      return rows.map(r => r.id).sort()
    }, async e => { ids.push(e.factIds) })
    const order = await adapter.ranker('查询', [a, b])
    assert.deepEqual(new Set(order), new Set([a.id, b.id]))
    assert.deepEqual(await adapter.ranker('再查', [b, a]), order)
    await adapter.invalidate({
      owner, eventId: 'event', scope: { matterId: 'm', topic: 1 }, domain: '测试', purpose: '决策',
      consentVersion: 1, factIds: [a.id, randomUUID()], reason: 'delete', decisions: [], targets: ['vector'],
    })
    assert.deepEqual(ids[1], [...ids[0]].reverse())
    assert.deepEqual(ids[2], [ids[0][0]])
    return { aliases: ids[0], aFirst: order[0] === a.id }
  }
  const first = await replay('甲')
  assert.deepEqual(await replay('甲'), first)
  assert.notDeepEqual((await replay('乙')).aliases, first.aliases)
})

test('真实回放端口四条同分取三，重建记忆五次且三个排序臂的入选顺序一致', async () => {
  const date = '2031-01-01'
  const person = {
    owner: 'A', twin: 'B', name: '测试',
    events: [...'甲乙丙丁'].map(value => ({
      kind: 'mark' as const, at: date, id: value, slot: '备选', value, polarity: 'positive' as const,
      start: date, end: null, text: '备选为' + value,
    })),
    checks: [{ after: 4, date, known: null, words: '备选', purpose: '决策' }],
  }
  const twin = { ...person, owner: 'B', twin: 'A' }
  const one = () => new Float32Array([1])
  const encoder = { version: 'constant', dimensions: 1, query: async () => one(),
    documents: async (texts: string[]) => texts.map(one) }
  const orders = new Set<string>()
  for (let repeat = 0; repeat < 5; repeat++) {
    for (const mode of ['lexical', 'vector', 'rrf'] as const) {
      const r = createMemoryRanker(encoder, { mode })
      const out = await run('memory', person, twin, '', stableIds(person.owner, r.rank, r.invalidate))
      assert.equal(out.queries[0].hits.length, 3)
      orders.add(out.queries[0].hits.map(hit => hit.id).join(''))
    }
  }
  assert.equal(orders.size, 1)
})
