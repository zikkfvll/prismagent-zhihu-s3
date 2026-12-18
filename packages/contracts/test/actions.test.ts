import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { disposition, parseAction, parseBatch, parseRead } from '@prism/contracts/actions'
import { decodeCalls, deepSeekTools } from '@prism/contracts/actions/deepseek'

const from = { ref: 'm3', quote: '周六做访谈' }
const answer = { name: 'answer', args: { cites: ['m3'], text: '可以先问同学。' } }
const ask = {
  name: 'ask_user', args: { question: '周六有空吗？', why: '安排访谈', fills: 'g2', options: [], multi: false },
}
const propose = (...ops: unknown[]) => ({ name: 'propose', args: { ops } })
const note = { op: 'add_note', from, text: '周六做访谈' }
const plan = { name: 'plan', args: { steps: [{ id: 'p1', goal: '核对时间', status: 'todo' }] } }
const report = { name: 'report', args: { summary: '未查证', findings: [], open_questions: ['时间是否可用'] } }
const delegate = { name: 'delegate', args: { expert: 'research', goal: '核对时间', inputs: ['s1'] } }
const permissions = [
  { purpose: 'search', reason: '核对方法', search: { queries: ['访谈'], platforms: ['zhihu', 'web'] } },
  { purpose: 'start_task', reason: '分步核对', task: { goal: '核对方法', tier: 'standard', plan: ['查资料'] } },
  { purpose: 'use_memory', reason: '参考偏好', memory: { items: ['p1'] } },
  { purpose: 'read_history', reason: '比较版本', history: { versions: ['h1'] } },
]
const permit = { name: 'request_permission', args: permissions[0] }
const condition = { op: 'add_condition', name: '时间', values: ['有空', '没空'], routes: ['r1'] }
const ops = [
  { op: 'add_route', label: '访谈', from },
  { op: 'rename_route', route: 'r1', label: '访谈', from },
  { op: 'withdraw_route', route: 'r2', from },
  { op: 'set_lean', route: 'r1', from },
  { op: 'add_reason', text: '有空', from }, { op: 'add_reason', text: '有空', route: 'r1', from },
  { op: 'set_fact', slot: 'time', value: '周六', from },
  { op: 'mark', slot: 'lean', status: 'none', from },
  condition, { ...condition, from },
  { op: 'add_gap', kind: 'vague', about: ['r1'], question: '几点？', basis: from },
  { op: 'resolve_gap', gap: 'g1', status: 'declined', from },
  note, { ...note, about: 'r1' },
]
function native(name: string, args: unknown, index = 0) {
  return { name, argsJson: JSON.stringify(args), index, callId: 'call-' + index }
}
function decode(name: string, args: unknown) {
  return decodeCalls([native(name, args)], name === 'plan' || name === 'report' ? 'task' : 'chat')[0].call
}

test('七个动作、三个只读工具和十一种结构化操作在严格参数和领域层之间往返', () => {
  for (const op of ops) assert.deepEqual(decode('propose', propose(op).args), propose(op))
  for (const call of [ask, report, delegate, { name: 'read_source', args: { ref: 's1' } }, { name: 'locate_quote', args: from }]) {
    assert.deepEqual(decode(call.name, call.args), call)
  }
  assert.deepEqual(decode('answer', { ...answer.args, next: [] }), answer)
  const next = [{ label: '去看板', command: 'open_board' }]
  assert.deepEqual(decode('answer', { ...answer.args, next }), { ...answer, args: { ...answer.args, next } })
  for (const request of permissions) assert.deepEqual(decode(permit.name, { request }), { name: permit.name, args: request })
  assert.deepEqual(decode('plan', { ...plan.args, change: { kind: 'initial' } }), plan)
  const change_reason = '增加核对'
  assert.deepEqual(decode('plan', { ...plan.args, change: { kind: 'revision', change_reason } }),
    { name: 'plan', args: { ...plan.args, change_reason } })
})

test('严格模式对象必填且闭合，不下发数组约束或版本，回答先 cites 后 text', () => {
  function inspect(node: Record<string, unknown>) {
    for (const k of Object.keys(node)) assert.ok(['type', 'properties', 'required', 'additionalProperties', 'anyOf', 'items', 'enum', 'pattern'].includes(k))
    if (node.type === 'object') {
      const properties = node.properties as Record<string, Record<string, unknown>>
      assert.deepEqual(node.required, Object.keys(properties))
      assert.equal(node.additionalProperties, false)
      Object.values(properties).forEach(inspect)
    }
    if (node.items) inspect(node.items as Record<string, unknown>)
    if (Array.isArray(node.anyOf)) node.anyOf.forEach(inspect)
  }
  assert.equal(deepSeekTools.length, 10)
  assert.equal(decode('search_materials',{query:'本地材料'}).name,'search_materials')
  for (const args of [{query:''},{query:'x'.repeat(257)},{query:'资料',scope:'伪造'}]) {
    assert.throws(() => decode('search_materials',args))
  }
  for (const { function: fn } of deepSeekTools) {
    assert.equal(fn.strict, true)
    assert.equal(fn.parameters.type, 'object')
    inspect(fn.parameters)
    if (fn.name === 'answer') assert.deepEqual(fn.parameters.required, ['cites', 'text', 'next'])
  }
  assert.throws(() => decode('answer', answer.args), /strict/)
  assert.throws(() => decode('plan', { ...plan.args, change: { kind: 'revision' } }))
  assert.throws(() => decode(permit.name, { request: { ...permissions[0], memory: { items: ['p1'] } } }))
})

