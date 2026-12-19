import type { Action } from '@prism/contracts/actions'
import type { Model, ModelReceipt } from '@prism/model'
import type { ScopedReader as RegistryReader, ToolScope } from '@prism/tools/registry'

export type { Model, ModelEvent, ModelMessage, ModelRequest, NativeCall, StopReason, ToolSpec, Usage as TokenUsage } from '@prism/model'
export type { SourceRef, ToolScope } from '@prism/tools/registry'
export type ActionKind = Action['name']
export type Purpose = Extract<Action, { name: 'request_permission' }>['args']['purpose']
export type Role = ToolScope['role']
export type Funding = 'team' | 'personal'
export type RunProfile =
  | { mode: 'chat', funding: Funding }
  | { mode: 'task', tier: 'quick' | 'standard', funding: Funding }
  | { mode: 'task', tier: 'deep', funding: 'personal' }
export type RunOrigin =
  | { kind: 'user', requestId: string }
  | { kind: 'schedule', scheduleId: string }
  | { kind: 'event', eventId: string }

// 服务端解析。题目版本对应 matter.topic，事项版本另做写入校验。
export interface Scope { userId: string, matterId: string, topicRevision: number }
// 只保留服务端的计费账号引用，不传递密钥。请求号由模型传输层提供。
export interface BillingIdentity { provider: string, billingAccountRef: string }
export type Receipt = ModelReceipt & BillingIdentity & { toolCostMicros?: number }

// 单价单位为百分之一微元/token。跨日回执沿用开始时冻结的价表。
export interface Quote { version: string, period: string, miss: number, hit: number, output: number }
export interface Pricing { quote(atMs: number): Quote | null }
export interface ModelCall extends BillingIdentity {
  inputTokens: number // 完整序列化请求，含模板、工具、续传及历史
  inputLimit: number
  maxTokens: number
  quote: Quote
  // 按次结算的外部只读工具单列。其 token 计数和单价必须全为零。
  tool?: {name:'search' | 'read_source',maxCostMicros:number}
}

// 金额均为整数微元。一次事务只载入相关运行和某一天的额度。
export interface Balance { limit: number, settled: number, reserved: number, pending: number }
export interface RunBudget {
  runId: string
  profile: RunProfile
  calls: number
  actions: number
  money: Balance
  frozen: boolean
}
export interface DailyBudget { day: string, funding: Funding, user: Balance, team: Balance }
export interface Accounts { run: RunBudget, daily: DailyBudget }
export interface AttemptKey { runId: string, step: number, attempt: 1 | 2 }
export interface AttemptCharge extends AttemptKey {
  day: string
  funding: Funding
  call: ModelCall
  amount: number
  state: 'started' | 'pending' | 'settled' | 'frozen'
  retry?: 'stop' | 'cancelled' | { atMs: number } // 业务裁定独立于票据状态，补票不能重开自动重试
  receipt?: Receipt
  reconcilable?: boolean // 跨题扫描只暴露可冲销状态，不暴露旧题业务内容
}
export type BudgetDenial = 'conflict' | 'frozen' | 'time' | 'calls' | 'actions' | 'input' | 'team' | 'user' | 'run'

// 时间戳为 Unix 毫秒。租约和活动时间以数据库时间为准。
export interface Lease { owner: string, generation: number, untilMs: number }
export interface RunTarget { runId: string, scope: Scope, expectedVersion: number }
export interface WriteGuard extends RunTarget {
  matterVersion: number
  grantVersion: number
  owner: string
  generation: number
}
export interface Observation { callId: string, text: string }
export interface Pause { action: 'ask_user' | 'request_permission', payload: unknown }
export interface TaskVersionPin {
  // 仅标记由宿主扩展承接生命周期。权限变化后也必须避免交给默认执行器。
  extension?: true
  readTools?: readonly ('search' | 'read_source')[]
  v: 2, archiveFormat: 1, promptVersion: 'task-1' | 'task-2', capabilityVersion: string,
  toolsDigest: string, toolsVersion: number, modelId: string, effort: 'high', tier: 'quick' | 'standard' | 'deep',
  pricingVersion: string, approvedCostLimit: number, protocolHash: string
}
export interface RunRecord {
  extension?: true
  runId: string
  origin: RunOrigin
  scope: Scope
  matterVersion: number
  grantVersion: number
  version: number
  status: 'running' | 'paused' | 'done' | 'failed' | 'cancelled'
  lease?: Lease
  pause?: Pause & { sinceMs: number, runVersion?: number, protocolHash?: string }
  activeMs: number
  budget: RunBudget
  step: number
  latest: AttemptCharge | null // 当前步骤最后一次尝试，恢复时先处理 started
  plan: readonly string[]
  notes: readonly Observation[]
}

