import { beijingDay, limitsFor, receiptKey } from '../budget.ts'
import type { AttemptKey, Balance, Scope } from '../ports.ts'
import {
  identifier, newDaily, nonnegative, pauseLimit, reject, sameScope, summarizeRun,
  type ChangeSet, type Driver, type Locked, type Message, type OperationRecord,
  type SavedRun, type StoredAttempt, type StoredStep, type StoreOptions,
} from './driver.ts'
import { liveRevision, opObjectKey } from './effects.ts'
import { storeFor } from './service.ts'

const key = (...args: (number | string)[]) => JSON.stringify(args)
const matterKey = (s: Scope) => key(s.userId, s.matterId)
const scopeKey = (s: Scope) => key(s.userId, s.matterId, s.topicRevision)
const stepKey = (runId: string, step: number) => key(runId, step)
const attemptKey = (a: AttemptKey) => key(a.runId, a.step, a.attempt)
const headKey = (s: Scope, objectKey: string) => key(s.userId, s.matterId, s.topicRevision, objectKey)

interface Matter {
  scope: Scope
  version: number
  messages: Map<string, Message>
}

export function memoryRunDatabase() {
  const matters = new Map<string, Matter>()
  return {
    matters,
    seed(scope: Scope, version: number, messages: readonly Message[] = []) {
      matters.set(matterKey(scope), {
        scope: { ...scope }, version, messages: new Map(messages.map(m => [m.id, { ...m }])),
      })
    },
    grants: new Map<string, number>(),
    tasks: new Map<string, string>(),
    requests: new Map<string, { runId: string, digest: string }>(),
    runs: new Map<string, SavedRun>(),
    teams: new Map<string, string>(),
    steps: new Map<string, StoredStep>(),
    attempts: new Map<string, StoredAttempt>(),
    receipts: new Map<string, AttemptKey>(),
    balances: new Map<string, Balance>(),
    frozen: new Set<string>(),
    operations: new Map<string, OperationRecord>(),
    revisions: new Map<string, {revision:number,source?:OperationRecord['source']}[]>(),
    heads: new Map<string, number>(), headKinds: new Map<string, string>(),
  }
}

export interface MemoryOptions extends StoreOptions {
  database: ReturnType<typeof memoryRunDatabase>
  now?: () => number
}

