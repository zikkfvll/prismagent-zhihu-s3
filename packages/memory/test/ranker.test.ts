import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeEncoder, type Encoder } from '@prism/retrieval'
import { createMemoryRanker, day, type RankItem } from '../src/index.ts'
import { add, allow, at, binding, example, first, may } from './example.ts'
import { laboratory } from './support.ts'

function countingEncoder(version = 'test-encoder@v1') {
  const base = fakeEncoder()
  let versionNow = version
  const docCalls: string[][] = []
  const queryCalls: string[] = []
  const encoder: Encoder = {
    get version() { return versionNow },
    dimensions: base.dimensions,
    async query(text) {
      queryCalls.push(text)
      return base.query(text)
    },
    async documents(texts) {
      docCalls.push([...texts])
      return base.documents(texts)
    },
  }
  return {
    encoder,
    docCalls,
    queryCalls,
    setVersion(next: string) { versionNow = next },
  }
}

function controlledEncoder(vectors: Record<string, number[]>, version = 'controlled@v1') {
  const dims = 4
  const unitVec = (nums: number[]) => {
    const norm = Math.hypot(...nums)
    return new Float32Array(nums.map(n => n / norm))
  }
  let docBatches = 0
  const encoder: Encoder = {
    version,
    dimensions: dims,
    async query(text) { return unitVec(vectors['q:' + text] ?? [1, 0, 0, 0]) },
    async documents(texts) {
      docBatches++
      return texts.map(t => {
        for (const [k, v] of Object.entries(vectors)) {
          if (!k.startsWith('q:') && t.includes(k)) return unitVec(v)
        }
        return unitVec([0, 0, 0, 1])
      })
    },
  }
  return { encoder, docBatches: () => docBatches }
}

const item = (id: string, slot: string, value: string, quote: string): Readonly<RankItem> => Object.freeze({
  id, subject: '本人', slot, value, unit: '', polarity: 'positive', quote,
})

test('两路词法 BM25 与向量内积按 RRF k=60 融合并取前三条', async () => {
  // 词法命中 b、a；向量最偏 c、b -> RRF 让两路都靠前的 b 排第一，并截断至前 3
  const { encoder } = controlledEncoder({
    'q:通勤方式': [1, 0, 0, 0],
    '地铁': [0.85, 0.52, 0, 0],
    '校车': [0.55, 0.83, 0, 0],
    '班车接驳': [0.99, 0.14, 0, 0],
    '午饭': [0.05, 0.99, 0, 0],
  })
  const items = [
    item('a', '通勤方式', '校车', '关于通勤方式我偶尔坐校车。'),
    item('b', '通勤方式', '地铁', '我的通勤方式选地铁。'),
    item('c', '出行偏好', '班车接驳', '上下班坐园区班车接驳最省心。'),
    item('d', '午餐习惯', '午饭', '中午在食堂吃午饭。'),
  ]
  const rrf = createMemoryRanker(encoder, { mode: 'rrf', limit: 3 })
  const vec = createMemoryRanker(encoder, { mode: 'vector', limit: 3 })
  const lex = createMemoryRanker(encoder, { mode: 'lexical', limit: 3 })
  const rrfIds = await rrf.rank('通勤方式', items)
  const vecIds = await vec.rank('通勤方式', items)
  const lexIds = await lex.rank('通勤方式', items)
  assert.deepEqual(vecIds, ['c', 'b', 'a'])
  assert.deepEqual(lexIds, ['b', 'a'])
  // b: 1/61 + 1/62, a: 1/62 + 1/63, c: 1/61, d: 1/64 -> RRF 前三为 ['b', 'a', 'c']
  assert.deepEqual(rrfIds, ['b', 'a', 'c'])
  assert.equal(rrfIds.length, 3)
  assert.deepEqual(await rrf.rank('   ', items), [])
  assert.deepEqual(await rrf.rank('通勤方式', []), [])
})

test('向量缓存键包含内容哈希与编码器版本，内容或版本变化后绝不命中旧向量', async () => {
  const spy = countingEncoder('bge@rev-a')
  const ranker = createMemoryRanker(spy.encoder)
  const a1 = item('f1', '到岗日', '周末', '本学期只有周末能到岗。')
  const a2 = item('f2', '地点', '东楼', '我的地点选东楼。')

  await ranker.rank('到岗日', [a1, a2])
  assert.equal(spy.docCalls.length, 1)
  assert.equal(spy.docCalls[0].length, 2)
  assert.equal(ranker.cacheSize(), 2)

  // 同 ID 同内容同版本：完全命中缓存，不再编码文档
  await ranker.rank('地点', [a1, a2])
  assert.equal(spy.docCalls.length, 1)

  // 同 ID 内容变化：内容哈希变化，必须重新编码该条
  const a1Changed = item('f1', '到岗日', '周三', '从五月起周三也能到岗。')
  await ranker.rank('到岗日', [a1Changed, a2])
  assert.equal(spy.docCalls.length, 2)
  assert.equal(spy.docCalls[1].length, 1)
  assert.ok(spy.docCalls[1][0].includes('周三'))

  // 同 ID 同内容但编码器版本变化：全部失效重算
  spy.setVersion('bge@rev-b')
  await ranker.rank('到岗日', [a1Changed, a2])
  assert.equal(spy.docCalls.length, 3)
  assert.equal(spy.docCalls[2].length, 2)
})

