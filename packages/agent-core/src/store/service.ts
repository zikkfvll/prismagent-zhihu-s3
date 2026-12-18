import { randomUUID } from 'node:crypto'
import { limitsFor, newRunBudget, reserve, settle } from '../budget.ts'
import type {
  BeginAttempt, BeginResult, ChatCommit, FinishAttempt, FinishResult, Lease, ModelCall, Receipt,
  RevokeLedgerInput, RunRecord, RunTarget, Scope, WriteGuard,
} from '../ports.ts'
import {
  digest, identifier, nonnegative, pauseLimit, reject, sameScope,
  type ChangeSet, type Driver, type Locked, type RecoverableRunStore, type SavedRun,
} from './driver.ts'
import { checkedEffects, sourceIds, verifyResolvedSources } from './effects.ts'

const auxKeys = ['chat-side','chat-guard-1','chat-rewrite','chat-guard-reverify','chat-guard-2']
const validReasons = new Set(['invalid','cancelled','expired','stale','failed','reconcile','body_ready','side_valid','guard_pass','guard_reject','rewrite_ready'])

function current(s: Locked, scope: Scope) {
  if (!sameScope(scope, s.scope)) reject('not_found')
}

// 即使上游传入了带更多字段的对象，也只允许计量白名单进入存档和冲突记录。
function meter({ provider, billingAccountRef, inputTokens, inputLimit, maxTokens, quote, tool }: ModelCall): ModelCall {
  const { version, period, miss, hit, output } = quote
  return { provider, billingAccountRef, inputTokens, inputLimit, maxTokens,
    ...(tool && {tool:{name:tool.name,maxCostMicros:tool.maxCostMicros}}), quote: { version, period, miss, hit, output } }
}
function invoice(receipt: Receipt | null): Receipt | null {
  if (!receipt) return null
  const { provider, billingAccountRef, providerRequestId, usage } = receipt
  const { inputMissTokens, inputHitTokens, outputTokens } = usage
  return {
    provider, billingAccountRef, ...(receipt.toolCostMicros !== undefined && {toolCostMicros:receipt.toolCostMicros}),
    ...(providerRequestId !== undefined && { providerRequestId }),
    usage: { inputMissTokens, inputHitTokens, outputTokens },
  }
}

function load(s: Locked, scope?: Scope) {
  if (!s.saved) reject('not_found')
  if (scope) {
    current(s, scope)
    if (!sameScope(scope, s.saved.record.scope)) reject('not_found')
  }
  const saved = structuredClone(s.saved)
  const r = saved.record
  if (saved.activeSince !== null) {
    r.activeMs = nonnegative(r.activeMs + Math.max(0, s.now - saved.activeSince))
    saved.activeSince = Math.max(saved.activeSince, s.now)
  }
  return saved
}

function visible(s: Locked, r: RunRecord): RunRecord {
  if (sameScope(s.scope, r.scope) && r.matterVersion === s.matterVersion && r.grantVersion === s.grantVersion) return r
  const { pause, ...base } = r
  // 旧题只留下路由归属，不返回版本、授权、私有计划或任务正文。
  const pin=r.notes.find(n=>n.callId==='task-pin')
  let extension=false
  if (pin) {
    try { extension=JSON.parse(pin.text).extension===true }
    catch { /* 损坏的旧归档同样不得暴露 */ }
  }
  return { ...base, ...(extension && {extension:true as const}), notes: [], plan: [] }
}

