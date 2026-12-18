import { sql } from 'kysely'
import { isolation, checkGate } from '../isolation/runtime.ts'
import { finishErased } from '../isolation/billing.ts'
import { beforeDecision, beforeCommit } from '../isolation/transaction.ts'
import { beijingDay, limitsFor } from '@prism/agent-core'
import type { AttemptCharge, ResolvedSource, Scope } from '@prism/agent-core/ports'
import {
  identifier, liveRevision, nonnegative, pauseLimit, reject, sameScope, storeFor, summarizeRun, type ChangeSet, type Driver,
  type Locked, type LockRequest, type SavedRun, type StoreOptions,
} from '@prism/agent-core/run-store'
import type { Db } from '../index.ts'
import { owner, type Session } from '../matter/session.ts'
import {
  attemptId, balance, decodeAttempt, insertBucket, lockDaily, receiptOwner, runBucket, writeLedger,
} from './accounting.ts'
import { lockLedgerHeads, lockMessages, writeOperations } from './effects.ts'
import type { BucketKey, MatterKey, RunTables, RunTx } from './schema.ts'

const matterKey = (s: Scope) => ({ owner_id: s.userId, matter_id: s.matterId, topic: s.topicRevision })
const scopeOf = (k: MatterKey) => ({ userId: k.owner_id, matterId: k.matter_id, topicRevision: k.topic })
const retry = Symbol('retry')
class NoWrite<T> {
  value: T
  constructor(value: T) { this.value = value }
}

async function dbNow(tx: RunTx) {
  const { rows: [row] } = await sql<{ ms: number }>`
    select cast(unix_timestamp(current_timestamp(3)) * 1000 as unsigned) as ms`.execute(tx)
  return nonnegative(row.ms)
}

async function lockMatter(tx: RunTx, user: string, scope: Scope) {
  if (user !== scope.userId) reject('not_found')
  const row = await tx.selectFrom('matter').selectAll().where('owner_id', '=', user)
    .where('matter_id', '=', identifier(scope.matterId)).forUpdate().executeTakeFirst()
  if (!row) reject('not_found')
  return row
}

async function lockAttempt(tx: RunTx, row: RunTables['agent_run'], id: ReturnType<typeof attemptId>) {
  const attempt = await tx.selectFrom('run_attempt').selectAll().where(e => e.and(id)).forUpdate().executeTakeFirst()
  if (!attempt) return
  const receipt = await tx.selectFrom('attempt_receipt').selectAll().where(e => e.and(id)).forUpdate().executeTakeFirst()
  return decodeAttempt(attempt, row.funding, receipt)
}

function restore(
  row: RunTables['agent_run'], money: RunTables['budget_bucket'], latest: AttemptCharge | null,
): SavedRun {
  if (row.snapshot_version !== 1) reject('conflict')
  return {
    generation: row.generation, activeSince: row.active_since,
    record: {
      runId: row.run_id, scope: scopeOf(row), version: row.version, status: row.status,
      matterVersion: row.expected_matter_version, grantVersion: row.grant_version,
      activeMs: row.active_used_ms, step: row.step_no, latest,
      plan: JSON.parse(row.plan), notes: JSON.parse(row.notes), origin: JSON.parse(row.origin),
      ...(row.pause !== null && { pause: { ...JSON.parse(row.pause), sinceMs: row.paused_at } }),
      ...(row.lease_owner !== null && {
        lease: { owner: row.lease_owner, generation: row.generation, untilMs: row.lease_until! },
      }),
      budget: {
        runId: row.run_id, profile: JSON.parse(row.profile), calls: row.calls,
        actions: row.actions, money: balance(money), frozen: !!money.frozen,
      },
    },
  }
}