// 仅接收整批校验并解析完引用的内部操作。外部读取先登记意图，提交后才派发。
export type CheckedAction =
  | { kind: 'propose', ops: readonly unknown[] }
  | { kind: Exclude<ActionKind, 'propose'>, payload: unknown }
  | { kind: 'tool', name: string, callId: string, args: unknown }
export interface StepUpdate {
  actions: readonly CheckedAction[]
  notes: readonly Observation[]
  next: { status: 'running' | 'done' } | { status: 'paused', pause: Pause }
}
export type ChatDecision = 'body_ready' | 'side_valid' | 'guard_pass' | 'guard_reject' | 'rewrite_ready'
export type ChargeReason = 'invalid' | 'cancelled' | 'expired' | 'stale' | 'failed' | 'reconcile' | ChatDecision
export interface ResolvedSource {
  id: string, version: number, quote: string, start: number, end: number
  objectKey?: string, revision?: number
  kind?: 'memory' | 'source' | 'temporary', originId?: string, sourceVersion?: number, hash?: string, local?:boolean
}
export interface ChatCursor { turn: number, checkedMessageIds: Record<string, number>, stopAsking: boolean, coverage?: import('./understanding.ts').CoverageItem[] }
export interface ChatCommit {
  bodyAttempt: AttemptKey, cursor?: ChatCursor, update: StepUpdate, resolvedSources: ResolvedSource[]
  external?: ResolvedSource[], question?: string, askedKey?: string
}
export interface RevokeLedgerInput {
  scope: Scope, requestId: string, expectedMatterVersion: number
  targetObjectKey: string, targetRevision: number, action: 'withdraw' | 'relock'
}
export interface BeginAttempt extends AttemptKey { guard: Omit<WriteGuard, 'runId'>, call: ModelCall, logicalKey?: string, minimum?: number }
export type BeginResult =
  | { kind: 'started', charge: AttemptCharge, guard: WriteGuard }
  | { kind: 'replay', charge: AttemptCharge } // 不可再次发请求
  | { kind: 'denied', reason: BudgetDenial | 'permission' }
export type FinishAttempt = AttemptKey & {
  receipt: Receipt | null // 缺回执不代表免费
} & (
  | { kind: 'commit', guard: Omit<WriteGuard, 'runId'>, update: StepUpdate }
  | { kind: 'charge_only', reason: ChargeReason, guard?: Omit<WriteGuard, 'runId'>, stepResult?: string,
    retry?: 'stop' | 'cancelled' | { delayMs: number } }
)
export interface FinishResult { charge: AttemptCharge, advanced: boolean, run?: RunRecord }

// 适配器绑定已鉴权的会话。锁序为会话/主体、事项、团队日额、个人日额、运行、步骤/尝试。
// 转手递增 generation。任务含暂停期，同一事项最多一个。
export interface RunStore {
  chatHistory(scope: Scope): Promise<import('./store/driver.ts').HistoryEntry[]>
  create(input: { scope: Scope, matterVersion: number, grantVersion?: number, origin: RunOrigin, profile: RunProfile, plan: readonly string[], protocolHash?: string, taskPin?: TaskVersionPin }): Promise<RunRecord>
  get(scope: Scope, runId: string, replyId?: string): Promise<RunRecord>
  claim(target: RunTarget, owner: string, ttlMs: number): Promise<RunRecord>
  renew(guard: WriteGuard, ttlMs: number): Promise<Lease>
  // 短事务一核对版本、租约、状态、权限和重试次数，预留并写 started。
  beginAttempt(input: BeginAttempt): Promise<BeginResult>
  // 短事务二按原预留日结算。仅首次且校验仍有效时提交动作、存档和推进（含暂停）。
  finishAttempt(input: FinishAttempt): Promise<FinishResult>
  resume(target: RunTarget, requestId: string, owner: string, ttlMs: number, replyId?: string): Promise<RunRecord>
  cancel(target: RunTarget): Promise<RunRecord>
  finish(guard: WriteGuard, status: 'done' | 'failed', result: Observation, chatCommit?: ChatCommit): Promise<RunRecord>
}

// 读取正文统一走 #7 的 read(SourceRef)。仅在同一范围内增加检索能力。
export interface ScopedReader extends RegistryReader {
  relevant(query: { text: string, purpose: string, limit: number }): Promise<readonly { id: string, version: number, text: string }[]>
}
export interface ReadPort { scoped(scope: Scope): ScopedReader }
export type Tools = Pick<typeof import('@prism/tools/registry'), 'visibleTools' | 'requireRead' | 'requireAction'>
export interface Clock {
  now(): number
  sleep(ms: number, signal: AbortSignal): Promise<void>
}
export interface TraceSink {
  emit(event: AttemptKey & { type: string, atMs: number, code?: string }): void
}
export interface AgentPorts {
  model: Model
  read: ReadPort
  tools: Tools
  runs: RunStore
  clock: Clock
  trace: TraceSink
  pricing: Pricing
}