function live(s: Locked, r: RunRecord) {
  return sameScope(r.scope, s.scope) && r.matterVersion === s.matterVersion && r.grantVersion === s.grantVersion
    && (r.budget.profile.mode !== 'task' || s.active === r.runId)
}
function permitted(s: Locked, r: RunRecord, g: Omit<WriteGuard, 'runId'>) {
  return live(s, r) && r.status === 'running' && r.version === g.expectedVersion
    && sameScope(g.scope, r.scope) && g.matterVersion === r.matterVersion && g.grantVersion === r.grantVersion
    && r.lease !== undefined && r.lease.owner === g.owner && r.lease.generation === g.generation && r.lease.untilMs > s.now
}
function lease(s: Locked, generation: number, owner: string, ttl: number): Lease {
  if (!nonnegative(ttl)) reject('invalid')
  return { owner: identifier(owner), generation, untilMs: nonnegative(s.now + ttl) }
}
function acquire(s: Locked, saved: SavedRun, owner: string, ttl: number) {
  const r = saved.record
  if (!live(s, r) || r.budget.frozen || r.activeMs >= limitsFor(r.budget.profile).deadlineMs) reject('permission')
  r.lease = lease(s, ++saved.generation, owner, ttl)
  r.version++
  r.status = 'running'
  delete r.pause
  return r
}
function stop(saved: SavedRun, status: 'done' | 'failed' | 'cancelled' | 'paused') {
  const r = saved.record
  r.status = status
  delete r.lease
  delete r.pause
  saved.activeSince = null
}
function timedOut(r: RunRecord, now: number) {
  return r.status === 'paused' ? !!r.pause && now - r.pause.sinceMs >= pauseLimit
    : r.status === 'running' && r.activeMs >= limitsFor(r.budget.profile).deadlineMs
}

function reserveAttempt(s: Locked, changes: ChangeSet, input: BeginAttempt): BeginResult {
  const saved = load(s)
  const r = saved.record
  const { guard, runId, call } = input
  if (!permitted(s, r, guard)) return { kind: 'denied', reason: 'permission' }
  const isChat = r.budget.profile.mode === 'chat'
  const tool = call.tool
  if (tool) {
    const pin = r.notes.find(n => n.callId === 'task-pin')
    if (isChat || input.step < 201 || input.step > 600 || !Number.isInteger(input.step) || !pin ||
        !JSON.parse(pin.text).readTools?.includes(tool.name)) return {kind:'denied',reason:'permission'}
  }
  const aux = tool ? 'read-' + input.step : isChat && auxKeys[input.step - 101], direct = isChat && !aux && input.logicalKey === 'chat-direct-' + r.step
  const logicalKey = aux || (direct ? 'chat-direct-' : 'model-') + r.step
  if ((!aux && input.step !== r.step) || (input.logicalKey && logicalKey !== input.logicalKey)
    || (!isChat && input.logicalKey)) return { kind: 'denied', reason: 'conflict' }
  if (s.attempt) {
    const old = s.attempt
    if (digest(call) !== digest(old.charge.call) || old.guard.generation !== guard.generation) {
      return { kind: 'denied', reason: 'conflict' }
    }
    return { kind: 'replay', charge: old.charge }
  }
  if (s.frozen) return { kind: 'denied', reason: 'frozen' }
  if (!isChat && (s.inFlight ?? 0) >= (tool ? 2 : 1)) return {kind:'denied',reason:'conflict'}
  if (call.provider.length > 100 || call.billingAccountRef.length > 128) return { kind: 'denied', reason: 'input' }
  // 补票会把 pending 改为 settled，不得连同“结果不明”的业务裁定一起改掉。
  if (s.runHasMissingReceipt && (isChat || !r.plan.length)) {
    return { kind: 'denied', reason: 'conflict' }
  }
  if (isChat) {
    const decided = (step: number) => s.runAttempts?.get(step+':1')?.decision
    const side = s.runAttempts?.get('101:1')
    const tooLate = input.step === 101 && (r.step !== 1 || s.runSteps?.has(102))
    const wrongPhase = input.step === 102 && (!r.latest || side?.charge.state === 'started') ||
      input.step === 103 && decided(102) !== 'guard_reject' ||
      input.step === 104 && decided(103) !== 'rewrite_ready' ||
      input.step === 105 && decided(102) !== 'guard_pass'
    if (tooLate || wrongPhase || !aux && s.runSteps?.has(102)) return {kind:'denied',reason:'conflict'}
  }
  const latest = aux ? null : r.latest
  // 并发首轮只有首个拿锁的车道核对合计下限。另一条仍须按自身最坏费用足额预留。
  const minimum = isChat && r.budget.calls === 0 && input.minimum !== undefined
    ? Math.max(44_000,input.minimum) : input.minimum
  const result = reserve({ daily: s.daily!, run: r.budget }, input, call, {
    nowMs: s.now, activeMs: r.activeMs, latest, committedReads: s.committedReads, extraUsed: s.extraUsed,
    inFlight: s.inFlight, hasMissingReceipt: s.runHasMissingReceipt, logicalKey, minimum,
  })
  if (result.kind !== 'started') return result
  const approved = {
    runId, scope: r.scope, expectedVersion: r.version, matterVersion: r.matterVersion,
    grantVersion: r.grantVersion, owner: guard.owner, generation: guard.generation,
  }
  r.budget = result.accounts.run
  if (input.step === r.step) r.latest = result.charge
  changes.save = saved
  changes.ledger = {
    kind: 'reserve', daily: result.accounts.daily, logicalKey,
    attempt: { charge: result.charge, guard: approved, startedAt: s.now },
  }
  return { kind: 'started', charge: result.charge, guard: approved }
}