// 会话及主体锁由调用方取得。先无锁定位不可变的范围、资金来源、预留日，按序加锁后再做比对。
interface MysqlOptions extends StoreOptions {
  dependencies?(): ResolvedSource[]
  verifyExternal?(tx: Db, scope: Scope, rows: ResolvedSource[], nowMs: number): Promise<boolean>
}
async function lock(tx: RunTx, user: string, options: MysqlOptions, keys: LockRequest, base: Db) {
  let prior: Locked['prior']
  if (keys.requestId) {
    const old = await tx.selectFrom('request_receipt as q').leftJoin('run_request as r', join => join
      .onRef('r.owner_id', '=', 'q.owner_id').onRef('r.request_id', '=', 'q.request_id'))
      .select(['q.digest', 'r.run_id']).where('q.owner_id', '=', user).where('q.request_id', '=', keys.requestId)
      .executeTakeFirst()
    if (old) {
      if (!old.run_id) reject('conflict')
      prior = { digest: old.digest, runId: old.run_id }
    }
  }
  const runId = keys.runId ?? prior?.runId
  const info = runId ? await tx.selectFrom('agent_run').select(['owner_id', 'matter_id', 'topic', 'funding'])
    .where('owner_id', '=', user).where('team_id', '=', options.teamId!).where('run_id', '=', runId).executeTakeFirst() : null
  if (runId && !info) reject('not_found')
  const scope = info ? scopeOf(info) : keys.scope
  if (!scope || (keys.scope && !sameScope(scope, keys.scope))) reject('not_found')
  const matter = await lockMatter(tx, user, scope)
  const k = matterKey(scope)
  const active = await tx.selectFrom('active_task').select('run_id').where(e => e.and(k)).forUpdate().executeTakeFirst()
  const grant = await tx.selectFrom('agent_grant').select('version').where(e => e.and(k)).forUpdate().executeTakeFirst()
  const state: Locked = {
    scope: scopeOf(matter), matterVersion: matter.version, active: active?.run_id,
    grantVersion: grant?.version, prior, now: await dbNow(tx),
  }
  if (keys.replyId && sameScope(scope, state.scope)) {
    const row = await tx.selectFrom('matter_message').select(['position', 'version'])
      .where(e => e.and(k)).where('message_id', '=', keys.replyId).orderBy('version', 'desc')
      .limit(1).forUpdate().executeTakeFirst()
    if (row?.version === 1) state.replyPosition = row.position
  }
  if (keys.revoke && sameScope(scope, state.scope)) {
    state.ledgerHeads = await lockLedgerHeads(tx, k, [keys.revoke])
    const head = await tx.selectFrom('ledger_revision').select(['run_id','step_no','op_no'])
      .where(e => e.and({ ...k, object_key: keys.revoke!, revision: state.ledgerHeads!.get(keys.revoke!) ?? 0 })).forUpdate().executeTakeFirst()
    if (head) state.headKind = (await tx.selectFrom('matter_op').select('op_kind').where(e => e.and(head)).executeTakeFirst())?.op_kind
  }
  let dailyKeys: BucketKey[] = []
  if (!runId || !info || keys.revoke) return { state, dailyKeys }
  const a = keys.accounting
  if (a) {
    let day: string | undefined
    if (a.stage === 'finish') {
      const old = await tx.selectFrom('run_attempt').select('billing_day')
        .where(e => e.and(attemptId(a.key))).executeTakeFirst()
      if (!old) reject('not_found')
      day = old.billing_day
    }
    const locked = await lockDaily(tx, user, options, info.funding, state.now, day)
    dailyKeys = locked.keys
    state.daily = locked.daily
    state.frozen = locked.frozen
  } else if (keys.finish) {
    const dayRows = await tx.selectFrom('run_attempt').select('billing_day').distinct().where('run_id', '=', runId).execute()
    const days = [...new Set([...dayRows.map(r => r.billing_day), beijingDay(state.now)])].sort()
    for (const day of days) {
      const { frozen } = await lockDaily(tx, user, options, info.funding, state.now, day, true)
      state.frozen ||= frozen
    }
  }
  const run = await tx.selectFrom('agent_run').selectAll().where('run_id', '=', runId)
    .where(e => e.and(k)).forUpdate().executeTakeFirstOrThrow()
  if (run.funding !== info.funding || run.team_id !== options.teamId) throw retry
  const budget = await tx.selectFrom('budget_bucket').selectAll().where(e => e.and(runBucket(runId, run.funding)))
    .forUpdate().executeTakeFirstOrThrow()
  const allSteps = !!(a || keys.finish)
  const query = tx.selectFrom('run_step').select(['step_no as step','logical_key as logicalKey','attempts','winner','result'])
    .where('run_id', '=', runId)
  const steps = await (allSteps ? query : query.where('step_no','=',run.step_no)).orderBy('step_no').forUpdate().execute()
  const step = steps.find(st => st.step === run.step_no)
  if (step?.winner) throw new Error('inconsistent_step')
  if (allSteps) {
    const calls = await tx.selectFrom('run_attempt').selectAll().where('run_id', '=', runId).orderBy('step_no').orderBy('attempt_no').forUpdate().execute()
    const receipts = await tx.selectFrom('attempt_receipt').selectAll().where('run_id', '=', runId).forUpdate().execute()
    Object.assign(state, summarizeRun(steps, calls.map(c => decodeAttempt(c, run.funding,
      receipts.find(r => r.step_no === c.step_no && r.attempt_no === c.attempt_no)))))
  }
  const getAttempt = (n: number, i: 1 | 2) => state.runAttempts ? state.runAttempts.get(n + ':' + i)
    : lockAttempt(tx, run, { run_id: runId, step_no: n, attempt_no: i })
  const latest = step && await getAttempt(run.step_no, step.attempts === 1 ? 1 : 2)
  if (step && !latest) throw new Error('missing_latest_attempt')
  state.saved = restore(run, budget, latest?.charge ?? null)
  state.runHasMissingReceipt ||= latest?.missingReceipt
  if (a) {
    state.attempt = await getAttempt(a.key.step, a.key.attempt)
    if (a.stage === 'finish' && state.attempt?.charge.day !== state.daily!.day) throw retry
    state.claimedBy = await receiptOwner(tx, a.receipt)
  }
  const ids = a?.sources ?? keys.finish?.sources
  if (ids?.length && sameScope(state.scope, scope)) state.messages = await lockMessages(tx, k, ids)
  if (keys.finish?.ledgerKeys?.length && sameScope(scope, state.scope)) {
    const heads = await lockLedgerHeads(tx, k, keys.finish.ledgerKeys)
    state.ledgerSources = new Map()
    for (const [object_key,head] of heads) {
      const chain = await tx.selectFrom('ledger_revision as v').leftJoin('op_source as s',join => join
        .onRef('v.run_id','=','s.run_id').onRef('v.step_no','=','s.step_no').onRef('v.op_no','=','s.op_no'))
        .select(['v.revision','s.message_id','s.source_version','s.quote','s.start_offset','s.end_offset'])
        .where('v.owner_id','=',user).where('v.matter_id','=',k.matter_id).where('v.topic','=',k.topic)
        .where('v.object_key','=',object_key).where('v.revision','<=',head).orderBy('v.revision','desc').forUpdate().execute()
      const versions = chain.map(v => ({revision:v.revision,source:v.message_id ? {id:v.message_id,version:v.source_version!,
        quote:v.quote!,start:v.start_offset!,end:v.end_offset!} : undefined}))
      const messages = await lockMessages(tx,k,[...new Set(versions.flatMap(v=>v.source ? [v.source.id] : []))].sort())
      const live = liveRevision(object_key,versions,messages)
      if (live) state.ledgerSources.set(object_key,live)
    }
  }
  // 等锁可能跨过租约或北京时间零点，不沿用排队前的时钟。
  if (keys.finish?.external?.length && sameScope(scope, state.scope)) {
    state.verifiedExternal = await options.verifyExternal?.(base, scope, keys.finish.external, await dbNow(tx))
  }
  state.now = await dbNow(tx)
  if (a?.stage === 'begin' && state.daily!.day !== beijingDay(state.now)) throw retry
  return { state, dailyKeys }
}

