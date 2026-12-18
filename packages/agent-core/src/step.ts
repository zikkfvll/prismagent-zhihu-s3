import { randomUUID } from 'node:crypto'
import type { FirstContent, Model, ModelEvent, ModelMessage, ModelRequest } from '@prism/model'
import { measureWire } from '@prism/model/deepseek'
import { chatTools, type ChatPrompt } from './chat-context.ts'
import { visibleTools } from '@prism/tools/registry'
import { bindReceipt, limitsFor } from './budget.ts'
import { bindTurn, checkActions, forReview, type Authority, type BoundTurn, type ToolIdentity } from './check-actions.ts'
import { buildContext, sameScope, type ContextInput, type ContextRead } from './context.ts'
import { continuation } from './continuation.ts'
import { toolScope } from './policy.ts'
import type { AgentPorts, AttemptKey, BillingIdentity, Observation, Receipt, RunRecord, RunStore, WriteGuard } from './ports.ts'
import { retryDelay, type Failure, type modelCircuit } from './retry.ts'
import { collect } from './stream.ts'

export type Lane = 'body' | 'side' | 'guard' | 'rewrite'
export interface LoopPorts extends Pick<AgentPorts, 'model' | 'clock' | 'trace' | 'pricing'> {
  read: ContextRead
  runs: Pick<RunStore, 'beginAttempt' | 'finishAttempt' | 'finish' | 'cancel' | 'renew' | 'chatHistory'>
  authority(): Authority
  circuit: ReturnType<typeof modelCircuit>
  modelFor?(lane: Lane): Model
  // 权限与取消复核后才计入实际派发窗口。此处拒绝按未发出、零用量结算。
  onDispatch?(key: AttemptKey): void | (() => void)
}
export interface LoopInput extends Pick<ContextInput, 'purpose' | 'currentId' | 'countTokens' | 'view' | 'review'> {
  billing: BillingIdentity, modelId: string, capability?: string, signal?: AbortSignal
  promptVersion?: import('./ports.ts').TaskVersionPin['promptVersion']
}
interface StepInput extends LoopInput {
  body?: Model, chat?: ChatPrompt, signal: AbortSignal, until: number, tail?: readonly ModelMessage[], tailSources?: ContextInput['tailSources']
  previous?: readonly ToolIdentity[], completed?: readonly string[]
  checkpoint?(turn: BoundTurn, batch: Awaited<ReturnType<typeof checkActions>>): Observation
}

export function guardFor(r: RunRecord): WriteGuard {
  if (!r.lease || r.status !== 'running') throw new Error('not_claimed')
  const { runId, scope, matterVersion, grantVersion, lease } = r
  return { runId, scope, matterVersion, grantVersion, expectedVersion: r.version, owner: lease.owner, generation: lease.generation }
}

export function accessFor(r: RunRecord, ports: LoopPorts) {
  const a = ports.authority()
  if (!sameScope(a.scope, r.scope) || a.matterVersion !== r.matterVersion || a.grantVersion !== r.grantVersion || a.role !== 'main') {
    throw new Error('stale_authority')
  }
  return { ...a, remainingActions: Math.min(a.remainingActions, limitsFor(r.budget.profile).actions - r.budget.actions) }
}