function closeAttempt(s: Locked, changes: ChangeSet, input: FinishAttempt): FinishResult {
  if (!s.attempt) reject('not_found')
  const saved = load(s)
  const r = saved.record
  const previous = s.attempt.charge
  const { receipt } = input
  // 同时比对发起时的代次和当前持有者。新持有者也不能拿自己的 guard 复活旧尝试。
  // 对话只有已授权读取能在这里推进。所有终答都必须走锁定整轮的 finish。
  const update = input.kind === 'commit' && !s.frozen && (r.budget.profile.mode !== 'chat' ||
    !s.runHasMissingReceipt && input.update.actions.every(a => a.kind === 'tool') && r.step <= 4 &&
    (r.step < 4 || !s.extraUsed) && !s.runSteps?.has(102)) && r.step === input.step && r.latest?.attempt === input.attempt
    && s.attempt.guard.generation === input.guard.generation && s.attempt.guard.expectedVersion === input.guard.expectedVersion
    && permitted(s, r, input.guard) ? input.update : undefined
  const checked = update && checkedEffects(update, r.budget.profile, s.messages ?? new Map())
  // 超出供应商票号列的异常输入不能截断后认领。保留原始计量，按非法票号隔离。
  const checkedReceipt = receipt?.providerRequestId && [...receipt.providerRequestId].length > 512
    ? { ...receipt, providerRequestId: '' } : receipt
  const result = settle({ daily: s.daily!, run: r.budget }, previous, checkedReceipt,
    checked && update ? { activeMs: r.activeMs, actions: update.actions } : null, s.claimedBy)
  const { charge, advanced } = result
  if (charge === previous) return { charge, advanced: false }
  if (previous.state === 'started' && input.kind === 'charge_only' && input.retry !== undefined &&
    r.lease?.generation === s.attempt.guard.generation && r.version === s.attempt.guard.expectedVersion) {
    charge.retry = typeof input.retry === 'string' ? input.retry
      : { atMs: nonnegative(s.now + nonnegative(input.retry.delayMs)) }
  }
  r.budget = result.accounts.run
  if (input.step === r.step && r.latest?.attempt === input.attempt) r.latest = charge
  let reason = !receipt ? 'missing' : input.kind === 'commit' ? !update ? 'stale' : !checked ? 'invalid'
    : advanced ? 'committed' : 'charge_only' : validReasons.has(input.reason) ? input.reason : 'invalid'
  let stepResult: string | undefined
  if (input.kind === 'charge_only' && (reason.endsWith('_ready') || reason.startsWith('guard_') || reason === 'side_valid')) {
    const start = s.attempt.guard, expected = input.step === 101 ? { ...start, expectedVersion: r.version } : start
    const roleOK = input.step === 101 ? reason === 'side_valid' : input.step === 103 ? reason === 'rewrite_ready'
      : [102,104,105].includes(input.step) ? reason.startsWith('guard_') : reason === 'body_ready'
    if (previous.state !== 'started' || charge.state !== 'settled' || s.frozen || !input.guard || !permitted(s,r,expected)
      || digest({...input.guard,runId:input.runId}) !== digest(start)) reason = 'stale'
    else if (!roleOK || input.stepResult !== undefined && !/^[a-f0-9]{64}$/.test(input.stepResult)) reason = 'invalid'
    else stepResult = input.stepResult
  }
  const retryPart = typeof charge.retry === 'object' ? String(charge.retry.atMs) : charge.retry
  const decision = s.attempt.decision ?? (retryPart === undefined ? reason : reason + '/' + retryPart)
  if (decision.length > 64) reject('invalid')
  changes.save = saved
  changes.ledger = {
    kind: charge.state === 'settled' ? 'settle' : charge.state === 'pending' ? 'pending' : 'freeze',
    attempt: { ...s.attempt, charge, decision, missingReceipt: s.attempt.missingReceipt || !receipt },
    daily: result.accounts.daily, incoming: receipt, reason, stepResult,
  }
  if (!advanced || !checked || !update) return { charge, advanced: false }
  changes.ledger.update = update
  changes.ledger.operations = checked.operations
  if (checked.operations.length) r.matterVersion++
  if (checked.plan) r.plan = checked.plan
  r.notes = [...r.notes, ...update.notes]
  r.version++
  r.step++
  r.latest = null
  const { next } = update
  if (next.status !== 'running') stop(saved, next.status)
  if (next.status === 'paused') {
    const pin = r.notes.find(n => n.callId === 'task-pin')
    r.pause = { ...next.pause, sinceMs: s.now, ...(pin && { runVersion: r.version, protocolHash: JSON.parse(pin.text).protocolHash }) }
  }
  return { charge, advanced: true, run: r }
}

