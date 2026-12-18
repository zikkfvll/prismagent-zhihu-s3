import type { Action } from '@prism/contracts/actions'
import { deadline, limitsFor } from './budget.ts'
import { sameScope } from './context.ts'
import type { NativeCall, RunRecord, RunTarget, Scope } from './ports.ts'
import { accessFor, executeStep, guardFor, staleStep, type LoopInput, type LoopPorts } from './step.ts'
import { archive, checkpoint, compatibility, history, taskMessages, taskProtocol } from './task-checkpoint.ts'
import { pauseLimit } from './store/driver.ts'
import type { RecoverableRunStore } from './store/driver.ts'

export { taskProtocol }
export { taskVersionPin } from './task-checkpoint.ts'
export interface TaskPorts extends LoopPorts { runs: RecoverableRunStore, blockedVersions?: readonly string[] }
type Report = Extract<Action, { name: 'report' }>['args']
export interface TaskOutcome {
  status: 'done' | 'paused' | 'partial' | 'cancelled' | 'stale' | 'migration_required'
  diffFields?: string[]
  plan: readonly string[]
  steps: number
  report?: Report
  pause?: RunRecord['pause']
  reason?: string
  progress?: { step: number, actions: string[], changeReason?: string }[]
}
type TaskEvent = { type: 'plan', goals: readonly string[], reason?: string } | { type: 'result', result: TaskOutcome }
export interface TaskInput extends LoopInput { publish?(event: TaskEvent): void }

const target = (run: RunRecord): RunTarget => ({ scope: run.scope, runId: run.runId, expectedVersion: run.version })
const stale = (): TaskOutcome => ({ status: 'stale', steps: 0, plan: [] })
function code(error: unknown) {
  return error instanceof Error ? error.message : ''
}
function controlled(error: unknown) {
  return ['permission', 'conflict', 'expired', 'not_found', 'stale_authority', 'source_unavailable',
    'outside_grant', 'tool_denied', 'grant_changed'].includes(code(error))
}

async function reconcile(store: RecoverableRunStore, run: RunRecord) {
  if (run.latest?.state !== 'started') return
  const { runId, step, attempt } = run.latest
  await store.finishAttempt({ runId, step, attempt, receipt: null, kind: 'charge_only', reason: 'reconcile' })
}

async function expire(store: RecoverableRunStore, key: RunTarget) {
  try {
    const ended = await store.expire(key)
    await reconcile(store, ended)
    return ended
  }
  catch (e) { if (!controlled(e)) throw e }
}

// 对外只交已登记动作与经校验的结果。存档中的读取意图和内部记录不直接下发。
function deliver(run: RunRecord, ports: TaskPorts, input: TaskInput, result: TaskOutcome) {
  const a = ports.authority()
  if (!sameScope(a.scope, run.scope) || a.role !== 'main' || a.matterVersion !== run.matterVersion ||
    a.grantVersion !== run.grantVersion) return stale()
  if (result.reason !== 'incompatible_task') {
    const { records } = archive(run)
    result.progress = records.map(s => ({ step: s.step, actions: s.actions, changeReason: s.plan?.change_reason }))
  }
  input.publish?.({ type: 'result', result: structuredClone(result) })
  return result
}

async function preflight(run: RunRecord, ports: TaskPorts, input: TaskInput): Promise<TaskOutcome | TaskInput> {
  try {
    accessFor(run, ports)
    if (run.pause && ports.clock.now() - run.pause.sinceMs >= pauseLimit) {
      await expire(ports.runs, target(run))
      return stale()
    }
    const match = compatibility(run, ports, input)
    if (!match.diffFields.length) return match.input
    return deliver(run, ports, input, { status:'migration_required', steps: run.step - 1, plan: run.plan, diffFields: match.diffFields })
  } catch (error) {
    if (!controlled(error) && code(error) !== 'incompatible_task' && !(error instanceof SyntaxError)) throw error
    try { await reconcile(ports.runs, await ports.runs.expire(target(run), 'blocked_version')) }
    catch (e) { if (!controlled(e)) throw e }
    return stale()
  }
}

