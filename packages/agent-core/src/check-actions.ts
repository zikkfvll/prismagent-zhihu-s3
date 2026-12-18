import { createHash } from 'node:crypto'
import { disposition, type Action, type ReadCall } from '@prism/contracts/actions'
import { decodeCalls } from '@prism/contracts/actions/deepseek'
import { freezeRefs, requireAction, visibleTools } from '@prism/tools/registry'
import { recheckContext, sameScope, type Context } from './context.ts'
import { checkAction, checkTool, toolScope, type PolicyContext } from './policy.ts'
import type { CheckedAction, NativeCall, RunProfile, StepUpdate } from './ports.ts'
import { projection } from './project.ts'

export type Authority = Omit<PolicyContext, 'nowMs' | 'readableRefs' | 'askable' | 'ready' | 'maxImpact' | 'suggestStop'> & {
  matterVersion: number
  readableIds?: readonly string[]
  history?: Readonly<Record<string, string>>
}
export type EndAction = Extract<Action, { name: 'answer' | 'ask_user' | 'request_permission' | 'report' }>
export interface ToolIdentity { name: string, digest: string, resultVersion: number }
interface Checks {
  intermediate?: boolean
  retry?: boolean
  plan?: readonly string[]
  completed?: readonly string[]
  previous?: readonly ToolIdentity[]
}

function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child)
    Object.freeze(value)
  }
  return value
}

export function forReview(a: Authority, nowMs: number, askable: readonly string[], review: Context['review']): PolicyContext & Authority {
  return { ...a, nowMs, askable, maxImpact: review.maxImpact, ready: review.ready, suggestStop: review.stop, readableRefs: [] }
}

export function bindTurn(input: Context, profile: RunProfile, matterVersion: number,
  authority: () => Authority, now: () => number) {
  const { reader, ...data } = input
  const context = Object.freeze({ ...immutable(structuredClone(data)), reader })
  profile = immutable(structuredClone(profile))
  const { invocation, purpose, sources } = context
  function policy() {
    const a = authority()
    const nowMs = now()
    if (!sameScope(context.scope, a.scope) || a.matterVersion !== matterVersion || a.grantVersion !== context.grantVersion
      || a.role !== 'main' || !(a.remainingActions > 0) ||
      context.dependencies.some(r => r.expiresAtMs !== undefined && r.expiresAtMs <= nowMs ||
        (r.kind === 'memory' || r.kind === 'source' || r.kind === 'message' && r.material)
        && a.readableIds && !a.readableIds.includes(r.id))) {
      throw new Error('stale_authority')
    }
    const p = forReview(a, nowMs, context.askable, context.review)
    p.readableRefs = sources.filter(r => r.kind === 'user_message' || !a.readableIds || a.readableIds.includes(r.id)).map(r => r.ref)
    return p
  }
  const current = () => toolScope(profile, policy(), invocation, purpose, sources)
  const initial = current()
  const frozen = freezeRefs(initial)
  const registry = { frozen, reader, current }
  const allowed = new Set(initial.allowed)
  const history = Object.freeze({ ...authority().history })
  const tools = visibleTools(initial)
  const verify = async () => {
    policy()
    await recheckContext(context, now())
    policy()
  }
  return { context, profile, policy, registry, verify, history, tools, offered: (name: Action['name'] | ReadCall['name']) => allowed.has(name) }
}
export type BoundTurn = ReturnType<typeof bindTurn>

// JSON.parse 接受重复键并只保留末值。先验 JSON，再扫描各层键，转义拼出的同名键同样拒绝。
export function uniqueKeys(raw: string) {
  try { JSON.parse(raw) } catch { throw new Error('invalid_args_json') }
  const stack: Set<string>[] = []
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}]/g)) {
    const token = match[0]
    if (token === '{') stack.push(new Set())
    else if (token === '}') stack.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      const keys = stack.at(-1)!
      if (keys.has(key)) throw new Error('duplicate_argument')
      keys.add(key)
    }
  }
}

export function readIdentity(turn: BoundTurn, call: ReadCall) {
  if (call.name === 'search_materials') {
    const resultVersion = turn.registry.frozen.grantVersion
    const digest = createHash('sha256').update(JSON.stringify([call.name,call.args.query.trim(),resultVersion])).digest('hex')
    return { name:call.name, digest, resultVersion }
  }
  const ref = turn.registry.frozen.readable.find(r => r.ref === call.args.ref)
  if (!ref || (call.name === 'read_source' && ref.kind !== 'source')) throw new Error('source_unavailable')
  const digest = createHash('sha256').update(JSON.stringify([ref.id, 'quote' in call.args ? call.args.quote : null])).digest('hex')
  return { name: call.name, digest, resultVersion: ref.version }
}