export function memoryRunStore(userId: string, options: MemoryOptions) {
  const { database: db, now = Date.now } = options
  const teamId = identifier(options.teamId ?? 'team')
  function matter(scope: Scope) {
    const row = db.matters.get(matterKey(scope))
    if (scope.userId !== userId || !row) reject('not_found')
    return row
  }
  function rows(scope: Scope, allTopics = true) {
    const row = matter(scope)
    if (!sameScope(row.scope, scope)) reject('not_found')
    return [...db.runs.values()].filter(r => db.teams.get(r.record.runId) === teamId
      && r.record.scope.userId === scope.userId && r.record.scope.matterId === scope.matterId
      && (allTopics || r.record.scope.topicRevision === scope.topicRevision))
  }
  function runStats(runId: string) {
    return summarizeRun(
      [...db.steps.entries()].filter(([k]) => JSON.parse(k)[0] === runId).map(([, v]) => structuredClone(v)),
      [...db.attempts.values()].filter(a => a.charge.runId === runId).map(a => structuredClone(a)),
    )
  }
  function applyOps(scope: Scope, runId: string, step: number, operations: OperationRecord[], item: Matter, nextVersion: number) {
    item.version = nextVersion
    operations.forEach((op, index) => {
      db.operations.set(key(runId, step, index), op)
      for (const e of op.effects) if (e.mode === 'direct') {
        const hk = headKey(scope, opObjectKey(runId, step, index, op))
        db.heads.set(hk, (db.heads.get(hk) ?? 0) + 1)
        db.headKinds.set(hk, op.op)
        db.revisions.set(hk,[{revision:db.heads.get(hk)!,source:op.source},...db.revisions.get(hk) ?? []])
      }
    })
  }

  const driver: Driver = {
    // 同步裁定完成后一次提交，不在读快照与写回之间让出执行权。
    async execute(input, decide) {
      const prior = input.requestId ? db.requests.get(key(userId, input.requestId)) : undefined
      const runId = input.runId ?? prior?.runId
      const saved = runId ? db.runs.get(runId) : undefined
      if (runId && (!saved || saved.record.scope.userId !== userId || db.teams.get(runId) !== teamId)) reject('not_found')
      const scope = input.scope ?? saved?.record.scope
      if (!scope) reject('invalid')
      const item = matter(scope)
      const sk = scopeKey(scope)
      const s: Locked = {
        scope: item.scope, matterVersion: item.version, active: db.tasks.get(sk), prior, saved,
        now: nonnegative(now()), grantVersion: db.grants.get(sk),
      }
      if (input.replyId) {
        const response = item.messages.get(input.replyId)
        if (response?.version === 1) s.replyPosition = response.position
      }
      const keys: [string, 'team' | 'user'][] = []
      if ((input.accounting || input.finish) && saved) {
        const st = runStats(saved.record.runId)
        Object.assign(s, st)
        if (input.finish) {
          const { funding } = saved.record.budget.profile
          const days = new Set([...st.runAttempts.values()].map(a => a.charge.day).concat(beijingDay(s.now)))
          for (const day of days) {
            if ((funding === 'team' && db.frozen.has(key('team', teamId, day))) || db.frozen.has(key('user', funding, userId, day))) s.frozen = true
          }
          s.messages = item.messages
          s.ledgerSources = new Map()
          for (const ok of input.finish.ledgerKeys ?? []) {
            const live = liveRevision(ok,db.revisions.get(headKey(scope,ok)) ?? [],item.messages)
            if (live) s.ledgerSources.set(ok,live)
          }
        }
      }
      if (input.revoke) {
        const hk = headKey(scope, input.revoke), rev = db.heads.get(hk)
        s.headKind = db.headKinds.get(hk)
        if (rev) s.ledgerHeads = new Map([[input.revoke, rev]])
      }
      if (input.accounting && saved) {
        const { stage, key: attempt, receipt } = input.accounting
        const { funding } = saved.record.budget.profile
        s.attempt = db.attempts.get(attemptKey(attempt))
        const day = stage === 'finish' ? s.attempt?.charge.day : beijingDay(s.now)
        if (!day) reject('not_found')
        s.daily = { ...newDaily(s.now, funding, options), day }
        if (funding === 'team') keys.push([key('team', teamId, day), 'team'])
        keys.push([key('user', funding, userId, day), 'user'])
        for (const [k, layer] of keys) {
          s.daily[layer] = db.balances.get(k) ?? s.daily[layer]
          if (db.frozen.has(k)) s.frozen = true
        }
        const bill = receipt && receiptKey(receipt)
        if (bill) s.claimedBy = db.receipts.get(bill)
        s.messages = item.messages
      }
      const changes: ChangeSet = {}
      const value = decide(s, changes)
      if (changes.grantVersion !== undefined) db.grants.set(sk, changes.grantVersion)
      if (changes.save) {
        const { record: r } = changes.save
        db.runs.set(r.runId, changes.save)
        if (changes.create) db.teams.set(r.runId, teamId)
        if (r.budget.profile.mode === 'task') {
          if (changes.create) db.tasks.set(sk, r.runId)
          else if (r.status !== 'running' && r.status !== 'paused' && db.tasks.get(sk) === r.runId) db.tasks.delete(sk)
        }
        if (changes.request) db.requests.set(key(userId, changes.request.id), { runId: r.runId, digest: changes.request.digest })
        if (changes.ledger) {
          const { attempt, daily, kind, operations, logicalKey, stepResult, update } = changes.ledger
          const skey = stepKey(r.runId, attempt.charge.step)
          const cur = db.steps.get(skey)
          db.steps.set(skey, { step: attempt.charge.step, logicalKey: logicalKey ?? cur!.logicalKey, attempts: cur?.attempts && kind !== 'reserve' ? cur.attempts : attempt.charge.attempt,
            winner: update ? attempt.charge.attempt : cur?.winner ?? null, result: update ? JSON.stringify(update) : stepResult ?? cur?.result ?? null })
          db.attempts.set(attemptKey(attempt.charge), attempt)
          const bill = attempt.charge.receipt && receiptKey(attempt.charge.receipt)
          if (bill) db.receipts.set(bill, attempt.charge)
          for (const [k, layer] of keys) {
            db.balances.set(k, daily[layer])
            if (kind === 'freeze') db.frozen.add(k)
          }
          if (operations?.length) applyOps(r.scope, r.runId, attempt.charge.step, operations, item, r.matterVersion)
        }
        if (changes.chatCommit) {
          for (const w of changes.chatCommit.stepWinners) {
            const cur = db.steps.get(stepKey(r.runId, w.step))
            db.steps.set(stepKey(r.runId, w.step), { step: w.step, logicalKey: cur?.logicalKey ?? 'revoke-1', attempts: cur?.attempts ?? 1,
              winner: w.winner, result: w.result ?? cur?.result ?? null })
          }
          if (changes.chatCommit.operations.length) {
            applyOps(r.scope, r.runId, changes.chatCommit.opStep, changes.chatCommit.operations, item, r.matterVersion)
          }
        }
      }
      return structuredClone(value)
    },
    async chatHistory(scope) {
      return rows(scope, false).sort((a,b) => a.record.matterVersion - b.record.matterVersion).flatMap(({record: r}) => {
        const st = db.steps.get(stepKey(r.runId, r.origin.kind === 'event' ? 1 : 101))
        return r.status === 'done' && r.budget.profile.mode === 'chat' && st?.winner && st.result ? [JSON.parse(st.result)] : []
      })
    },
    async unsettled(scope) {
      const all = rows(scope)
      const byId = new Map(all.map(r => [r.record.runId, r.record]))
      return [...db.attempts.values()].map(a => a.charge).filter(a =>
        byId.has(a.runId) && (a.state === 'pending' || a.state === 'started')).map(c => {
        const r = byId.get(c.runId)!
        const reconcilable = r.status === 'failed' || r.status === 'cancelled' || !sameScope(r.scope, scope)
        return structuredClone({ ...c, ...(reconcilable && { reconcilable: true }) })
      })
    },
    async recoverable(scope) {
      const ms = now()
      return rows(scope).filter(({ record: r, activeSince }) => {
        if (!sameScope(r.scope, scope)) return r.status === 'running' || r.status === 'paused'
        return (r.status === 'running' && (!r.lease || r.lease.untilMs <= ms
          || r.activeMs + ms - (activeSince ?? ms) >= limitsFor(r.budget.profile).deadlineMs))
          || (r.status === 'paused' && !!r.pause && ms - r.pause.sinceMs >= pauseLimit)
      }).map(({ record: r }) => ({ runId: r.runId, expectedVersion: r.version, scope: { ...r.scope } }))
    },
  }
  return storeFor(driver)
}