async function stop(run: RunRecord, ports: TaskPorts, input: TaskInput, reason: string): Promise<TaskOutcome> {
  const cancelled = reason === 'cancelled'
  let final
  try {
    final = cancelled ? await ports.runs.cancel(target(run))
      : await ports.runs.finish(guardFor(run), 'failed', { callId: 'partial', text: reason })
  } catch (e) {
    if (!controlled(e)) throw e
    final = await expire(ports.runs, target(run))
    if (!final) return stale()
  }
  if (cancelled) await reconcile(ports.runs, final)
  return deliver(final, ports, input, { status: cancelled ? 'cancelled' : 'partial',
    plan: final.plan, steps: final.step - 1, reason })
}

export async function runTask(initial: RunRecord, ports: TaskPorts, input: TaskInput): Promise<TaskOutcome> {
  if (initial.budget.profile.mode !== 'task' || !initial.lease || initial.status !== 'running') throw new Error('not_claimed')
  let run = initial
  const { runs, clock } = ports
  const until = clock.now() + limitsFor(initial.budget.profile).deadlineMs - initial.activeMs
  const timer = deadline(clock, until, input.signal)
  const interruption = () => input.signal?.aborted ? 'cancelled' : timer.signal.aborted || clock.now() >= until ? 'timeout' : ''
  let calls: NativeCall[] | undefined
  try {
    const active = await preflight(run, ports, input)
    if ('status' in active) return active
    input = active
    const protocol = taskProtocol(input)
    if (interruption()) return await stop(run, ports, input, interruption())
    accessFor(run, ports)
    await runs.renew(guardFor(run), 15_000)
    if (run.latest?.state === 'started') {
      // 已转手。只有旧执行者可能发过这次请求，不能据此释放占用或重用结果。
      await reconcile(runs, run)
      run = await runs.get(run.scope, run.runId)
      if (run.version !== initial.version || run.lease?.generation !== initial.lease.generation) return stale()
    }
    if (!run.plan.length) return await stop(run, ports, input, 'plan_required')
    const retry = run.latest?.retry
    if (retry === 'cancelled') return await stop(run, ports, input, 'cancelled')
    if (run.latest?.attempt === 2) return await stop(run, ports, input, 'attempts_exhausted')
    if (retry === 'stop') return await stop(run, ports, input, 'retry_denied')
    if (retry && retry.atMs > clock.now()) {
      if (until - retry.atMs < 5_000) return await stop(run, ports, input, 'time')
      const wait = retry.atMs - clock.now()
      await runs.renew(guardFor(run), wait + 15_000)
      if (wait > 0) await clock.sleep(wait, timer.signal)
    }
    for (;;) {
      if (interruption()) return await stop(run, ports, input, interruption())
      accessFor(run, ports)
      let prior
      try { prior = history(run, protocol) }
      catch { return await stop(run, ports, input, 'incompatible_task') }
      const change = prior.at(-1)?.plan
      if (!calls || change) input.publish?.({ type: 'plan', goals: [...run.plan], reason: change?.change_reason })
      const continuation = await taskMessages(run, prior, ports, input, timer.signal, calls)
      const step = await executeStep(run, ports, {
        ...input, signal: timer.signal, until, ...continuation, previous: prior.flatMap(s => s.reads.map(r => r.identity)),
        checkpoint: (turn, batch) => checkpoint(run, protocol, turn, batch),
      })
      if (!step.ok) {
        if (step.code === 'stale_reference') return await stop(run, ports, input, 'read_denied')
        if (staleStep(step.code)) {
          await expire(runs, target(run))
          return stale()
        }
        return await stop(run, ports, input, interruption() || step.code)
      }
      run = step.run
      calls = step.calls
      const { plan, pause } = run
      const steps = run.step - 1
      if (run.status === 'paused') return deliver(run, ports, input, { status: 'paused', steps, plan, pause })
      if (run.status === 'done' && step.batch.end?.name === 'report') {
        return deliver(run, ports, input, { status: 'done', steps, plan, report: step.batch.end.args })
      }
      if (run.status !== 'running') return stale()
    }
  } catch (e) {
    if (interruption() && (e instanceof Error && ['AbortError', 'TimeoutError'].includes(e.name) || e === timer.signal.reason)) {
      return await stop(run, ports, input, interruption())
    }
    if (!controlled(e)) throw e
    if (['tool_denied', 'source_unavailable', 'outside_grant', 'grant_changed'].includes(code(e))) {
      return await stop(run, ports, input, 'read_denied')
    }
    await expire(runs, target(run))
    return stale()
  } finally {
    timer.dispose()
    ports.model.discardReasoning()
  }
}

