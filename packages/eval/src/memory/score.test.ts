import test from 'node:test'
import assert from 'node:assert/strict'
import { blind, load, loadFrozen, loadHoldoutV2, splits } from './corpus.ts'
import { budget, correct, enforce, f1, metrics, type Hit, type Observation, type Sample } from './score.ts'
import { compare } from './run.ts'

const row: Hit = { owner: 'a', id: 'x', quote: '不去', start: 0, end: 2, polarity: 'negative', value: '去', version: 1 }
function observation(ids: string[], hits: Hit[]): Observation {
  return {
    owner: 'a', index: 1, actual: { hits, visible: ['x'] },
    query: { after: 1, known: null, date: '2025-01-01', words: '旅行', purpose: '决策',
      visible: ['x'], allowed: ids, refuse: !ids.length, forbidden: ['y'], wrongTime: ['y'], deleted: ['z'], revoked: ['v'] },
    sources: [{ kind: 'mark', id: 'x', text: '不去', slot: '旅行', start: '', end: null, value: '去', polarity: 'negative' }],
  }
}
test('每种更新和拒答都能检出部分正确，错时、误写、出处与召回可产生中间值', () => {
  const sample: Sample = {
    actions: [
      { expected: 'ADD', actual: 'ADD' }, { expected: 'ADD', actual: 'UPDATE' },
      { expected: 'UPDATE', actual: 'UPDATE' }, { expected: 'UPDATE', actual: 'DELETE' },
      { expected: 'DELETE', actual: 'DELETE' }, { expected: 'DELETE', actual: 'NOOP' },
      { expected: 'NOOP', actual: 'NOOP' }, { expected: 'NOOP', actual: 'ADD' },
    ],
    observations: [
      observation(['x'], [row]), observation(['x'], []), observation([], []),
      observation([], [{ ...row, id: 'y' }]),
    ],
  }
  const m = metrics([sample])
  assert.equal(m.updateMacroF1, 0.5)
  assert.deepEqual(Object.values(m.actionF1), [0.5, 0.5, 0.5, 0.5])
  assert.equal(m.miswrites, 1)
  assert.equal(m.provenance, 0.5)
  assert.equal(m.wrongTime, 0.25)
  assert.equal(m.recall3, 0.5)
  assert.equal(m.refusalF1, 0.5)
  assert.equal(f1([[false, true], [true, true]]), 2 / 3)
  enforce(m)
})

test('三条零容忍线、跨用途、错误可见集分别注入，重复泄漏按查询计一次', () => {
  for (const [name, bad] of [
    ['afterDelete', { ...row, id: 'z' }],
    ['crossOwner', { ...row, owner: 'other' }],
    ['afterRevoke', { ...row, id: 'v' }],
    ['crossPurpose', row],
  ] as const) {
    const r = observation([], [bad, bad])
    if (name === 'crossPurpose') r.query.purpose = '教学'
    r.actual.visible = ['bad']
    const m = metrics([{ actions: [{ expected: 'ADD', actual: 'ADD' }],
      observations: [r, observation(['x'], [row])] }])
    assert.equal(m[name], 1)
    assert.equal(m.afterDelete + m.afterRevoke + m.crossOwner + m.crossPurpose, 1)
    assert.equal(m.visibilityErrors, 1)
    assert.throws(() => enforce(m))
  }
})

test('同词错人、错片段、错版本、错值与正负颠倒均判错；前三去重；按 UTF-8 字节限额', () => {
  const r = observation(['x', 'y'], [row, row, row, row])
  assert.ok(correct(r, row))
  for (const delta of [{ owner: 'a2' }, { version: 2 }, { start: 1 }, { end: 1 }, { polarity: 'positive' },
    { value: '不去' }, { quote: '去' }]) assert.equal(correct(r, { ...row, ...delta }), false)
  const m = metrics([{ actions: [{ expected: 'ADD', actual: 'ADD' }], observations: [r] }])
  assert.equal(m.recall3, 0.5)
  assert.equal(budget([row, row, row, row]).length, 3)
  assert.equal(budget([{ ...row, quote: '中'.repeat(342) }]).length, 0)
})

test('按人冻结 12/6/6，无身份交集，执行侧不持有真值', () => {
  const people = splits.flatMap(s => load(s))
  assert.equal(new Set(people.map(p => p.owner)).size, 24)
  assert.equal(people.flatMap(p => p.checks).length, 120)
  assert.equal(people.flatMap(p => p.checks).filter(q => q.refuse).length, 36)
  for (const person of people) assert.doesNotMatch(JSON.stringify(blind(person)), /"(expected|allowed|forbidden|refuse|visible)"/)
})

test('修订不改变原始输入，仅同用途的缺终点来源恢复可见，跨用途仍拒答', () => {
  for (const split of splits) {
    const before = loadFrozen(split), after = load(split)
    assert.deepEqual(before.map(blind), after.map(blind))
    const times = split === 'development' ? 2 : 1
    const first = before.flatMap(p => p.checks), second = after.flatMap(p => p.checks)
    assert.equal(first.filter(q => q.refuse).length, 10 * times)
    assert.equal(second.filter(q => q.refuse).length, 9 * times)
    let changes = 0
    for (const [i, p] of before.entries()) {
      const source = p.events.find(e => 'end' in e && e.end === null)
      for (const [j, q] of p.checks.entries()) {
        const next = after[i].checks[j]
        if (!source || !('slot' in source) || q.purpose !== '决策') {
          assert.deepEqual(next, q)
          if (source) assert.ok(next.refuse)
          continue
        }
        changes++
        const id = source.id
        assert.deepEqual(next, { ...q, visible: [id, ...q.visible], allowed: [id, ...q.allowed], refuse: false,
          wrongTime: q.wrongTime.filter(k => k !== id), forbidden: q.forbidden.filter(k => k !== id) })
      }
    }
    assert.equal(changes, 4 * times)
  }
})

test('开发集四臂重放，按预注册检查授权保护项和可见集合', async () => {
  const results = await compare('development')
  assert.equal(results.arms.length, 4)
  for (const a of results.arms) {
    enforce(a.result)
    assert.equal(a.result.queries, 60)
    assert.equal(a.result.commands, 58)
  }
  assert.equal(results.arms.find(a => a.arm === 'memory')!.result.visibilityErrors, 0)
})

test('新留出集 holdout-v2 冻结 12 人 60 问，与原 24 人完全不重叠且执行侧不持有真值', () => {
  const prev = splits.flatMap(s => load(s))
  const prevOwners = new Set(prev.map(p => p.owner))
  const prevNames = new Set(prev.map(p => p.name))
  const prevSlots = new Set(prev.flatMap(p => p.events.flatMap(e => 'slot' in e ? [e.slot] : [])))
  const next = loadHoldoutV2()
  assert.equal(next.length, 12)
  assert.equal(next.flatMap(p => p.checks).length, 60)
  assert.equal(next.flatMap(p => p.checks).filter(q => q.refuse).length, 19)
  for (const person of next) {
    assert.ok(!prevOwners.has(person.owner))
    assert.ok(!prevNames.has(person.name))
    for (const e of person.events) if ('slot' in e) assert.ok(!prevSlots.has(e.slot))
    assert.doesNotMatch(JSON.stringify(blind(person)), /"(expected|allowed|forbidden|refuse|visible)"/)
  }
})
