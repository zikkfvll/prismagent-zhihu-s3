import { disposition, parseBatch, parseBoundaryOp } from '@prism/contracts/actions'
import { locateQuote } from '@prism/tools/registry'
import { actionCost } from '../budget.ts'
import type { ResolvedSource, RunProfile, StepUpdate } from '../ports.ts'
import { digest, type Message, type OperationRecord } from './driver.ts'

const boundaryKinds = new Set(['record_correction', 'record_refusal', 'reopen_refusal'])
export function opObjectKey(runId: string, step: number, opNo: number, op: OperationRecord) {
  if (op.op === 'revoke_ledger') return String(op.args.target_object_key)
  if (op.op === 'set_lean') return digest(['slot', 'lean'])
  if (op.op === 'set_fact' || op.op === 'mark') return digest(['slot', op.args.slot])
  if (op.op === 'resolve_gap') return digest(['gap', op.args.gap])
  if (op.op === 'record_correction') return op.args.slot ? digest(['correction', 'slot', op.args.slot]) : digest(['correction', op.args.target_id])
  if (op.op === 'record_refusal' && op.source) return digest(['refusal', op.source.id, op.source.start, op.source.end, op.args.topic])
  if (op.op === 'reopen_refusal') return String(op.args.refusal_id)
  return digest([runId, step, opNo])
}

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function only(value: object, ...keys: string[]) {
  return Object.keys(value).every(k => keys.includes(k))
}

export function sourceIds(update: StepUpdate, resolved?: readonly ResolvedSource[]) {
  // 只为受限批次预取当前版本，非法批次仍须进入只结算路径。
  try {
    const ids = actionCost(update.actions) ? update.actions.flatMap(a => a.kind === 'propose' ? a.ops.flatMap(op =>
      object(op) && object(op.source) && typeof op.source.id === 'string' ? [op.source.id] : []) : []) : []
    for (const s of resolved ?? []) if (!s.kind) ids.push(s.id)
    return [...new Set(ids)].sort()
  } catch {
    return []
  }
}

// 自新向旧检查真实引用链。消息改版使本次修订失效，用户撤销则禁止越过该修订恢复旧说法。
export function liveRevision(key: string, versions: { revision: number, source?: ResolvedSource }[], messages: Map<string, Message>) {
  for (const {revision,source} of versions) {
    if (!source) return
    if (messages.get(source.id)?.version === source.version) return { ...source, objectKey:key, revision }
  }
}
export function verifyResolvedSources(sources: ResolvedSource[], messages: Map<string, Message>, ledger: Map<string, ResolvedSource>) {
  return sources.every(s => {
    const live = messages.get(s.id)
    return !!live && live.version === s.version && typeof s.quote === 'string' && !!s.quote.trim() &&
      Number.isSafeInteger(s.start) && s.start >= 0 && s.end === s.start + s.quote.length &&
      live.text.slice(s.start, s.end) === s.quote && only(s,'id','version','quote','start','end','objectKey','revision') &&
      (s.objectKey === undefined ? s.revision === undefined : ledger.has(s.objectKey) && digest(ledger.get(s.objectKey)) === digest(s))
  })
}