// 启动和定时入口只处理存储端判定为可回收的范围。未到期的暂停不占执行者。
export async function sweepTasks(runs: RecoverableRunStore, scope: Scope) {
  const list: { target: RunTarget, state: 'ready' | 'expired' }[] = []
  for (const key of await runs.recoverable(scope)) {
    try {
      // 旧题运行跳过 get(oldScope) 避免 not_found 且零旧内容泄露；当前题保留 get→expire→ready 信号。
      if (!sameScope(key.scope, scope)) {
        if (await expire(runs, key)) list.push({ target: key, state: 'expired' })
        continue
      }
      const r = await runs.get(key.scope, key.runId)
      if (r.version !== key.expectedVersion) continue
      const expired = await expire(runs, key)
      if (expired) list.push({ target: key, state: 'expired' })
      else if (r.budget.profile.mode === 'task' && r.status === 'running') list.push({ target: key, state: 'ready' })
    } catch (e) { if (!controlled(e)) throw e }
  }
  // 回收与对账各为一个短事务。执行者可能刚结束运行就中断，下一次扫描补齐第二笔。
  for (const item of await runs.unsettled(scope)) {
    if (item.state !== 'started') continue
    if (item.reconcilable) {
      try { await runs.finishAttempt({ runId: item.runId, step: item.step, attempt: item.attempt, receipt: null, kind: 'charge_only', reason: 'reconcile' }) }
      catch (e) { if (!controlled(e)) throw e }
      continue
    }
    try {
      const r = await runs.get(scope, item.runId)
      if (r.status === 'failed' || r.status === 'cancelled') {
        await runs.finishAttempt({ runId: item.runId, step: item.step, attempt: item.attempt, receipt: null, kind: 'charge_only', reason: 'reconcile' })
      }
    } catch (e) { if (!controlled(e)) throw e }
  }
  return list
}

async function wake(key: RunTarget, owner: string, ports: TaskPorts, input: TaskInput, requestId?: string) {
  let run: RunRecord
  try {
    const before = await ports.runs.get(key.scope, key.runId, requestId ? input.currentId : undefined)
    if (before.budget.profile.mode !== 'task') throw new Error('invalid_mode')
    if (before.version !== key.expectedVersion) return stale()
    const active = await preflight(before, ports, input)
    if ('status' in active) return active
    input = active
    run = requestId === undefined ? await ports.runs.claim(key, owner, 15_000)
      : await ports.runs.resume(key, requestId, owner, 15_000,
        before.pause?.action === 'request_permission' ? undefined : input.currentId)
  } catch (e) {
    if (!controlled(e)) throw e
    if (code(e) !== 'conflict') await expire(ports.runs, key)
    return stale()
  }
  return runTask(run, ports, input)
}

export function recoverTask(key: RunTarget, owner: string, ports: TaskPorts, input: TaskInput) {
  return wake(key, owner, ports, input)
}

export function resumeTask(key: RunTarget, requestId: string, owner: string, ports: TaskPorts, input: TaskInput) {
  return wake(key, owner, ports, input, requestId)
}

// 事务提交后进程失联时从当前快照读取终态或暂停信息，不重新生成一次。
export async function restoreTask(scope: Scope, runId: string, ports: TaskPorts, input: TaskInput): Promise<TaskOutcome> {
  let run
  try { run = await ports.runs.get(scope, runId) }
  catch (e) { if (controlled(e)) return stale(); throw e }
  if (run.budget.profile.mode !== 'task') return stale()
  if (run.status === 'paused' || run.status === 'running') {
    const active = await preflight(run, ports, input)
    if ('status' in active) return active
    if (run.status === 'running') return stale()
  }
  if (!run.plan.length) return stale()
  let prior
  try { prior = archive(run).records } catch { return stale() }
  const { plan, status, pause } = run
  const steps = run.step - 1
  if (status === 'done') {
    const report = prior.at(-1)?.report
    return report ? deliver(run, ports, input, { status, steps, plan, report }) : stale()
  }
  if (status === 'paused') return deliver(run, ports, input, { status, steps, plan, pause })
  return deliver(run, ports, input, { status: status === 'cancelled' ? status : 'partial', steps, plan })
}
