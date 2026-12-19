// 实验室分析的模板句：自设条件的取值说明不再出现「当前 X，按自设条件检验。。」这类多余空格和双句号。
import assert from 'node:assert/strict'
import { test } from 'node:test'
const { basisSentence } = await import('../src/ui/labText.ts')
const { V2LabCheckCustom } = await import('@prism/shared/domain/lab')

const variable = { id: 'v1', label: '新公司试用期能否转正', kind: 'binary', options: ['能转正', '有风险'], rule: { routeIds: ['a'], operator: 'equals', target: 0 } }

test('自设二选一条件：括号里的说明和分析句都通顺，没有多余空格和双句号', () => {
  const risk = V2LabCheckCustom(variable, 1)
  assert.equal(risk.state, 'no')
  assert.equal(risk.text, '新公司试用期能否转正 · 选择「能转正」')
  assert.equal(risk.context, '本次设定为「有风险」')
  const sentence = basisSentence(V2LabCheckCustom(variable, 0).context)
  assert.equal(sentence, '这一判断基于本次设定的「能转正」。')
  for (const text of [risk.context, sentence]) {
    assert.doesNotMatch(text, /。。|当前 |按自设条件检验|\s，/)
  }
  assert.equal(basisSentence(V2LabCheckCustom(variable, null).context), '这一判断需要先为这一项设定取值。')
})

test('其他推演依据仍写成「依赖本次设定的 A 为 B」，并去掉结尾多余标点', () => {
  assert.equal(basisSentence('每周可投入小时 · 20 小时。'), '这一判断依赖本次设定的每周可投入小时为20 小时。')
  assert.equal(basisSentence(''), '')
})
