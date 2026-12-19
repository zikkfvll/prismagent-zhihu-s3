// 回答下的主张核查：只给一个汇总标签；追问/建议不列；只有存疑（与依据冲突）时默认展开逐句明细。
import assert from 'node:assert/strict'
import { test } from 'node:test'

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 }
const { claimRows } = await import('../src/ui/betaFeatures.ts')

test('问句即便后端给了依据不足（旧数据），页面也不列，汇总按剩余句子重算', () => {
  const rows = claimRows({ verdict: 'insufficient', claims: [
    { text: '你倾向于回石家庄，主要是因为什么？', verdict: 'insufficient', reason: 'no_cite' },
    { text: '建议先去问问学校的入学要求。', verdict: 'preference', reason: 'advice_or_question' },
  ] })
  assert.equal(rows.verdict, 'preference')
  assert.deepEqual(rows.flagged, [])
})

test('有事实句依据不足时列出该句；有冲突时汇总为存疑', () => {
  const insufficient = claimRows({ verdict: 'insufficient', claims: [
    { text: '石家庄的房价比北京低一半。', verdict: 'insufficient', reason: 'no_cite' },
    { text: '你家庭年收入45万。', verdict: 'supported', reason: 'ok' },
    { text: '你更看重什么？', verdict: 'preference', reason: 'advice_or_question' },
  ] })
  assert.equal(insufficient.verdict, 'insufficient')
  assert.deepEqual(insufficient.flagged.map(c => c.text), ['石家庄的房价比北京低一半。'])
  const contradicted = claimRows({ verdict: 'contradicted', claims: [
    { text: '你每月房租3300元。', verdict: 'contradicted', reason: 'number' },
    { text: '石家庄的房价比北京低一半。', verdict: 'insufficient', reason: 'no_cite' },
  ] })
  assert.equal(contradicted.verdict, 'contradicted')
  assert.equal(contradicted.flagged.length, 2)
})