const safeCodes = new Set([
  'action_denied', 'purpose_denied', 'action_limit', 'wrong_invocation', 'unknown_reference', 'invalid_slot',
  'invalid_citation', 'source_unavailable', 'invalid_batch_size', 'invalid_args_json', 'invalid_strict_args',
  'unknown_tool', 'terminal_not_last', 'missing_end', 'invalid_operations', 'invalid_action', 'invalid_mode',
  'not_askable', 'offer_generation', 'duplicate_option', 'quote_not_found', 'quote_ambiguous', 'personal_only',
  'context_too_long', 'invalid_token_count', 'plan_change_reason', 'no_evidence', 'duplicate_argument', 'repeated_tool',
  'invalid_gap', 'gap_limit', 'stream_interrupted', 'stale_reference', 'stale_authority', 'expired', 'permission',
  'conflicting_usage', 'conflicting_provider_request_id', 'invalid_usage', 'missing_receipt', 'timeout', 'cancelled',
  'guard_failed', 'invalid_tool', 'unavailable_tool', 'not_found', 'conflict', 'replay', 'frozen', 'circuit',
  'team', 'user', 'run', 'time', 'input', 'actions', 'calls', 'price', 'length', 'content_filter',
])
export const codeOf = (error: unknown) => {
  const code = error instanceof Error ? error.message.split(' ')[0] : ''
  return safeCodes.has(code) ? code : 'invalid_output'
}
export function failureOf(error: unknown): Failure {
  const e = error as { status?: number, retryAfterMs?: number, name?: string, message?: string }
  if (e.name === 'AbortError') return { kind: 'cancelled' }
  if (e.name === 'TimeoutError') return { kind: 'unknown' }
  if (e.status === 429) return { kind: 'rate_limit', retryAfterMs: e.retryAfterMs }
  if (e.status === 401 || e.status === 403) return { kind: 'auth' }
  if (e.status === 402) return { kind: 'balance' }
  if (e.status && e.status >= 500 && e.status < 600) return { kind: 'transient' }
  if (e.status && e.status >= 400) return { kind: 'bad_request' }
  if (e.message === 'stream_interrupted' || e.name === 'NetworkError') return { kind: 'network' }
  return { kind: 'unknown' }
}
export const staleStep = (code: string) =>
  ['stale_authority', 'stale_reference', 'permission', 'expired', 'conflict', 'replay', 'not_found'].includes(code)

// 单次模型尝试的统一骨架（task、chat 主路与旁路/审核/改写共用）：报价、熔断、预留、收流、绑票、归类。
export async function dispatchAttempt(opts: {
  run: RunRecord, step: number, attempt: 1 | 2, logicalKey?: string,
  ports: Pick<LoopPorts,'runs'|'clock'|'trace'|'pricing'|'circuit'|'onDispatch'>, input: Pick<LoopInput,'billing'|'modelId'>, model: Model,
  req: ModelRequest, inputLimit: number, inputTokens?: number, minimum?: number, signal: AbortSignal,
  beforeDispatch?: (guard: WriteGuard) => Promise<void>,
  onText?: (text: string) => Promise<void>, first?: FirstContent,
  onToolDelta?: (e: Extract<ModelEvent, { type: 'tool_call_delta' }>) => Promise<void>,
  // 复核通过、即将交给模型端口的时刻。在任何首片回调之前同步调用。
  dispatched?: () => void,
}) {
  const { run, step, attempt, ports, input } = opts
  const now = () => ports.clock.now(), key = { runId: run.runId, step, attempt }
  const trace = (type: string, code?: string) => { try { ports.trace.emit({ ...key, type, atMs: now(), code }) } catch { /* ignore */ } }
  const quote = ports.pricing.quote(now())
  if (!quote) return { started: false as const, code: 'price' }
  const inputTokens = opts.inputTokens ?? measureWire(opts.req, opts.model)
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 1 || inputTokens > opts.inputLimit) {
    return { started: false as const, code: 'input' }
  }
  const call = { ...input.billing, inputTokens, inputLimit: opts.inputLimit, maxTokens: opts.req.maxTokens, quote }
  const finishCircuit = ports.circuit.enter(JSON.stringify([input.billing.provider, input.modelId]))
  if (!finishCircuit) return { started: false as const, code: 'circuit' }
  const g = guardFor(run)
  let begin
  try { begin = await ports.runs.beginAttempt({ ...key, guard: g, call, minimum: opts.minimum, ...(opts.logicalKey && { logicalKey: opts.logicalKey }) }) }
  catch (e) { finishCircuit('other'); throw e }
  if (begin.kind !== 'started') { finishCircuit('other'); return { started: false as const, code: begin.kind === 'replay' ? 'replay' : begin.reason } }
  trace('reserved')
  let result: Awaited<ReturnType<typeof collect>> | undefined, receipt: Receipt | null = null
  let failure: Failure | undefined, code = '', dispatched = false
  try {
    await opts.beforeDispatch?.(begin.guard)
    opts.signal.throwIfAborted()
    const sent = ports.onDispatch?.({ ...key })
    dispatched = true
    opts.dispatched?.()
    const pending = collect(opts.model, opts.req, opts.signal, opts.onText, opts.first, opts.onToolDelta)
    // 确认实际出口时刻。此时已开始消费，即使窗口记录失败也须等到结算凭据。
    let checkpointFailed = false
    try { sent?.() } catch { checkpointFailed = true }
    trace('dispatch')
    result = await pending
    if (result.receipt) receipt = bindReceipt(call, result.receipt)
    if (checkpointFailed) throw new Error('stale_authority')
    if (result.error) {
      failure = failureOf(result.error); code = codeOf(result.error)
      if (code === 'invalid_output') code = failure.kind
      if (result.error instanceof Error && result.error.name === 'TimeoutError') code = 'timeout'
      if (code === 'conflicting_usage' || code === 'conflicting_provider_request_id') trace('reconciliation_required', code)
    } else if (result.stop !== 'stop' && result.stop !== 'tool_calls') {
      failure = { kind: result.stop === 'insufficient_system_resource' ? 'transient' : result.stop === 'length' || result.stop === 'content_filter' ? result.stop : result.stop === 'aborted' ? 'cancelled' : 'unknown' }
      code = result.stop ?? 'stream_interrupted'
    } else if (!receipt) { failure = { kind: 'network' }; code = 'missing_receipt' }
  } catch (e) { code = codeOf(e); failure = { kind: staleStep(code) || !dispatched ? 'unknown' : 'validation' } }
  if (!dispatched) receipt = bindReceipt(call, { usage: { inputMissTokens: 0, inputHitTokens: 0, outputTokens: 0 } })
  finishCircuit(failure && ['rate_limit', 'transient', 'network'].includes(failure.kind) ? 'transient' : failure ? 'other' : 'ok')
  return { started: true as const, key, guard: begin.guard, result, receipt, failure, code, trace }
}

