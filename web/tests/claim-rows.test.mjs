// 回答下的主张核查：一个「核查 · N 句」小标签，逐句默认收起；逐句标签用大白话区分已核实 / 存疑 / AI 建议 / 信息有待获取，
// 不再一律写「依据不足」。
import assert from 'node:assert/strict'
import { test } from 'node:test'

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 }
const { claimRows, claimLabel } = await import('../src/ui/betaFeatures.ts')

test('问句标「信息有待获取」，即便旧数据里后端给了依据不足', () => {
  assert.equal(claimLabel({ text: '你倾向于回石家庄，主要是因为什么？', verdict: 'insufficient' }).text, '信息有待获取')
  assert.equal(claimLabel({ text: '你更看重什么?', verdict: 'preference' }).text, '信息有待获取')
})

test('建议与判断：没有事实写「AI 建议」，含事实但缺依据写「AI 建议（依据不足）」；核实与冲突分别标出', () => {
  const { rows, contradicted } = claimRows({ verdict: 'contradicted', claims: [
    { text: '建议先去问问学校的入学要求。', verdict: 'preference', reason: 'advice_or_question' },
    { text: '石家庄的房价比北京低一半。', verdict: 'insufficient', reason: 'no_cite' },
    { text: '你家庭年收入45万。', verdict: 'supported', reason: 'ok' },
    { text: '你每月房租3300元。', verdict: 'contradicted', reason: 'number' },
    { text: '你更看重什么？', verdict: 'preference', reason: 'advice_or_question' },
  ] })
  assert.deepEqual(rows.map(r => r.label.text), ['AI 建议', 'AI 建议（依据不足）', '已核实', '存疑', '信息有待获取'])
  assert.equal(contradicted, 1)
})