test('未知动作、旧格式、用户命令、嵌套身份与权限、供应商用量和伪造偏移不可进入动作', () => {
  for (const value of [
    null, {}, { ...answer, v: 1 }, { ...answer, owner: 'u' }, { ...answer, args: { text: ' ', cites: [] } },
    ...['preview', 'finish', 'grant', 'confirm_candidate', 'constructor', '__proto__'].map(name => ({ ...answer, name })),
    ...['owner', 'confirmed', 'grant', 'id', 'version', 'start', 'end'].map(key => propose({ ...note, from: { ...from, [key]: 1 } })),
    { ...delegate, args: { ...delegate.args, maxMicroCny: 1 } }, { ...delegate, args: { ...delegate.args, inputs: ['s1', 's1'] } },
    { ...ask, args: { ...ask.args, options: [{ text: '是', exclusive: true, grant: 'yes' }] } },
    propose({ op: 'add_note', text: '无原话' }), propose({ op: 'resolve_gap', gap: 'g2', status: 'dismissed', from }),
    propose({ op: 'add_gap', kind: 'missing', about: [], question: '几点', basis: from }),
    propose({ op: 'withdraw_route', label: '新名', from, route: 'r2' }),
    { ...report, args: { ...report.args, findings: [{ text: '查证', confidence: 'verified', cites: [] }] } },
  ]) assert.throws(() => parseAction(value))
  assert.throws(() => parseRead({ name: 'read_source', args: { ref: 's1', url: 'other' } }))
  assert.throws(() => decode('constructor', {}), /unknown_tool/)
  assert.throws(() => decode('propose', { ops: [{ ...note, from: { ...from, confirmed: true } }] }))
})

test('本地限制选项、操作、二值条件、步骤代号和同一目标的冲突', () => {
  const options = Array.from({ length: 5 }, (_, i) => ({ text: String(i), exclusive: true }))
  const notes = Array.from({ length: 9 }, (_, i) => ({ ...note, text: String(i) }))
  assert.doesNotThrow(() => decode('ask_user', { ...ask.args, options: options.slice(0, 4) }))
  assert.doesNotThrow(() => decode('propose', { ops: notes.slice(0, 8) }))
  assert.throws(() => decode('ask_user', { ...ask.args, options }))
  assert.throws(() => decode('ask_user', { ...ask.args, options: [options[0], { text: '0', exclusive: false }] }))
  for (const values of [[], ['A'], ['A', 'A'], ['A', ' A '], ['A', 'B', 'C']]) {
    assert.throws(() => decode('propose', { ops: [{ ...condition, values }] }))
  }
  for (const list of [[], notes, [note, note]]) assert.throws(() => decode('propose', { ops: list }))
  assert.throws(() => parseBatch([propose(ops[3]), propose(ops[7])], 'chat'), /operations/)
  assert.throws(() => parseAction({ ...plan, args: { steps: [...plan.args.steps, ...plan.args.steps] } }), /duplicate_step/)
})

test('对话结束与任务暂停分开，最多四个，结束动作唯一且最后，只有附带动作也合法', () => {
  for (const call of [ask, permit]) {
    assert.equal(disposition(call === ask ? 'ask_user' : 'request_permission', 'chat'), 'end')
    assert.equal(disposition(call === ask ? 'ask_user' : 'request_permission', 'task'), 'pause')
    assert.doesNotThrow(() => parseBatch([plan, call], 'task'))
  }
  const read = { name: 'read_source', args: { ref: 's1' } }
  assert.doesNotThrow(() => parseBatch([propose(note), read, delegate, report], 'task'))
  assert.doesNotThrow(() => parseBatch([propose(note)], 'chat'))
  for (const calls of [[], [ask, answer], [answer, delegate], [report], [plan], [read, read, read, read, answer]]) {
    assert.throws(() => parseBatch(calls, 'chat'))
  }
  assert.throws(() => parseBatch([answer], 'task'))
  assert.throws(() => parseBatch([ask, report], 'task'))
})

test('原生调用按 index 恢复次序，保留 ID，拒绝重复、缺号及损坏的参数', () => {
  const a = native('propose', propose(note).args)
  const b = native('ask_user', ask.args, 1)
  assert.deepEqual(decodeCalls([b, a], 'chat').map(v => [v.callId, v.call.name]), [['call-0', 'propose'], ['call-1', 'ask_user']])
  for (const calls of [[b], [a, a], [a, { ...b, callId: a.callId }], [{ ...a, argsJson: '{' }]]) {
    assert.throws(() => decodeCalls(calls, 'chat'))
  }
})

test('E01–E10 逐件、逐轮核对《05》§2.1 原话和旧标注', () => {
  const read = (path: string) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
  const archived = read('docx/重构/05_旧版复现实录.md').split('### 2.1')[1].split('```json')[1].split('```')[0]
  const cases = JSON.parse(read('eval/fixtures/v1/cases.json'))
  assert.deepEqual(cases, JSON.parse(archived))
  assert.equal(cases.length, 10)
  for (const [i, item] of cases.entries()) {
    assert.equal(item.id, 'E' + String(i + 1).padStart(2, '0'))
    assert.equal(item.turns.length, 4)
    assert.equal(item.blocked.length, 4)
  }
})
