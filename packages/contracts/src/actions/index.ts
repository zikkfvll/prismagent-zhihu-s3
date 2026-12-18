import { arr, bool, compile, int, lit, nullable, obj, oneOf, opt, str, union, unknown, type Static } from '@earendil-works/pi-schema'

export const text = str({ pattern: '\\S' })
const refs = (minItems = 0) => arr(text, { minItems, uniqueItems: true })
export const quote = obj({ ref: text, quote: text })
export type Quote = Static<typeof quote>

export const operation = union([
  obj({ op: lit('add_route'), label: text, from: quote }),
  obj({ op: lit('rename_route'), route: text, label: text, from: quote }),
  obj({ op: lit('withdraw_route'), route: text, from: quote }),
  obj({ op: lit('set_lean'), route: text, from: quote }),
  obj({ op: lit('add_reason'), text, route: opt(text), from: quote }),
  obj({ op: lit('set_fact'), slot: text, value: text, from: quote }),
  obj({ op: lit('mark'), slot: text, status: oneOf(['none', 'unsure']), from: quote }),
  obj({
    op: lit('add_condition'), name: text, values: arr(text, { minItems: 2, maxItems: 2, uniqueItems: true }),
    routes: refs(1), from: opt(quote),
  }),
  obj({
    op: lit('add_gap'), kind: oneOf(['vague', 'conflict', 'assumption', 'crux']),
    about: refs(), question: text, basis: quote,
  }),
  obj({ op: lit('resolve_gap'), gap: text, status: oneOf(['resolved', 'declined']), from: quote }),
  obj({ op: lit('add_note'), text, about: opt(text), from: quote }),
])
export type Operation = Static<typeof operation>
export const boundaryOperation = union([
  obj({ op: lit('record_correction'), subject: text, old_value: text, new_value: text, slot: opt(oneOf(['lean', 'limit', 'deadline', 'experience'])), target_id: opt(text), from: quote }),
  obj({ op: lit('record_refusal'), topic: text, from: quote }),
  obj({ op: lit('reopen_refusal'), refusal_id: text, scope: oneOf(['full', 'partial']), remaining_topic: opt(text), speaker: lit('self'), explicit_affirmative_consent: lit(true), from: quote }),
])
export type BoundaryOperation = Static<typeof boundaryOperation>
export type ChatOperation = Operation | BoundaryOperation
const segment = obj({ cites: refs(), text: str({ pattern: '\\S', maxLength: 300 }) })
export const validSegment = compile(segment)
export type Segment = Static<typeof segment>
const boundaryShape = obj({
  corrections: arr(obj({ subject: text, old: text, new: text, slot: opt(nullable(text)), target_id: opt(nullable(text)), from: quote })),
  refusals: arr(obj({ topic: text, from: quote })),
  reopened: arr(obj({ refusal_id: text, scope: oneOf(['full','partial']), remaining_topic: opt(nullable(text)),
    speaker: text, explicit_affirmative_consent: bool(), from: quote })),
  stop_asking: bool(),
})
const bit = oneOf([0, 1]), flags = {
  st: bit, sr: oneOf(['ok','historical_contrast','negated_old','different_item','stale_as_current']),
  rf: bit, rr: oneOf(['ok','unrelated_topic','asks_refused_topic']),
}
// 对话旁路的 JSON 合同独立于原生动作目录。常规操作逐条另验，不能因坏候选丢掉拒谈。
export const sideSchema = obj({ boundaries: boundaryShape, ops: arr(unknown()) })
export const guardSchema = obj({
  s: arr(obj({ i: int(), f: bit, ...flags, hq: bit, hr: oneOf(['ok','implicit_ask','third_party_draft','quoted_question']) })),
  q: nullable(obj({ ot: bit, na: bit, qr: oneOf(['ok','off_topic','not_a_question','third_party_draft','quoted_question','unnatural']), ...flags })),
  fq: nullable(obj(flags)), ro: arr(obj({ id: text, ok: bit, r: oneOf(['ok','denied_by_user','third_party','hypothetical','irrelevant_quote','uncertain']) })),
})
export const rewriteSchema = obj({ segments: arr(segment, { minItems: 1, maxItems: 4 }), question: nullable(text) })
export const chatJSON = { side: compile(sideSchema), guard: compile(guardSchema), rewrite: compile(rewriteSchema) }
export type SideResult = Static<typeof sideSchema>
export type GuardResult = Static<typeof guardSchema>
const boundaryOp = compile(boundaryOperation)
export function parseBoundaryOp(v: unknown): BoundaryOperation {
  if (!boundaryOp.check(v) || (v.op === 'record_correction' && !!v.slot === !!v.target_id)
    || (v.op === 'reopen_refusal' && v.scope === 'partial' && !v.remaining_topic)) throw new Error('invalid_operations')
  return v
}

