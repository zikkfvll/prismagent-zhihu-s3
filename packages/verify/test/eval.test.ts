import assert from 'node:assert/strict'
import test from 'node:test'
import { counts, paired, quoteExists, resample } from '../eval/run.ts'

test('错放、误拦、偏好和扰动互不借分母，语境错放单列', () => {
  const passed = { id: 'a', verdict: 'supported', reason: 'verified_supported', ms: 1 } as const
  const failed = { id: 'b', verdict: 'insufficient', reason: 'quote_not_found', ms: 1 } as const
  const stats = counts([
    { ...passed, category: 'context_mismatch' }, { ...passed, category: 'contradicted' },
    { ...failed, category: 'insufficient' }, { ...failed, category: 'supported' },
    { ...failed, category: 'preference', verdict: 'non_factual' },
    { ...failed, category: 'negation' }, { ...passed, category: 'number' },
  ])
  assert.deepEqual(stats, {
    falseAccept: [2, 3], falseBlock: [1, 1], contextFalseAccept: [1, 1], sourceCoverage: [2, 4],
    preference: [1, 1], number: [0, 1], direction: [0, 0], time: [0, 0], negation: [1, 1],
  })
})

test('同材料配对，计数先加总再求比，完整版减对照，零分母不充作零分', () => {
  const result = paired([[1, 2], [0, 1]], [[2, 2], [1, 1]], [[0, 0], [1, 1]])
  assert.equal(result.rate, 1)
  assert.equal(result.fullMinusArm, -2 / 3)
  assert.deepEqual(result.difference95, [-0.9875, -0.5125])
  const missing = paired([[0, 0], [1, 1]], [[0, 0], [0, 1]], [[0, 0], [0, 1]])
  assert.equal(missing.valid, 1)
  assert.deepEqual(missing.difference95, [1, 1])
  const empty = paired([[0, 0]], [[0, 0]], [[0]])
  assert.equal(empty.rate, null)
  assert.deepEqual(empty.ci95, [null, null])
  assert.throws(() => paired([[0, 1]], [[1, 2]], [[0]]))
})

test('固定种子整组重抽 2,000 次，所有指标复用下标', () => {
  const panels = resample(12)
  assert.equal(panels.length, 2000)
  assert.ok(panels.every(ids => ids.length === 12 && ids.every(id => id >= 0 && id < 12)))
  assert.deepEqual(panels, resample(12))
  assert.throws(() => resample(1))
})

test('预登记基线只核存在，多处命中仍放行，空引用和任一缺失不放行', () => {
  const snapshot = { s: { version: 1, sourceId: 'd', text: '明天明天' } }
  const claim = { id: '1', text: '后天', cites: [{ ref: 's', quote: '明天' }] }
  assert.equal(quoteExists(claim, snapshot).verdict, 'supported')
  for (const cites of [[], [{ ref: 's', quote: '' }], [...claim.cites, { ref: 'x', quote: '明天' }]]) {
    assert.equal(quoteExists({ ...claim, cites }, snapshot).verdict, 'insufficient')
  }
})
