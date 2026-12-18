import { expect, it } from 'vitest'
import { fallbackQuestion } from '@prism/shared/domain/rules'
import { sampleOutput } from '../../../src/ai/fake'
import { validationContext, type RunSpec } from '../../../src/ai/attempt'

const topic = '计划一次远行'
const question = (slot: 'limit' | 'deadline') => fallbackQuestion(topic, {}, slot).title
const transcript = [
  { role: 'ai', turn: 1, text: question('limit') },
  { role: 'user', turn: 1, text: '只能坐火车', id: 'first' },
  { role: 'ai', turn: 2, text: question('deadline') },
  { role: 'user', turn: 2, text: '周六前', id: 'last' },
] as const

it.each([
  ['first', 'limit', '只能坐火车'],
  ['last', 'deadline', '周六前'],
])('未指定槽位时，%s 的提问与原话都按本轮消息编号定位', (utteranceId, slot, text) => {
  const spec: RunSpec = { kind: 'A1', chat: true, runId: 'r', promptVersion: 'v1', instructions: '', task: '',
    state: { topic, utteranceId, understanding: 40 }, transcript, blocks: [],
    manifest: { messages: ['first', 'last'], materials: [], references: [], profiles: [], nodes: [] } }
  expect(validationContext(spec).sources.said).toEqual([text])
  expect(sampleOutput(spec)).toMatchObject({ notes: [{ slot, value: text, source_message_id: utteranceId }] })
})