export async function prepare(run: RunRecord, ports: LoopPorts, input: StepInput, tail: readonly ModelMessage[]) {
  const invocation = randomUUID(), now = () => ports.clock.now(), profile = run.budget.profile
  const authority = () => accessFor(run, ports), auth = authority()
  const history = Object.keys(auth.history ?? {})
  const { chat } = input
  const capability = [!chat && '按获准计划推进。只交原生工具调用，计划变更写明原因，核实时写出当前材料代号。',
    !chat && input.promptVersion === 'task-2' && '证据不足时保留待核事项。', input.capability,
    history.length && '可申请读取的历史代号 ' + JSON.stringify(history)].filter(Boolean).join('\n')
  const ctx = await buildContext(ports.read, {
    chat, scope: run.scope, purpose: input.purpose, nowMs: now(), grantVersion: run.grantVersion, invocation,
    signal: input.signal, tailSources: input.tailSources, currentId: input.currentId, capability,
    countTokens: input.countTokens, tools: [], tail, view: input.view,
    measure: chat ? (system,messages,tools) => measureWire({system,messages,tools,maxTokens:2000,timeoutMs:20000,
      toolChoice:chat.direct ? 'none':'auto', effort:'low'}, input.body) : undefined,
    review: { ...input.review, continueRequested: auth.continueRequested },
    catalog(askable, review, refs) {
      const tools = visibleTools(toolScope(profile, forReview(auth, now(), askable, review), invocation, input.purpose, []))
      return chat ? chatTools(tools, chat, refs) : tools
    },
  })
  const turn = bindTurn(ctx, profile, run.matterVersion, authority, now)
  if (JSON.stringify(ctx.tools) !== JSON.stringify(chat ? chatTools(turn.tools, chat, [...ctx.citations.keys()]) : turn.tools)) throw new Error('stale_authority')
  await turn.verify()
  return turn
}

function correction(result: Awaited<ReturnType<typeof collect>>, code: string) {
  const detail: Record<string, string> = {
    not_askable: '这一项已知、待确认、拒答或不可问。仅选本次可问代号，无可问项就回答。',
    quote_ambiguous: '原话重复，补充更长的连续原句。',
    offer_generation: '材料已经足够。只可问「继续深挖还是先生成？」或直接回答。',
  }
  const text = '整批未采用。' + code + ' ' + (detail[code] ?? '请按当前目录和代号重新提交完整动作。')
  return !result.calls.length || result.calls.length > 4 || !result.stop ? [{ role: 'user' as const, content: text }]
    : continuation(result.calls, result.calls.map(c => ({ callId: c.callId, text })))
}

export async function executeStep(run: RunRecord, ports: LoopPorts, input: StepInput): Promise<
  { ok: true, run: RunRecord, turn: BoundTurn, batch: Awaited<ReturnType<typeof checkActions>>, calls: Awaited<ReturnType<typeof collect>>['calls'] }
  | { ok: false, code: string, turn?: BoundTurn }