export async function checkActions(turn: BoundTurn, batch: { invocation: string, calls: readonly NativeCall[] },
  options: Checks = {}) {
  const { profile, registry, context: ctx } = turn
  if (batch.invocation !== registry.frozen.invocation) throw new Error('wrong_invocation')
  if (batch.calls.length > 4) throw new Error('invalid_batch_size')
  for (const item of batch.calls) uniqueKeys(item.argsJson)
  const calls = decodeCalls(batch.calls, profile.mode)
  const last = calls.at(-1)!.call
  const outcome = disposition(last.name, profile.mode)
  if (profile.mode === 'chat' && outcome !== 'end' && !options.intermediate) throw new Error('missing_end')
  await turn.verify()
  const projected = projection(ctx)
  const actions: CheckedAction[] = []
  const reads: { callId: string, call: ReadCall, identity: ToolIdentity }[] = []
  let end: EndAction | undefined
  let standardQuestion = false
  for (const { call, callId } of calls) {
    if (!turn.offered(call.name)) throw new Error('action_denied')
    if (call.name === 'read_source' || call.name === 'locate_quote' || call.name === 'search_materials') {
      const identity = readIdentity(turn, call)
      const violation = checkTool(profile, turn.policy(), { ...identity, grantVersion: ctx.grantVersion,
        ref:'ref' in call.args ? call.args.ref : undefined },
        'dispatch', [...(options.previous ?? []), ...reads.map(r => r.identity)])
      if (violation) throw new Error(violation)
      reads.push({ callId, call, identity })
      if (call.name === 'search_materials') {
        actions.push({kind:'tool', name:call.name, callId, args:{query:identity.digest}})
      } else {
        const row = projected.resolve(call.args.ref)
        actions.push({ kind:'tool', name:call.name, callId, args:{...call.args,ref:row.id,
          ...(row.evidence?.kind === 'temporary' && call.name === 'locate_quote' && {quote:identity.digest})} })
      }
      continue
    }
    const { quotes } = await requireAction(call, registry)
    const policy = turn.policy()
    if (call.name === 'ask_user') {
      const { askable, result } = projected.review()
      const { fills, question } = call.args
      const item = ctx.gaps.find(g => g.ref === fills)
      if (!item || !askable.includes(fills)) throw new Error('not_askable 这一项已知、待确认、已关闭或不在本轮可问范围')
      const state = { ...policy, askable, ready: result.ready, suggestStop: result.stop, maxImpact: result.maxImpact }
      const offer = question === '继续深挖还是先生成？'
      const denial = checkAction(profile, state, offer ? { kind: 'ask_user', choice: 'continue_or_generate' } : { kind: 'ask_user', fills })
      if (denial) throw new Error(denial)
      // 旧 fills 协议只接受清单原问。对话选问单独走 target 枚举和 guard_q。
      standardQuestion = offer || question !== item.gap.question
      if (!offer && standardQuestion && !options.retry) throw new Error('question_mismatch')
      end = { name: call.name, args: standardQuestion ? {
        fills: item.gap.key, question: offer ? question : item.gap.question, multi: false, options: [], why: offer ? '已有足够材料生成剖面。' : '这项信息可以帮助比较路线。',
      } : { ...call.args, fills: item.gap.key } }
    } else if (call.name === 'request_permission') {
      const a = call.args
      const denial = checkAction(profile, policy, { kind: call.name, purpose: a.purpose })
      if (denial) throw new Error(denial)
      if (a.purpose === 'start_task' && a.task.tier === 'deep' && profile.funding !== 'personal') throw new Error('personal_only')
      if (a.purpose === 'use_memory') a.memory.items = a.memory.items.map(ref => projected.resolve(ref, 'memory').id)
      if (a.purpose === 'read_history') a.history.versions = a.history.versions.map(ref => {
        if (!Object.hasOwn(turn.history, ref) || !turn.history[ref] || turn.history[ref] !== policy.history?.[ref]) {
          throw new Error('unknown_reference')
        }
        return turn.history[ref]
      })
      end = call
    } else {
      const denial = checkAction(profile, policy, { kind: call.name })
      if (denial) throw new Error(denial)
      if (call.name === 'propose') {
        const ops = call.args.ops.map((op, i) => projected.apply(op, quotes[i]))
        actions.push({ kind: call.name, ops })
        continue
      }
      if (call.name === 'plan') {
        if (actions.some(a => a.kind === 'plan')) throw new Error('duplicate_plan')
        if (options.plan?.length && !call.args.change_reason) throw new Error('plan_change_reason')
        if (call.args.steps.some(s => s.status === 'done' && !options.completed?.includes(s.id))) throw new Error('no_evidence')
        actions.push({ kind: call.name, payload: call.args })
        continue
      }
      if (call.name === 'answer') call.args.cites = call.args.cites.map(projected.cite)
      else if (call.name === 'report') {
        for (const f of call.args.findings) f.cites = f.cites.map(projected.cite)
      } else throw new Error('action_denied')
      end = call
    }
    actions.push({ kind: end.name, payload: end.args })
  }
  if (reads.length && end) throw new Error('read_before_end')
  const live = turn.policy()
  if (actions.length > live.remainingActions) throw new Error('action_limit')
  if (actions.some(a => !registry.current().allowed.includes(a.kind === 'tool' ? a.name as ReadCall['name'] : a.kind))) {
    throw new Error('action_denied')
  }
  const next: StepUpdate['next'] = outcome === 'pause' && (end?.name === 'ask_user' || end?.name === 'request_permission')
    ? { status: 'paused', pause: { action: end.name, payload: end.args } }
    : { status: outcome === 'end' ? 'done' : 'running' }
  const update: StepUpdate = { actions, next, notes: [] }
  return { update, end, reads, standardQuestion }
}
