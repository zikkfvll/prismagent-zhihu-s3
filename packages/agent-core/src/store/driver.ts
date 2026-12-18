import { createHash } from 'node:crypto'
import { dailyBudget } from '../budget.ts'
import type {
  AttemptCharge, AttemptKey, ChatCursor, DailyBudget, Funding, Receipt, ResolvedSource, RevokeLedgerInput, RunRecord, RunStore, RunTarget,
  Scope, StepUpdate, WriteGuard,
} from '../ports.ts'

export interface RecoverableRunStore extends RunStore {
  unsettled(scope: Scope): Promise<AttemptCharge[]>
  recoverable(scope: Scope): Promise<RunTarget[]>
  // orphaned_chat 只供进程启动时收回上一进程遗留的对话。对话没有续跑路径，租约持有者已随进程退出。
  expire(target: RunTarget, reason?: 'blocked_version' | 'orphaned_chat'): Promise<RunRecord>
  setGrantVersion(scope: Scope, expected: number, next: number): Promise<void>
  revokeLedger(input: RevokeLedgerInput): Promise<{ matterVersion: number, revision: number }>
}

// 由服务端构造，日额只能收紧。团队键不得由模型、访客或每次请求自行指定。
export interface StoreOptions { teamId?: string, teamLimit?: number, userLimit?: number }
export const pauseLimit = 7 * 86_400_000

export interface SavedRun {
  record: RunRecord
  generation: number // 暂停时 lease 不存在，但不能丢掉最后一代
  activeSince: number | null
}

export interface StoredAttempt { charge: AttemptCharge, guard: WriteGuard, startedAt: number, missingReceipt?: boolean, decision?: string }
export interface StoredStep { step: number, logicalKey: string, attempts: number, winner: number | null, result: string | null }

export interface Message { id: string, version: number, text: string, position?: number }
export interface OperationRecord {
  op: string
  args: Record<string, unknown>
  source?: Omit<Message, 'text'> & { start: number, end: number, quote: string }
  effects: { part: 'content' | 'assignment' | 'gap', mode: 'direct' | 'confirm' }[]
}

// 先给出本次需要的键，存储层才能在运行行之前锁住正确的原日额度。
export interface LockRequest {
  replyId?: string, scope?: Scope, runId?: string, requestId?: string
  accounting?: { stage: 'begin' | 'finish', key: AttemptKey, receipt?: Receipt | null, sources?: string[] }
  finish?: { sources?: string[], ledgerKeys?: string[], external?: ResolvedSource[] }
  revoke?: string
}
export interface Locked {
  verifiedExternal?: boolean
  replyPosition?: number, scope: Scope, matterVersion: number, grantVersion?: number, active?: string
  prior?: { runId: string, digest: string }, now: number, saved?: SavedRun, attempt?: StoredAttempt
  committedReads?: number, extraUsed?: boolean
  inFlight?: number, runHasMissingReceipt?: boolean, runSteps?: Map<number, StoredStep>, runAttempts?: Map<string, StoredAttempt>
  daily?: DailyBudget, frozen?: boolean, claimedBy?: AttemptKey, messages?: Map<string, Message>, ledgerHeads?: Map<string, number>, ledgerSources?: Map<string, ResolvedSource>, headKind?: string
}
export interface LedgerWrite {
  attempt: StoredAttempt, daily: DailyBudget, kind: 'reserve' | 'pending' | 'settle' | 'freeze'
  reason?: string, logicalKey?: string, stepResult?: string, incoming?: Receipt | null, update?: StepUpdate, operations?: OperationRecord[]
}
export interface ChatCommitWrite { stepWinners: { step: number, winner: number, result?: string }[], opStep: number, operations: OperationRecord[] }
export type HistoryEntry = Partial<ChatCursor> & { ops: OperationRecord[] }
export interface ChangeSet { save?: SavedRun, create?: boolean, grantVersion?: number, request?: { id: string, digest: string }, ledger?: LedgerWrite, chatCommit?: ChatCommitWrite }

export function summarizeRun(steps: Iterable<StoredStep>, attempts: Iterable<StoredAttempt>) {
  const entries = [...steps], calls = [...attempts]
  return {
    runSteps: new Map(entries.map(s => [s.step, s])), runAttempts: new Map(calls.map(a => [a.charge.step + ':' + a.charge.attempt, a])),
    committedReads: entries.filter(s => s.step <= 4 && s.winner !== null).length,
    extraUsed: entries.some(s => s.logicalKey.startsWith('chat-direct-') || s.attempts > 1 || s.step === 103),
    inFlight: calls.filter(a => a.charge.state === 'started').length,
    runHasMissingReceipt: calls.some(a => a.missingReceipt || a.charge.state === 'pending'),
  }
}

export interface Driver extends Pick<RunStore, 'chatHistory'> {
  // 业务裁定是同步函数，绝不在持锁期间等待模型或工具。
  execute<T>(keys: LockRequest, decide: (state: Locked, change: ChangeSet) => T): Promise<T>
  unsettled(scope: Scope): Promise<AttemptCharge[]>
  recoverable(scope: Scope): Promise<RunTarget[]>
}

export function reject(code: 'invalid' | 'conflict' | 'not_found' | 'expired' | 'permission'): never {
  throw Object.assign(new Error(code), { code })
}
export function sameScope(a: Scope, b: Scope) {
  return a.userId === b.userId && a.matterId === b.matterId && a.topicRevision === b.topicRevision
}
export function identifier(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) reject('invalid')
  return value
}
export function nonnegative(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) reject('invalid')
  return n
}
export function newDaily(ms: number, funding: Funding, options: StoreOptions) {
  const daily = dailyBudget(ms, funding)
  if (options.teamLimit !== undefined) daily.team.limit = Math.min(daily.team.limit, nonnegative(options.teamLimit))
  if (options.userLimit !== undefined) daily.user.limit = Math.min(daily.user.limit, nonnegative(options.userLimit))
  return daily
}

export function digest(value: unknown): string {
  // 递归排序对象键，同时保留数组顺序、原话空格和嵌套参数。
  const canonical = JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
  })
  return createHash('sha256').update(canonical).digest('hex')
}