> {
  const { step, budget } = run, profile = budget.profile, now = () => ports.clock.now(), remaining = () => input.until - now()
  const interrupted = () => remaining() <= 0 || input.signal.reason?.name === 'TimeoutError' ? 'timeout' : input.signal.aborted ? 'cancelled' : ''
  const stop = (code: string, turn?: BoundTurn) => ({ ok: false as const, code, turn })
  let feedback: ModelMessage[] = []
  const first = run.latest ? 2 : 1
  if (run.latest && (profile.mode !== 'task' || run.latest.attempt !== 1 || !run.plan.length || !['pending', 'settled'].includes(run.latest.state))) return stop('replay')
  for (const attempt of [1, 2] as const) {
    if (attempt < first) continue
    if (interrupted()) return stop(interrupted())
    if (attempt === 2 && remaining() < 5_000) return stop('time')
    let turn: BoundTurn
    try { turn = await prepare(run, ports, input, [...(input.tail ?? []), ...feedback]) } catch (e) { return stop(codeOf(e)) }
    if (interrupted() || attempt === 2 && remaining() < 5_000) return stop(interrupted() || 'time', turn)
    const d = await dispatchAttempt({
      run, step, attempt, ports, input, model: ports.model, inputLimit: 8_000, inputTokens: turn.context.inputTokens, signal: input.signal,
      req: { system: turn.context.system, messages: turn.context.messages, tools: turn.context.tools, maxTokens: 4_000, effort: 'high', timeoutMs: Math.max(1, Math.min(remaining(), 90_000)) },
      async beforeDispatch(g) {
        await turn.verify()
        if (interrupted()) throw new Error(interrupted())
        try { await ports.runs.renew(g, Math.max(1, Math.min(remaining(), 95_000))) } catch { throw new Error('stale_authority') }
        if (JSON.stringify(visibleTools(turn.registry.current())) !== JSON.stringify(turn.tools)) throw new Error('stale_authority')
        if (interrupted() || attempt === 2 && remaining() < 5_000) throw new Error(interrupted() || 'timeout')
      },
    })
    if (!d.started) return stop(d.code, turn)
    let checked: Awaited<ReturnType<typeof checkActions>> | undefined, failure = d.failure, code = d.code
    if (!failure && !interrupted() && d.result) {
      try {
        checked = await checkActions(turn, { invocation: turn.context.invocation, calls: d.result.calls },
          { retry: attempt === 2, plan: run.plan, completed: input.completed, previous: input.previous })
        if (input.checkpoint) checked.update.notes = [input.checkpoint(turn, checked)]
      } catch (e) { code = codeOf(e); failure = { kind: staleStep(code) ? 'unknown' : 'validation' } }
    }
    if (interrupted()) { code = interrupted(); failure = { kind: 'cancelled' } }
    const commit = checked && !failure ? checked : undefined
    const delay = failure && d.result ? retryDelay(failure, {
      mode: profile.mode, calls: budget.calls + attempt - first + 1, attempt, remainingMs: remaining(),
      uncertain: !d.receipt, planApproved: !!run.plan.length, permitted: !staleStep(code), affordable: true,
    }) : null
    const retry = staleStep(code) && code !== 'stale_reference' ? undefined : code === 'cancelled' ? 'cancelled' : delay === null ? 'stop' : { delayMs: delay }
    const finished = await ports.runs.finishAttempt(commit
      ? { ...d.key, receipt: d.receipt, kind: 'commit', guard: d.guard, update: commit.update }
      : { ...d.key, receipt: d.receipt, kind: 'charge_only', retry, reason: code === 'cancelled' ? 'cancelled' : code === 'timeout' ? 'expired' : staleStep(code) ? 'stale' : failure?.kind === 'validation' ? 'invalid' : 'failed' })
    d.trace(finished.charge.state, code || undefined)
    if (commit && finished.advanced && finished.run && d.result) return { ok: true, run: finished.run, batch: commit, calls: d.result.calls, turn }
    if (commit) return stop('stale_authority', turn)
    if (staleStep(code) || interrupted()) return stop(interrupted() || code, turn)
    if (!failure || !d.result || finished.charge.state === 'frozen' || delay === null) return stop(code || 'frozen', turn)
    if (failure.kind === 'validation') feedback = correction(d.result, code)
    d.trace('retry', code)
    if (delay) { try { await ports.clock.sleep(delay, input.signal) } catch { return stop(interrupted() || 'cancelled', turn) } }
  }
  return stop('attempts')
}