async function save(
  tx: RunTx, options: StoreOptions, state: Locked, dailyKeys: BucketKey[], changes: ChangeSet,
) {
  if (changes.grantVersion !== undefined) {
    const k = matterKey(state.scope)
    const version = changes.grantVersion
    if (state.grantVersion === undefined) await tx.insertInto('agent_grant').values({ ...k, version }).execute()
    else await tx.updateTable('agent_grant').set({ version }).where(e => e.and(k)).execute()
  }
  if (!changes.save) return
  const { record: r, activeSince, generation } = changes.save
  const { profile, calls, actions } = r.budget
  const k = matterKey(r.scope)
  const fields = {
    status: r.status, step_no: r.step, version: r.version, expected_matter_version: r.matterVersion,
    grant_version: r.grantVersion, generation, lease_owner: r.lease?.owner ?? null, lease_until: r.lease?.untilMs ?? null,
    active_since: activeSince, active_used_ms: r.activeMs, paused_at: r.pause?.sinceMs ?? null,
    plan: JSON.stringify(r.plan), notes: JSON.stringify(r.notes), pause: r.pause ? JSON.stringify(r.pause) : null,
    calls, actions,
  }
  if (changes.create) {
    await tx.insertInto('agent_run').values({
      ...fields, ...k, run_id: r.runId, team_id: options.teamId!, snapshot_version: 1,
      origin: JSON.stringify(r.origin), profile: JSON.stringify(profile), funding: profile.funding,
      mode: profile.mode, deadline_ms: limitsFor(profile).deadlineMs,
    }).execute()
    await insertBucket(tx, runBucket(r.runId, profile.funding), r.budget.money.limit)
    if (profile.mode === 'task') await tx.insertInto('active_task').values({ ...k, run_id: r.runId }).execute()
  } else {
    await tx.updateTable('agent_run').set(fields).where('run_id', '=', r.runId)
      .where('version', '=', state.saved!.record.version).execute()
    if (profile.mode === 'task' && r.status !== 'paused' && r.status !== 'running') {
      await tx.deleteFrom('active_task').where(e => e.and(k)).where('run_id', '=', r.runId).execute()
    }
  }
  if (changes.request) {
    const request = { owner_id: k.owner_id, request_id: changes.request.id }
    await tx.insertInto('request_receipt').values({ ...k, ...request, digest: changes.request.digest, version: r.version }).execute()
    await tx.insertInto('run_request').values({ ...request, run_id: r.runId }).execute()
  }
  const write = changes.ledger
  if (write) {
    await writeLedger(tx, write, state.now, state.attempt, dailyKeys, r.budget.money)
    if (write.operations?.length) await writeOperations(tx, k, r, write.attempt.charge.step, write.operations)
  }
  if (changes.chatCommit) {
    if (changes.create) await tx.insertInto('run_step').values({ run_id: r.runId, step_no: 1, logical_key: 'revoke-1', attempts: 1, winner: null, result: null }).execute()
    for (const w of changes.chatCommit.stepWinners) {
      const updated = await tx.updateTable('run_step')
        .set({ winner: w.winner, ...(w.result !== undefined && { result: w.result }) })
        .where('run_id', '=', r.runId).where('step_no', '=', w.step).where('winner', 'is', null)
        .executeTakeFirstOrThrow()
      if (updated.numUpdatedRows !== 1n) reject('conflict')
    }
    if (changes.chatCommit.operations.length) {
      await writeOperations(tx, k, r, changes.chatCommit.opStep, changes.chatCommit.operations)
    }
  }
  // 写入多个效果也可能耗时。超时则整个事务回滚，用原请求重验，旧票只能走结算。
  if (write?.kind === 'reserve' || write?.update || changes.chatCommit && !changes.create) {
    const now = await dbNow(tx)
    if (now >= state.saved!.record.lease!.untilMs || now - state.now + r.activeMs >= limitsFor(profile).deadlineMs
      || (write?.kind === 'reserve' && beijingDay(now) !== write.attempt.charge.day)) throw retry
  }
}

