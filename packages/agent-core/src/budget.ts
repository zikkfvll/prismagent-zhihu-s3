import type { ModelReceipt } from '@prism/model'
import type {
  Accounts, AttemptCharge, AttemptKey, Balance, BudgetDenial, CheckedAction, Clock, DailyBudget,
  BillingIdentity, Funding, ModelCall, Quote, Receipt, RunBudget, RunProfile, TokenUsage,
} from './ports.ts'

export const chatLimits = { toolSteps: 4, firstMs: 8_000, totalMs: 20_000 }
const limits = {
  // 每步仍至多四个动作。留一个调用和一个动作给无工具补答，重试也占用调用数。
  chat: { calls: chatLimits.toolSteps + 1, actions: chatLimits.toolSteps * 4 + 1,
    costMicroCny: 80_000, deadlineMs: chatLimits.totalMs },
  quick: { calls: 8, actions: 32, costMicroCny: 300_000, deadlineMs: 120_000 },
  standard: { calls: 30, actions: 120, costMicroCny: 1_000_000, deadlineMs: 480_000 },
  deep: { calls: 100, actions: 400, costMicroCny: 3_000_000, deadlineMs: 1_500_000 },
} as const

export function limitsFor(profile: RunProfile) {
  if (profile.funding !== 'team' && profile.funding !== 'personal') throw new RangeError('未知资金来源')
  if (profile.mode === 'chat') return { ...limits.chat }
  if (profile.mode !== 'task' || !['quick', 'standard', 'deep'].includes(profile.tier)) throw new RangeError('未知档位')
  if (profile.tier === 'deep' && profile.funding !== 'personal') throw new RangeError('深入档仅限自带 Key')
  return { ...limits[profile.tier] }
}

function integer(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('需要非负安全整数')
  return n
}

function balance(limit: number): Balance {
  return { limit: integer(limit), settled: 0, reserved: 0, pending: 0 }
}

export function available(b: Balance) {
  return integer(integer(b.limit) - integer(b.settled) - integer(b.reserved) - integer(b.pending))
}

export function newRunBudget(runId: string, profile: RunProfile): RunBudget {
  return { runId, profile: { ...profile }, calls: 0, actions: 0, money: balance(limitsFor(profile).costMicroCny), frozen: false }
}

// 北京时间自然日。恢复时只切换日账，运行账和旧尝试的预留日不变。
export function beijingDay(atMs: number) {
  return new Date(integer(atMs) + 8 * 3_600_000).toISOString().slice(0, 10)
}

export function dailyBudget(atMs: number, funding: Funding): DailyBudget {
  return {
    day: beijingDay(atMs), funding,
    user: balance(funding === 'team' ? 1_000_000 : 3_000_000),
    team: balance(30_000_000),
  }
}

export function costMicroCny(price: Quote, usage: TokenUsage) {
  if (price.hit > price.miss) throw new RangeError('命中价超过预留价')
  const total = BigInt(integer(price.miss)) * BigInt(integer(usage.inputMissTokens))
    + BigInt(integer(price.hit)) * BigInt(integer(usage.inputHitTokens))
    + BigInt(integer(price.output)) * BigInt(integer(usage.outputTokens))
  return integer(Number((total + 99n) / 100n))
}

export function actionCost(actions: readonly CheckedAction[]): number | null {
  if (actions.length === 0 || actions.length > 4) return null
  for (const action of actions) {
    if (action.kind === 'propose' && (action.ops.length === 0 || action.ops.length > 8)) return null
  }
  return actions.length
}

// 只构建新快照，任一步失败都不改原账。事务/行锁由 RunStore 提供。
function updateBalances({ daily, run }: Accounts, change: (b: Balance) => Balance): Accounts {
  const team = run.profile.funding === 'team' ? change(daily.team) : daily.team
  const user = change(daily.user)
  const money = change(run.money)
  return { daily: { ...daily, team, user }, run: { ...run, money } }
}

