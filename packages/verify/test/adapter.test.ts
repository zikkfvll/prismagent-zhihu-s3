import assert from 'node:assert/strict'
import test from 'node:test'
import { claimChecker } from '../src/index.ts'

const evidence = { ref: 's1', sourceId: 'source', version: 1, text: '记录：限额为100元。', quote: '限额为100元' }
const input = {
  segment: { text: '限额为100元。', cites: ['s1'] },
  evidences: [evidence],
  signal: new AbortController().signal,
}

test('交付段核查只输出结论和正文偏移，不回传证据、归属或费用', async () => {
  assert.deepEqual(await claimChecker(input), { verdict: 'supported' })
  const changed = { text: '限额为200元。', cites: ['s1'] }
  assert.deepEqual(await claimChecker({ ...input, segment: changed }), {
    verdict: 'contradicted', flaggedSpans: [{ start: 3, end: 7 }],
  })
  const preference = { text: '我更喜欢安静。', cites: [] }
  assert.deepEqual(await claimChecker({ ...input, segment: preference }), { verdict: 'preference' })
})

test('缺失、重号、过期或引句不存在不放行，取消不产出结论', async () => {
  for (const evidences of [[], [evidence, evidence], [{ ...evidence, currentVersion: 2 }], [{ ...evidence, quote: '不存在' }]]) {
    assert.equal((await claimChecker({ ...input, evidences })).verdict, 'insufficient')
  }
  const { quote, ...slice } = evidence
  assert.equal((await claimChecker({ ...input, evidences: [slice] })).verdict, 'supported')
  await assert.rejects(claimChecker({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('交付端口拒绝显式版本回退、非法版本、空片段与重复引用', async () => {
  const invalid = [
    { version: 2, currentVersion: 1 }, { currentVersion: 0 }, { currentVersion: NaN },
    { version: -1 }, { version: 0 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    { ref: '' }, { sourceId: ' ' }, { text: ' ' }, { quote: '' },
  ]
  for (const fields of invalid) {
    assert.equal((await claimChecker({ ...input, evidences: [{ ...evidence, ...fields }] })).verdict, 'insufficient')
  }
  for (const segment of [{ ...input.segment, text: ' ' }, { ...input.segment, cites: ['s1', 's1'] }]) {
    assert.equal((await claimChecker({ ...input, segment })).verdict, 'insufficient')
  }
})