// 只从锁住的尝试推导参与者。调用方不能通过漏报审核步骤解除约束。
function validateChatCommit(s: Locked, r: RunRecord, cc: ChatCommit) {
  const { bodyAttempt: body, update, resolvedSources: sources, cursor } = cc
  const steps = s.runSteps!, messages = s.messages ?? new Map()
  const checked = checkedEffects(update, r.budget.profile, messages)
  const end = update.actions.at(-1)
  if (r.budget.profile.mode !== 'chat' || s.runHasMissingReceipt || r.budget.money.pending || !checked ||
    body.runId !== r.runId || body.step !== r.step || body.attempt !== r.latest?.attempt || update.next.status !== 'done'
    || update.actions.length > 2 || update.actions.length === 2 && update.actions[0].kind !== 'propose'
    || !end || (end.kind !== 'answer' && end.kind !== 'request_permission') || (checked.operations.length && !cursor)
    || r.budget.actions + update.actions.length > 17 ||
    !verifyResolvedSources(sources.filter(x => !x.kind), messages, s.ledgerSources ?? new Map()) ||
    (cc.external?.length && !s.verifiedExternal) || sources.some(x => x.kind && !cc.external?.some(y => digest(x) === digest(y)))
    || digest(end.kind === 'answer' ? (end.payload as { cites: string[] }).cites : []) !== digest(sources.map(x => x.objectKey ?? x.id))
    || Object.entries(cursor?.checkedMessageIds ?? {}).some(([id,v]) => messages.get(id)?.version !== v)) reject('conflict')
  const stepWinners: { step: number, winner: number, result?: string }[] = []
  function requireStep(step: number, decision: string, result?: string) {
    const winner = step === r.step ? body.attempt : 1, st = steps.get(step)
    const a = s.runAttempts!.get(step + ':' + winner)
    if (!a || !st || st.winner !== null || a.charge.state !== 'settled' || a.decision !== decision ||
      a.guard.generation !== r.lease!.generation || (step === 101 ? a.guard.expectedVersion > r.version : a.guard.expectedVersion !== r.version))
      reject('conflict')
    stepWinners.push({ step, winner, result })
    return st.result
  }
  // 一次性外部原文及可能含有摘录的回答不存档。持久来源只存定位信息，展示时重新核权、回读原文。
  const result = cc.external?.some(e => e.kind === 'temporary') ? digest(cc) :
    JSON.stringify(cc, (_,value) => value?.kind === 'memory' || value?.kind === 'source' ? { ...value, quote:undefined } : value)
  let proof = requireStep(body.step, 'body_ready', result)
  if (cursor) {
    if (!Number.isSafeInteger(cursor.turn) || cursor.turn <= 0 || typeof cursor.stopAsking !== 'boolean') reject('conflict')
    requireStep(101, 'side_valid', JSON.stringify({ ...cursor, ops: checked.operations }))
  } else if (s.runAttempts!.get('101:1')?.decision === 'side_valid') reject('conflict')
  // 即使调用方给出与正文一致的摘要，已提交的读取或补答也不能省去 102。
  const needsGuard = !cursor || cursor.stopAsking || !!s.committedReads ||
    steps.get(body.step)?.logicalKey.startsWith('chat-direct-') ||
    checked.operations.some(op => ['record_correction','record_refusal','reopen_refusal'].includes(op.op))
  if (steps.has(103) || steps.has(104)) {
    const denied = s.runAttempts!.get('102:1')
    if (steps.has(105) || denied?.decision !== 'guard_reject' || denied.guard.generation !== r.lease!.generation ||
      denied.guard.expectedVersion !== r.version || denied.charge.state !== 'settled') reject('conflict')
    const rewrite = requireStep(103, 'rewrite_ready')
    if (!rewrite || requireStep(104, 'guard_pass') !== digest([rewrite,cc])) reject('conflict')
    proof = digest(cc)
  } else if (steps.has(102) || steps.has(105) || needsGuard) {
    proof = requireStep(102, 'guard_pass')
    if (steps.has(105)) {
      if (!proof || requireStep(105, 'guard_pass') !== digest([proof, cc])) reject('conflict')
      proof = digest(cc)
    }
  }
  if (proof !== digest(cc)) reject('conflict')
  return { stepWinners, opStep: 101, operations: checked.operations }
}