type Reservation =
  | { kind: 'denied', reason: BudgetDenial }
  | { kind: 'replay', charge: AttemptCharge }
  | { kind: 'started', accounts: Accounts, charge: AttemptCharge }

// 主回答重试占用的一次单独计入，否则“重答、首审、改写、复审”必然差一次。任何情况仍不超过 8 次。
export function effectiveCallCap(profile: RunProfile, committedReads = 0, bodyRetried = false) {
  if (profile.mode !== 'chat') return limitsFor(profile).calls
  const r = Math.min(4, Math.max(0, integer(committedReads)))
  return r === 4 ? 7 : Math.min(5 + r + Number(bodyRetried), 8)
}
export function chatRoleLimit(step: number) {
  return step >= 1 && step <= 5 ? { inputLimit: 8_000, maxTokens: 2_000 }
    : step === 101 ? { inputLimit: 4_000, maxTokens: 500 }
      : step === 103 ? { inputLimit: 5_000, maxTokens: 800 }
        : step === 102 || step === 104 || step === 105 ? { inputLimit: 5_500, maxTokens: 400 } : null
}

// latest 必须从同一短事务里按 (runId, step) 读取。不能用进程内缓存决定是否重发。
export function reserve(
  accounts: Accounts, key: AttemptKey, call: ModelCall,
  snapshot: { nowMs: number, activeMs: number, latest: AttemptCharge | null, committedReads?: number, extraUsed?: boolean, inFlight?: number, hasMissingReceipt?: boolean, logicalKey?: string, minimum?: number },
): Reservation {
  const { run, daily } = accounts, { profile } = run, { latest, nowMs, activeMs } = snapshot
  const limit = limitsFor(profile), isChat = profile.mode === 'chat'
  if (key.runId !== run.runId || daily.day !== beijingDay(nowMs) || daily.funding !== profile.funding
    || run.money.limit > limit.costMicroCny) throw new Error('运行或日账不匹配')
  if (latest && (latest.runId !== key.runId || latest.step !== key.step)) throw new Error('尝试与步骤不匹配')
  if (key.attempt !== 1 && key.attempt !== 2) throw new RangeError('每步至多重试一次')
  if (latest?.attempt === key.attempt) return { kind: 'replay', charge: latest }
  if (latest?.retry !== undefined && (typeof latest.retry === 'string' || latest.retry.atMs > nowMs)) return { kind: 'denied', reason: 'conflict' }
  if (run.frozen) return { kind: 'denied', reason: 'frozen' }
  const remaining = limit.deadlineMs - integer(activeMs), cap = effectiveCallCap(profile, snapshot.committedReads, snapshot.extraUsed)
  if (remaining <= 0 || (!isChat && key.attempt === 2 && remaining < 5_000)) return { kind: 'denied', reason: 'time' }
  if (!call.tool && integer(run.calls) >= cap) return { kind: 'denied', reason: 'calls' }
  if (integer(run.actions) >= limit.actions) return { kind: 'denied', reason: 'actions' }
  const role = isChat ? chatRoleLimit(key.step) : null
  const isAux = isChat && key.step >= 101
  const inFlight = snapshot.inFlight ?? (run.money.reserved > 0 ? 1 : 0)
  // 重答与改写各限一次。改写每轮只有 103 这一个尝试号，重复申请只会重放。
  const consumesExtra = key.attempt === 2 || !!snapshot.logicalKey?.startsWith('chat-direct-')
  if (isChat && (!role || snapshot.hasMissingReceipt || run.money.pending > 0 || inFlight >= 2
    || (key.step === 5 && !consumesExtra) || (key.step === 103 && run.calls + 2 > cap)
    || (isAux && key.attempt !== 1) || (consumesExtra && snapshot.extraUsed) || (key.step === 103 && (snapshot.committedReads ?? 0) >= 4))) {
    return { kind: 'denied', reason: 'conflict' }
  }
  if (key.attempt === 1) {
    if (latest || (isChat && !isAux && key.step > (snapshot.committedReads ?? run.actions) + 1)) return { kind: 'denied', reason: 'conflict' }
  } else if (!latest || (latest.state !== 'settled' && (isChat || latest.state !== 'pending'))) return { kind: 'denied', reason: 'conflict' }
  if (!validIdentity(call)) return { kind:'denied',reason:'input' }
  if (call.tool) {
    if (isChat || !['search','read_source'].includes(call.tool.name) || key.attempt !== 1 ||
      [call.inputTokens,call.inputLimit,call.maxTokens,call.quote.hit,call.quote.miss,call.quote.output].some(n => n !== 0) ||
      !Number.isSafeInteger(call.tool.maxCostMicros) || call.tool.maxCostMicros < 0) return { kind:'denied',reason:'input' }
  } else if (integer(call.inputTokens) > integer(call.inputLimit) || !call.inputLimit || !integer(call.maxTokens)
    || (role && (call.inputLimit > role.inputLimit || call.maxTokens > role.maxTokens))) return { kind: 'denied', reason: 'input' }

  const amount = call.tool?.maxCostMicros ?? costMicroCny(call.quote, {
    inputMissTokens: call.inputLimit, inputHitTokens: 0, outputTokens: call.maxTokens,
  })
  const needed = Math.max(amount, integer(snapshot.minimum ?? 0))
  if (profile.funding === 'team' && available(daily.team) < needed) return { kind: 'denied', reason: 'team' }
  if (available(daily.user) < needed) return { kind: 'denied', reason: 'user' }
  if (available(run.money) < needed) return { kind: 'denied', reason: 'run' }

  const next = updateBalances(accounts, b => ({ ...b, reserved: b.reserved + amount }))
  if (call.tool) next.run.actions++
  else next.run.calls++
  const charge: AttemptCharge = {
    runId: key.runId, step: key.step, attempt: key.attempt, day: daily.day, funding: profile.funding,
    call: { ...call, quote: { ...call.quote } }, amount, state: 'started',
  }
  return { kind: 'started', accounts: next, charge }
}