export const permission = union([
  obj({
    purpose: lit('search'), reason: text,
    search: obj({ queries: refs(1), platforms: arr(oneOf(['zhihu', 'web']), { minItems: 1, uniqueItems: true }) }),
  }),
  obj({
    purpose: lit('start_task'), reason: text,
    task: obj({ goal: text, tier: oneOf(['quick', 'standard', 'deep']), plan: refs(1) }),
  }),
  obj({ purpose: lit('use_memory'), reason: text, memory: obj({ items: refs(1) }) }),
  obj({ purpose: lit('read_history'), reason: text, history: obj({ versions: refs(1) }) }),
])
export const steps = arr(obj({ id: text, goal: text, status: oneOf(['todo', 'doing', 'done', 'dropped']) }), { minItems: 1 })
export const next = arr(obj({ label: text, command: oneOf(['open_lab', 'open_board', 'start_task']) }), { uniqueItems: true })
export const parameters = {
  answer: obj({ cites: refs(), text, next: opt(next) }),
  ask_user: obj({
    question: text, why: text, fills: text, options: arr(obj({ text, exclusive: bool() }), { maxItems: 4 }), multi: bool(),
  }),
  request_permission: permission,
  propose: obj({ ops: arr(operation, { minItems: 1, maxItems: 8, uniqueItems: true }) }),
  plan: obj({ steps, change_reason: opt(text) }),
  report: obj({
    summary: text, findings: arr(obj({ text, cites: refs(), confidence: oneOf(['verified', 'partial', 'unverified']) })),
    open_questions: refs(),
  }),
  delegate: obj({ expert: lit('research'), goal: text, inputs: refs(1) }),
  read_source: obj({ ref: text }),
  search_materials: obj({ query: str({pattern:'\\S',maxLength:256}) }),
  locate_quote: quote,
}

function call<N extends keyof typeof parameters>(name: N) {
  return obj({ name: lit(name), args: parameters[name] })
}
export const actionSchema = union([
  call('answer'), call('ask_user'), call('request_permission'), call('propose'),
  call('plan'), call('report'), call('delegate'),
])
export const readSchema = union([call('read_source'), call('locate_quote'), call('search_materials')])
export type Action = Static<typeof actionSchema>
export type ReadCall = Static<typeof readSchema>
export type ToolCall = Action | ReadCall
export type Mode = 'chat' | 'task'

const action = compile(actionSchema)
const read = compile(readSchema)

function distinct(values: readonly string[]) {
  return new Set(values.map(value => value.trim())).size === values.length
}

function target(op: Operation) {
  switch (op.op) {
    case 'set_lean': return 'slot:lean'
    case 'set_fact':
    case 'mark': return 'slot:' + op.slot
    case 'rename_route':
    case 'withdraw_route': return 'route:' + op.route
    case 'add_route': return 'label:' + op.label
    case 'add_condition': return 'condition:' + op.name
    case 'resolve_gap': return 'gap:' + op.gap
  }
}

function checkOps(ops: Operation[]) {
  const targets = ops.map(target).filter((key): key is string => key !== undefined)
  if (!distinct(targets) || ops.some(op => op.op === 'add_condition' && !distinct(op.values))) {
    throw new Error('invalid_operations')
  }
}

// 这里只检查结构和不依赖上下文的约束。原话、归属、授权、版本、疑问和进展由调用方在副本上重验。
export function parseAction(value: unknown): Action {
  if (!action.check(value)) throw new Error('invalid_action')
  if (value.name === 'propose') checkOps(value.args.ops)
  if (value.name === 'ask_user' && !distinct(value.args.options.map(option => option.text))) throw new Error('duplicate_option')
  if (value.name === 'plan' && !distinct(value.args.steps.map(step => step.id))) throw new Error('duplicate_step')
  if (value.name === 'report' && value.args.findings.some(f => f.confidence === 'verified' && !f.cites.length)) {
    throw new Error('missing_citation')
  }
  return value
}

export function parseRead(value: unknown): ReadCall {
  if (!read.check(value)) throw new Error('invalid_read')
  return value
}

export function disposition(name: ToolCall['name'], mode: Mode): 'continue' | 'end' | 'pause' | 'denied' {
  switch (name) {
    case 'answer': return mode === 'chat' ? 'end' : 'denied'
    case 'report': return mode === 'task' ? 'end' : 'denied'
    case 'ask_user':
    case 'request_permission': return mode === 'task' ? 'pause' : 'end'
    case 'plan': return mode === 'task' ? 'continue' : 'denied'
    default: return 'continue'
  }
}

export function parseBatch(values: readonly unknown[], mode: Mode): ToolCall[] {
  if (!Array.isArray(values) || !values.length || values.length > 4) throw new Error('invalid_batch_size')
  const calls = Array.from(values, (value, index) => {
    const call = read.check(value) ? parseRead(value) : parseAction(value)
    const effect = disposition(call.name, mode)
    if (effect === 'denied') throw new Error('invalid_mode')
    if (effect !== 'continue' && index !== values.length - 1) throw new Error('terminal_not_last')
    return call
  })
  checkOps(calls.flatMap(call => call.name === 'propose' ? call.args.ops : []))
  return calls
}