test('接入 memoryFor 后，更正、删除、撤权失效事件立即清掉对应向量缓存且按 eventId 去重', async () => {
  const spy = countingEncoder('bge@rev-1')
  const ranker = createMemoryRanker(spy.encoder)
  const { lab } = example()
  const m = lab.open('own', binding, ranker.invalidate)
  await m.grant(0, allow)
  const q = at('2026-05-06')

  // 新增并检索 -> 写入缓存
  const a = await add(m, 'a', first)
  const hits1 = await m.search('周末到岗', q, ranker.rank)
  assert.deepEqual(hits1.map(h => h.id), a.ids)
  assert.equal(ranker.cacheSize(), 1)

  // 更正 -> 触发 correct 失效事件，清掉旧 fact 缓存
  const b = await m.confirmCorrection(await m.select(['b']), may, a.ids)
  assert.equal(b.action, 'UPDATE')
  assert.equal(ranker.cacheSize(), 0)

  // 重新检索更正后的新 fact -> 写入新缓存
  const hits2 = await m.search('周三到岗', q, ranker.rank)
  assert.deepEqual(hits2.map(h => h.id), b.ids)
  assert.equal(ranker.cacheSize(), 1)

  // 删除 -> 触发 delete 失效事件，清掉缓存
  const del = await m.deleteFact(b.consentVersion, b.ids[0], 'all')
  assert.equal(del.action, 'DELETE')
  assert.equal(ranker.cacheSize(), 0)

  // 新增另一条后撤权 -> 触发 revoke 失效事件，清掉缓存
  const c = await m.add(await m.select(['c']), {
    ref: 'm1', quote: '只有周五', shared: true,
    label: { subject: '本人', slot: '到岗', value: '周五', polarity: 'positive', dates: { from: '2026-04-01', until: '2026-06-01' } },
  })
  assert.equal(c.action, 'ADD')
  await m.search('周五', q, ranker.rank)
  assert.equal(ranker.cacheSize(), 1)
  await m.grant(c.consentVersion, { ...allow, retain: false })
  assert.equal(ranker.cacheSize(), 0)

  // 重复投递相同 eventId 幂等无副作用
  const event = {
    eventId: 'evt-dup-1', owner: 'own', domain: '实习', purpose: '筛选', scope: binding.scope,
    consentVersion: 99, reason: 'delete' as const, factIds: ['x1'], decisions: [], targets: ['vector'] as const,
  }
  await ranker.rank('测试', [item('x1', '槽', '值', '原话')])
  assert.equal(ranker.cacheSize(), 1)
  await ranker.invalidate(event)
  assert.equal(ranker.cacheSize(), 0)
  await ranker.rank('测试', [item('x1', '槽', '值', '原话')])
  await ranker.invalidate(event)
  assert.equal(ranker.cacheSize(), 1)
})

test('异步编码期间发生撤权或删除时，不将已失效向量回填缓存且搜索返回空', async () => {
  const base = fakeEncoder()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const slowEncoder: Encoder = {
    version: 'slow@v1',
    dimensions: base.dimensions,
    query: t => base.query(t),
    async documents(texts) {
      entered.resolve()
      await release.promise
      return base.documents(texts)
    },
  }
  const ranker = createMemoryRanker(slowEncoder)
  const lab = laboratory(day('2026-04-04'))
  lab.seed('own', binding.scope, [{ id: 'a', version: 1, role: 'user', text: '本学期只有周末能到岗。' }])
  const m = lab.open('own', binding, ranker.invalidate)
  await m.grant(0, allow)
  const saved = await m.add(await m.select(['a']), first)
  assert.equal(saved.action, 'ADD')

  const pending = m.search('周末', at('2026-05-06'), ranker.rank)
  await entered.promise
  await m.deleteFact(1, saved.ids[0], 'all')
  release.resolve()
  assert.deepEqual(await pending, [])
  assert.equal(ranker.cacheSize(), 0)
})