function validIdentity(value: BillingIdentity) {
  return [value.provider, value.billingAccountRef].every(s => typeof s === 'string' && s.trim().length > 0)
}

export function bindReceipt({ provider, billingAccountRef }: BillingIdentity, receipt: ModelReceipt): Receipt {
  return { provider, billingAccountRef, usage: { ...receipt.usage },
    ...(receipt.providerRequestId !== undefined && { providerRequestId: receipt.providerRequestId }) }
}

// 无请求号只按尝试号核账。用元组编码，避免账号或请求号内的分隔符造成撞号。
export function receiptKey({ provider, billingAccountRef, providerRequestId }: Receipt) {
  return providerRequestId === undefined ? null : JSON.stringify([provider, billingAccountRef, providerRequestId])
}

function sameReceipt(a: Receipt, b: Receipt) {
  return a.toolCostMicros === b.toolCostMicros && a.provider === b.provider && a.billingAccountRef === b.billingAccountRef && receiptKey(a) === receiptKey(b)
    && a.usage.inputMissTokens === b.usage.inputMissTokens
    && a.usage.inputHitTokens === b.usage.inputHitTokens
    && a.usage.outputTokens === b.usage.outputTokens
}

function validUsage(usage: TokenUsage, call: ModelCall) {
  return [usage.inputMissTokens, usage.inputHitTokens, usage.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)
    && usage.inputMissTokens + usage.inputHitTokens <= call.inputLimit && usage.outputTokens <= call.maxTokens
}

type Settlement = { accounts: Accounts, charge: AttemptCharge, advanced: boolean }