function operation(value: unknown, messages: Map<string, Message>, mode: RunProfile['mode']): OperationRecord | null {
  if (!object(value)) return null
  const { source, effects, op, ...args } = value
  if (typeof op !== 'string' || !Array.isArray(effects) || !effects.length || effects.length > 2) return null
  if (boundaryKinds.has(op) && mode !== 'chat') return null
  const result: OperationRecord = { op, args, effects: [] }
  if (object(source)) {
    const { id, version, start, end, quote } = source
    if (!only(source, 'id', 'version', 'start', 'end', 'quote') || typeof id !== 'string' || typeof quote !== 'string') return null
    const live = messages.get(id)
    if (!live || version !== live.version) return null
    const offsets = locateQuote(live.text, quote)
    if (offsets.start !== start || offsets.end !== end) return null
    result.source = { id, version, ...offsets }
  } else if (op !== 'add_condition' || source !== undefined) return null

  if ('from' in args || 'basis' in args) return null
  const required = new Set([op === 'add_gap' || op === 'resolve_gap' ? 'gap' : 'content'])
  if (op === 'add_reason' && args.route) required.add('assignment')
  for (const effect of effects) {
    if (!object(effect) || !only(effect, 'part', 'mode')) return null
    const { part, mode: em } = effect
    if ((part !== 'content' && part !== 'assignment' && part !== 'gap') || (em !== 'direct' && em !== 'confirm')
      || !required.delete(part)) return null
    const confirm = part === 'assignment' || ['add_route', 'rename_route', 'withdraw_route', 'add_condition'].includes(op)
    if (confirm && em !== 'confirm') return null
    if ((op === 'record_refusal' || op === 'reopen_refusal') && em !== 'direct') return null
    result.effects.push({ part, mode: em })
  }
  return required.size ? null : result
}

// 在事务内以已解析的真实 ID 重建 #7 形状，只用于结构校验，不把 from / basis 代号存档。
function forValidation({ op, args, source }: OperationRecord) {
  const origin = source ? { [op === 'add_gap' ? 'basis' : 'from']: { ref: source.id, quote: source.quote } } : {}
  return { op, ...args, ...origin }
}

// checkActions 已核对授权和业务语义。提交端再核对来源、整批约束和下一状态。
export function checkedEffects(update: StepUpdate, profile: RunProfile, messages: Map<string, Message>) {
  try {
    const { next, actions, notes } = update
    if (!only(update, 'next', 'actions', 'notes') || !actionCost(actions) || !Array.isArray(notes)
      || notes.some(n => !only(n, 'callId', 'text') || typeof n.callId !== 'string' || typeof n.text !== 'string'
        || n.callId === 'task-pin' || n.callId === 'task-spec')) return null
    const operations: OperationRecord[] = []
    const calls: unknown[] = []
    for (const action of actions) {
      if (action.kind === 'propose') {
        if (!only(action, 'kind', 'ops') || !action.ops.length || action.ops.length > 8) return null
        const regular = []
        for (const value of action.ops) {
          const item = operation(value, messages, profile.mode)
          if (!item) return null
          operations.push(item)
          const shaped = forValidation(item)
          if (boundaryKinds.has(item.op)) parseBoundaryOp(shaped)
          else regular.push(shaped)
        }
        if (regular.length) calls.push({ name: 'propose', args: { ops: regular } })
      } else if (action.kind === 'tool') {
        if (!only(action, 'kind', 'name', 'args', 'callId') || !action.callId.trim()
          || (action.name !== 'read_source' && action.name !== 'locate_quote' &&
            !(action.name === 'search_materials' && profile.mode === 'chat'))) return null
        calls.push({ name: action.name, args: action.args })
      } else {
        if (!only(action, 'kind', 'payload') || action.kind === 'delegate') return null
        calls.push({ name: action.kind, args: action.payload })
      }
    }
    const checked = calls.length ? parseBatch(calls, profile.mode) : []
    if (!checked.length && (!operations.length || profile.mode !== 'chat')) return null
    const plans = checked.filter(a => a.name === 'plan')
    if (plans.length > 1) return null
    const last = checked.at(-1)
    const stop = last ? disposition(last.name, profile.mode) : 'continue'
    if (stop === 'pause' && last) {
      if (next.status !== 'paused' || !only(next, 'status', 'pause') || !only(next.pause, 'action', 'payload')
        || next.pause.action !== last.name || digest(next.pause.payload) !== digest(last.args)) return null
    } else if (!only(next, 'status') || (stop === 'end' ? next.status !== 'done'
      : next.status !== 'running')) return null
    return { operations, plan: plans[0]?.args.steps.map(s => s.goal) }
  } catch {
    return null
  }
}