// 同一短事务内可原子提交经验证的领域投影与运行步骤。刻意不暴露派发/预留入口。
export function transactionRuns(tx: import('kysely').Transaction<import('../schema.ts').Database>, session: Session) {
  const {create,claim,get,renew,resume,finishAttempt,finish,cancel,expire} = mysqlRunStore(tx,session)
  return {create,claim,get,renew,resume,finishAttempt,finish,cancel,expire}
}

export function mysqlRunStore(db: Db, session: Session, input: MysqlOptions = {}) {
  const binding = { tokenHash: session.tokenHash }
  const gate = isolation(db)
  const options = { ...input, teamId: identifier(input.teamId ?? 'team') }
  function transaction<T>(fn: (tx: RunTx, user: string, base: Db) => Promise<T>) {
    const apply = async (trx: Db) => {
      const user = await owner(trx, binding, true)
      return fn(trx.withTables<RunTables>() as RunTx, user, trx)
    }
    return db.isTransaction ? apply(db) : db.transaction().setIsolationLevel('read committed').execute(apply)
  }
  function scan<T>(scope: Scope, fn: (tx: RunTx, k: MatterKey) => Promise<T>) {
    return transaction(async (tx, user) => {
      const current = await lockMatter(tx, user, scope)
      if (!sameScope(scopeOf(current), scope)) reject('not_found')
      if (gate) checkGate(gate,user,scope.matterId,false)
      return fn(tx, matterKey(scope))
    })
  }
  const driver: Driver = {
    async execute(keys, decide) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await transaction(async (tx, user, base) => {
            const { state, dailyKeys } = await lock(tx, user, options, keys, base)
            if (gate) await beforeDecision(gate, base, state, keys)
            const changes: ChangeSet = {}
            const value = decide(state, changes)
            // 未获准的尝试连首次分配的空日账都回滚。
            if (!changes.save && keys.accounting?.stage === 'begin') throw new NoWrite(value)
            await save(tx, options, state, dailyKeys, changes)
            if (gate) await beforeCommit(gate, base, state, keys, changes, options.dependencies)
            return value
          })
        } catch (error) {
          if (error instanceof NoWrite) return error.value
          const code = (error as NodeJS.ErrnoException).code
          if (db.isTransaction || error !== retry && code !== 'ER_DUP_ENTRY' && code !== 'ER_LOCK_DEADLOCK') throw error
          if (attempt >= 2) reject('conflict')
        }
      }
    },
    chatHistory(scope) {
      return scan(scope, async (tx, k) => (await tx.selectFrom('agent_run as r').innerJoin('run_step as s','r.run_id','s.run_id')
        .select('s.result').where(e => e.and(k)).where('r.team_id','=',options.teamId).where('r.status','=','done').where('r.mode','=','chat')
        .where('s.logical_key','in',['chat-side','revoke-1']).where('s.winner','is not',null)
        .orderBy('r.expected_matter_version').execute()).map(s => JSON.parse(s.result!)))
    },
    unsettled(scope) {
      return scan(scope, async (tx, k) => {
        const rows = await tx.selectFrom('run_attempt as a').innerJoin('agent_run as r', 'r.run_id', 'a.run_id')
          .selectAll('a').select(['r.funding', 'r.status', 'r.topic']).where('r.team_id', '=', options.teamId)
          .where('r.owner_id', '=', k.owner_id).where('r.matter_id', '=', k.matter_id)
          .where('a.settlement', 'in', ['started', 'pending'])
          .orderBy('a.started_at').orderBy('a.run_id').orderBy('a.step_no').orderBy('a.attempt_no')
          .execute()
        return rows.map(row => {
          const charge = decodeAttempt(row, row.funding).charge
          const reconcilable = row.status === 'failed' || row.status === 'cancelled' || row.topic !== k.topic
          return reconcilable ? { ...charge, reconcilable: true } : charge
        })
      })
    },
    recoverable(scope) {
      return scan(scope, async (tx, k) => {
        const now = await dbNow(tx)
        const rows = await tx.selectFrom('agent_run').select(['run_id', 'version', 'owner_id', 'matter_id', 'topic'])
          .where('team_id', '=', options.teamId).where('owner_id', '=', k.owner_id).where('matter_id', '=', k.matter_id)
          .where(e => e.or([
            e.and([e('topic', '!=', k.topic), e('status', 'in', ['running', 'paused'])]),
            e.and([e('topic', '=', k.topic), e('status', '=', 'running'), e.or([e('lease_until', 'is', null), e('lease_until', '<=', now),
              sql<boolean>`active_used_ms + ${now} >= active_since + deadline_ms`])]),
            e.and([e('topic', '=', k.topic), e('status', '=', 'paused'), e('paused_at', '<=', now - pauseLimit)]),
          ])).orderBy('run_id').execute()
        return rows.map(row => ({ runId: row.run_id, expectedVersion: row.version, scope: scopeOf(row) }))
      })
    },
  }
  const store = storeFor(driver)
  if (gate) {
    const finish = store.finishAttempt
    store.finishAttempt = async request => {
      const input = structuredClone(request)
      try { return await finish(input) }
      catch (error) {
        if ((error as { code?: string }).code !== 'not_found') throw error
        return transaction((_, user, base) => finishErased(base, user, options.teamId, input))
      }
    }
  }
  return store
}