// 适配器从锁定的尝试记录取 charge。失去租约、取消、校验失败等只结算，传 null 代替业务结果。
export function settle(
  accounts: Accounts, charge: AttemptCharge, receipt: Receipt | null,
  commit: { activeMs: number, actions: readonly CheckedAction[] } | null,
  // RunStore 在同一事务中按 receiptKey 读到的已有归属，不能用进程内全局集合。
  claimedBy: AttemptKey | null = null,
): Settlement {
  const { run, daily } = accounts
  if (charge.runId !== run.runId || charge.day !== daily.day || charge.funding !== run.profile.funding
    || charge.funding !== daily.funding) {
    throw new Error('运行、预留日或资金来源不匹配')
  }
  const unchanged = { accounts, charge, advanced: false }
  if (charge.state === 'frozen') return unchanged
  const conflict = receipt && (receipt.provider !== charge.call.provider
    || receipt.billingAccountRef !== charge.call.billingAccountRef
    || (receipt.providerRequestId !== undefined && !receipt.providerRequestId.trim())
    || (receiptKey(receipt) !== null && claimedBy && (claimedBy.runId !== charge.runId
      || claimedBy.step !== charge.step || claimedBy.attempt !== charge.attempt))
    || (charge.call.tool ? !Number.isSafeInteger(receipt.toolCostMicros) || receipt.toolCostMicros! < 0 ||
      receipt.toolCostMicros! > charge.amount : receipt.toolCostMicros !== undefined)
    || !validUsage(receipt.usage, charge.call))
  if (charge.state === 'settled' && !conflict
    && (!receipt || (charge.receipt && sameReceipt(charge.receipt, receipt)))) return unchanged

  const amount = integer(charge.amount)
  if (!receipt || conflict || charge.state === 'settled') {
    if (!receipt && charge.state === 'pending') return unchanged
    const next = charge.state !== 'started' ? accounts : updateBalances(accounts, b => ({
      ...b, reserved: integer(b.reserved - amount), pending: integer(b.pending + amount),
    }))
    if (receipt) return {
      accounts: { ...next, run: { ...next.run, frozen: true } },
      charge: { ...charge, state: 'frozen' }, advanced: false,
    }
    return { accounts: next, charge: { ...charge, state: 'pending' }, advanced: false }
  }

  const cost = receipt.toolCostMicros ?? costMicroCny(charge.call.quote, receipt.usage)
  if (cost > amount) throw new RangeError('费用超出预留')
  const from = charge.state === 'pending' ? 'pending' : 'reserved'
  const next = updateBalances(accounts, b => ({
    ...b, [from]: integer(b[from] - amount), settled: integer(b.settled + cost),
  }))
  const limit = limitsFor(run.profile)
  const actions = commit && actionCost(commit.actions)
  const advanced = !charge.call.tool && charge.state === 'started' && !run.frozen && commit !== null && actions !== null
    && integer(commit.activeMs) < limit.deadlineMs && integer(run.actions) + actions <= limit.actions
  if (advanced) next.run.actions += actions
  return {
    accounts: next, advanced,
    charge: { ...charge, state: 'settled', receipt: { ...receipt, usage: { ...receipt.usage } } },
  }
}

// 模型和工具共享同一个 signal。调用方在 finally 中 dispose，避免遗留定时器。
export function deadline(clock: Clock, atMs: number, parent?: AbortSignal) {
  const timeout = new AbortController()
  const timer = new AbortController()
  const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal
  const dispose = () => timer.abort()
  const expire = () => {
    if (!timer.signal.aborted) timeout.abort(new DOMException('运行超时', 'TimeoutError'))
  }
  const ms = atMs - clock.now()
  if (ms <= 0) expire()
  else if (!signal.aborted) {
    signal.addEventListener('abort', dispose, { once: true })
    void clock.sleep(ms, timer.signal).then(expire, error => {
      if (!timer.signal.aborted) timeout.abort(error)
    })
  }
  return { signal, dispose }
}