export function storeFor(driver: Driver): RecoverableRunStore {
  // 在异步加锁之前复制输入。调用方在等待期间修改参数不会改变已经申请的派发或结算。
  function end(target: RunTarget, command: 'cancel' | 'expire', forced?: 'blocked_version' | 'orphaned_chat') {
    const { runId, scope, expectedVersion } = structuredClone(target)
    return driver.execute({ runId, scope }, (s, changes) => {
      // 允许按原运行和原题目的精确键回收过期任务，绝不将旧内容返回新题。
      const saved = load(s, command === 'cancel' ? scope : undefined)
      const r = saved.record
      if (!sameScope(scope, r.scope)) reject('not_found')
      if (r.version !== expectedVersion || !['running', 'paused'].includes(r.status)) reject('conflict')
      if (command === 'expire' && live(s, r) && !timedOut(r, s.now) && !(forced === 'blocked_version' && r.budget.profile.mode === 'task') &&
        !(forced === 'orphaned_chat' && r.budget.profile.mode === 'chat' && r.status === 'running')) reject('conflict')
      stop(saved, command === 'cancel' ? 'cancelled' : 'failed')
      r.version++
      changes.save = saved
      return visible(s, r)
    })
  }
  return {
    create(args) {
      const command = structuredClone(args)
      const { matterVersion, profile, origin, plan } = command
      const { protocolHash, taskPin } = command
      if (taskPin && (protocolHash || profile.mode !== 'task' || taskPin.v !== 2 || taskPin.archiveFormat !== 1 ||
        taskPin.tier !== profile.tier || taskPin.effort !== 'high' || !/^[a-f0-9]{64}$/.test(taskPin.protocolHash) ||
        !nonnegative(taskPin.approvedCostLimit) || taskPin.approvedCostLimit > limitsFor(profile).costMicroCny)) reject('invalid')
      if (protocolHash !== undefined && (profile.mode !== 'task' || !/^[a-f0-9]{64}$/.test(protocolHash))) reject('invalid')
      const { userId, matterId, topicRevision } = command.scope
      const scope = { userId, matterId, topicRevision }
      if (origin.kind !== 'user' || !nonnegative(matterVersion) || !nonnegative(scope.topicRevision)
        || !Object.keys(profile).every(k => ['mode', 'funding', 'tier'].includes(k))
        || !Array.isArray(plan) || plan.some(item => typeof item !== 'string' || !item.trim())) reject('invalid')
      const requestId = identifier(origin.requestId)
      const hash = digest({ kind: 'create', command })
      return driver.execute({ scope, requestId }, (s, changes) => {
        current(s, scope)
        if (s.prior) {
          if (s.prior.digest !== hash) reject('conflict')
          return visible(s, load(s, scope).record)
        }
        const grantVersion = nonnegative(command.grantVersion ?? s.grantVersion ?? 0)
        if (s.matterVersion !== matterVersion || (s.grantVersion !== undefined && s.grantVersion !== grantVersion)
          || (profile.mode === 'task' && s.active)) reject('conflict')
        const runId = randomUUID()
        const record: RunRecord = {
          runId, origin: { kind: 'user', requestId }, scope, matterVersion, grantVersion, version: 1, status: 'running', step: 1,
          budget: newRunBudget(runId, profile), latest: null,
          notes: taskPin ? [{ callId: 'task-pin', text: JSON.stringify(taskPin) }] :
            protocolHash ? [{ callId: 'task-spec', text: protocolHash }] : [], plan, activeMs: 0,
        }
        if (taskPin) record.budget.money.limit = taskPin.approvedCostLimit
        changes.save = { record, activeSince: s.now, generation: 0 }
        changes.create = true
        changes.request = { id: requestId, digest: hash }
        if (s.grantVersion === undefined) changes.grantVersion = grantVersion
        return record
      })
    },
    get(input, runId, replyId) {
      const scope = structuredClone(input)
      if (replyId !== undefined) identifier(replyId)
      return driver.execute({ runId, scope, replyId }, s => {
        const r = load(s, scope).record
        // 回答已落库、暂停尚未领取时，只放行紧邻且未编辑的本人答复。
        if (r.pause?.action === 'ask_user' && s.replyPosition === s.matterVersion && r.matterVersion + 1 === s.matterVersion) {
          r.matterVersion = s.matterVersion
        }
        return visible(s, r)
      })
    },
    claim(target, owner, ttl) {
      const { runId, scope, expectedVersion } = structuredClone(target)
      return driver.execute({ runId, scope }, (s, changes) => {
        const saved = load(s, scope)
        const r = saved.record
        if (r.version !== expectedVersion || r.status !== 'running' || (r.lease && r.lease.untilMs > s.now)) reject('conflict')
        changes.save = saved
        return acquire(s, saved, owner, ttl)
      })
    },
    renew(input, ttl) {
      const guard = structuredClone(input)
      return driver.execute(guard, (s, changes) => {
        const saved = load(s, guard.scope)
        const r = saved.record
        if (!permitted(s, r, guard) || r.budget.frozen || timedOut(r, s.now)) reject('permission')
        const renewed = lease(s, guard.generation, guard.owner, ttl)
        renewed.untilMs = Math.max(r.lease!.untilMs, renewed.untilMs)
        r.lease = renewed
        changes.save = saved
        return renewed
      })
    },
    beginAttempt(args) {
      const input = structuredClone(args)
      input.call = meter(input.call)
      return driver.execute({ runId: input.runId, accounting: { stage: 'begin', key: input } },
        (s, changes) => reserveAttempt(s, changes, input))
    },
    finishAttempt(args) {
      const input = structuredClone(args)
      input.receipt = invoice(input.receipt)
      const sources = input.kind === 'commit' ? sourceIds(input.update) : []
      return driver.execute({ runId: input.runId, accounting: { stage: 'finish', key: input, receipt: input.receipt, sources } },
        (s, changes) => closeAttempt(s, changes, input))
    },
    resume(target, id, owner, ttl, replyId) {
      const { runId, scope, expectedVersion } = structuredClone(target)
      const requestId = identifier(id)
      if (replyId !== undefined) identifier(replyId)
      const hash = digest({ kind: 'resume', runId, scope, expectedVersion, owner, ttl, replyId })
      return driver.execute({ runId, scope, requestId, replyId }, (s, changes) => {
        const saved = load(s, scope)
        const r = saved.record
        if (s.prior) {
          if (s.prior.digest !== hash || s.prior.runId !== runId) reject('conflict')
          return visible(s, r)
        }
        if (r.version !== expectedVersion || r.status !== 'paused' || !r.pause) reject('conflict')
        if (timedOut(r, s.now)) reject('expired')
        if (replyId !== undefined) {
          if (s.replyPosition !== s.matterVersion || r.matterVersion + 1 !== s.matterVersion) reject('conflict')
          r.matterVersion = s.matterVersion
        }
        saved.activeSince = s.now
        changes.save = saved
        changes.request = { id: requestId, digest: hash }
        return acquire(s, saved, owner, ttl)
      })
    },
    cancel: target => end(target, 'cancel'),
    expire: (target, reason) => end(target, 'expire', reason),
    finish(input, status, observation, commit) {
      const guard = structuredClone(input)
      const note = { callId: observation.callId, text: observation.text }
      if (note.callId === 'task-pin' || note.callId === 'task-spec') reject('invalid')
      const chatCommit = commit ? structuredClone(commit) : undefined
      return driver.execute({
        ...guard,
        finish: {
          external: chatCommit?.external,
          sources: chatCommit ? [...new Set([...sourceIds(chatCommit.update, chatCommit.resolvedSources),
            ...Object.keys(chatCommit.cursor?.checkedMessageIds ?? {})])].sort() : [],
          ledgerKeys: chatCommit?.resolvedSources.flatMap(x => x.objectKey ? [x.objectKey] : []).sort(),
        },
      }, (s, changes) => {
        const saved = load(s, guard.scope)
        const r = saved.record
        if (!permitted(s, r, guard) || (s.inFlight ?? (r.latest?.state === 'started' ? 1 : 0)) > 0 || r.budget.frozen) reject('permission')
        if (status === 'done' && (s.frozen || timedOut(r, s.now))) reject(s.frozen ? 'permission' : 'expired')
        if (status !== 'failed' && status !== 'done' || status === 'done' && r.budget.profile.mode === 'chat' && !chatCommit) reject('invalid')
        if (chatCommit) {
          if (status !== 'done') reject('invalid')
          const committed = validateChatCommit(s, r, chatCommit)
          r.budget.actions += chatCommit.update.actions.length
          if (committed.operations.length) r.matterVersion++
          r.step++
          r.latest = null
          changes.chatCommit = committed
        }
        stop(saved, status)
        r.version++
        r.notes = [...r.notes, note]
        changes.save = saved
        return r
      })
    },
    chatHistory: scope => driver.chatHistory(structuredClone(scope)),
    revokeLedger(args: RevokeLedgerInput) {
      const { scope, requestId, targetObjectKey: key, targetRevision: old, expectedMatterVersion: version, action } = structuredClone(args)
      const hash = digest(['revoke', args]), revision = nonnegative(old) + 1, matterVersion = nonnegative(version) + 1
      return driver.execute({ scope, requestId: identifier(requestId), revoke: identifier(key) }, (s, changes) => {
        current(s, scope)
        if (s.prior) {
          if (s.prior.digest !== hash) reject('conflict')
          return { matterVersion, revision }
        }
        if (s.matterVersion !== version || s.ledgerHeads?.get(key) !== old || !(action === 'relock' ? s.headKind === 'reopen_refusal'
          : action === 'withdraw' && ['record_refusal','record_correction'].includes(s.headKind ?? ''))) reject('conflict')
        const runId = randomUUID(), op = { op: 'revoke_ledger', args: { target_object_key: key, target_revision: old, action, actor: 'user' },
          effects: [{ part: 'content' as const, mode: 'direct' as const }] }
        changes.create = true
        changes.save = { activeSince: null, generation: 0, record: { runId, scope, status: 'done', version: 1, step: 2,
          origin: { kind: 'event', eventId: requestId }, grantVersion: s.grantVersion ?? 0, matterVersion, activeMs: 0,
          budget: newRunBudget(runId, { mode: 'chat', funding: 'personal' }), plan: [], notes: [], latest: null } }
        changes.request = { id: requestId, digest: hash }
        changes.chatCommit = { opStep: 1, operations: [op], stepWinners: [{ step: 1, winner: 1, result: JSON.stringify({ ops: [op] }) }] }
        return { matterVersion, revision }
      })
    },
    setGrantVersion(input, expected, next) {
      const scope = structuredClone(input)
      return driver.execute({ scope }, (s, changes) => {
        current(s, scope)
        if ((s.grantVersion ?? 0) !== nonnegative(expected) || nonnegative(next) <= expected) reject('conflict')
        changes.grantVersion = next
      })
    },
    unsettled: scope => driver.unsettled(structuredClone(scope)),
    recoverable: scope => driver.recoverable(structuredClone(scope)),
  }
}
