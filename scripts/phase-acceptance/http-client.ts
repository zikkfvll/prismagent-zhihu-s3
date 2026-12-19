import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { gatedExperts } from './gates.ts'
export { blocker } from './gates.ts'
import { sql } from 'kysely'
import type { Config, Decision, DecisionReceipt, Job } from '@prism/contracts/decision'
import { connect, migrate, migrateDecision, type Db } from '@prism/db'
import { migrateMemory } from '@prism/memory/mysql'
import { migrateRetrieval } from '@prism/retrieval'
import { decisionOptions } from '../../apps/api/src/decision/index.ts'
import type { Options as DecisionOpt } from '../../apps/api/src/decision/types.ts'
import type { ApiOptions } from '../../apps/api/src/routes/types.ts'
import { startApi } from '../../apps/api/src/start.ts'

export interface Visitor {
  matter: string
  cookie: string
  version: number
}

export interface ApiEnvFlags {
  port?: string
  live?: boolean
  memory?: boolean
  retrieval?: boolean
  taskMode?: boolean
  decisions?: boolean
  claimCheck?: boolean
}

// Isolate the test database even when the caller inherited another line's environment.
export function buildApiEnv(flags: ApiEnvFlags = {}): NodeJS.ProcessEnv {
  assert.equal(flags.port ?? '33264', '33264', 'T7 DB port')
  return {
    P1_DB_HOST: '127.0.0.1', P1_DB_PORT: '33264', P1_DB_USER: 'prism',
    P1_DB_PASSWORD: 'prism-local', P1_DB_NAME: 'prism_p1',
    MODEL_MODE: flags.live ? 'live' : 'fake',
    ...(flags.live && { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY }),
    ZHIHU_MODE: 'fake',
    PRISM_UPSTREAM_MODE: 'fake',
    FEATURE_MEMORY_CHAT: flags.memory ? 'true' : 'false',
    FEATURE_RETRIEVAL_CHAT: flags.retrieval ? 'true' : 'false',
    FEATURE_TASK_MODE: flags.taskMode ? 'true' : 'false',
    FEATURE_DECISIONS: flags.decisions ? 'true' : 'false',
    FEATURE_CLAIM_CHECK: flags.claimCheck ? 'true' : 'false',
  }
}

export async function ensureMigrated(port = '33264') {
  const env = buildApiEnv({ port, memory: true, retrieval: true, taskMode: true, decisions: true })
  const db = connect(env)
  try {
    await migrate(db)
    await migrateMemory(db)
    await migrateRetrieval(db)
    await migrateDecision(db)
    const {
      rows: [row],
    } = await sql<{ version: string }>`select version() as version`.execute(db)
    assert.match(row.version, /^8\.4\./u)
    return row.version
  } finally {
    await db.destroy()
  }
}

export interface ChatTurnResult {
  requestId: string
  result: {
    requestId: string
    runId: string
    source: 'model' | 'program' | 'cancelled' | 'stale' | 'interrupted'
    reply?: {
      name: 'answer' | 'request_permission'
      args: {
        text?: string
        cites?: string[]
        next?: { label: string; command: string }[]
        purpose?: string
        reason?: string
        search?: { queries: string[]; platforms: string[] }
      }
    }
    question?: string
    citations?: {
      ref: string
      kind: string
      messageId: string
      version: number
      start: number
      end: number
      quote: string
      allowed: boolean
      local: boolean
    }[]
  }
  sse: {
    firstVisibleMs: number | null
    completeMs: number
    reads: number
    deltas: string
    resets: string[]
    finalType: string | null
    finalReason?: string
  }
  search: ReturnType<typeof searchAudit>
  snapshot: Record<string, unknown>
  dbAudit: RunDbAudit
}

export interface RunDbAudit {
  runId: string
  mode: string
  status: string
  deliveryCode?: string
  calls: number
  attempts: number
  settledAttempts: number
  pendingAttempts: number
  hitTokens: number
  missTokens: number
  outputTokens: number
  paidMicroCny: number
  bucketReserved: number
  bucketPending: number
  bucketSettled: number
  bucketCap: number
  guards: number
  committedReads: number
}

export async function auditRunInDb(db: Db, runId: string): Promise<RunDbAudit> {
  const {
    rows: [run],
  } = await sql<{ mode: string; status: string; calls: number; notes: string }>`
    select mode, status, calls, notes from agent_run where run_id = ${runId}
  `.execute(db)
  assert.ok(run, `missing agent_run for ${runId}`)
  const { rows: attempts } = await sql<{
    step_no: number
    decision: string
    settlement: string
    input_miss: number | null
    input_hit: number | null
    output_tokens: number | null
    paid: number | null
  }>`
    select a.step_no, a.decision, a.settlement, x.input_miss, x.input_hit, x.output_tokens, x.paid
    from run_attempt a
    left join attempt_receipt x using(run_id, step_no, attempt_no)
    where a.run_id = ${runId}
  `.execute(db)
  const {
    rows: [bucket],
  } = await sql<{ reserved: number; pending: number; settled: number; cap: number }>`
    select reserved, pending, settled, cap from budget_bucket where layer = 'run' and subject_key = ${runId}
  `.execute(db)
  assert.ok(bucket, `missing run budget_bucket for ${runId}`)
  let hitTokens = 0
  let missTokens = 0
  let outputTokens = 0
  let paidMicroCny = 0
  let settledAttempts = 0
  let pendingAttempts = 0
  for (const a of attempts) {
    if (a.settlement === 'settled') settledAttempts++
    else pendingAttempts++
    hitTokens += Number(a.input_hit ?? 0)
    missTokens += Number(a.input_miss ?? 0)
    outputTokens += Number(a.output_tokens ?? 0)
    paidMicroCny += Number(a.paid ?? 0)
  }
  const guards = attempts.filter(a => [102, 104, 105].includes(a.step_no)).length
  const committedReads = attempts.filter(a => a.decision === 'committed').length
  return {
    runId,
    mode: run.mode,
    status: run.status,
    deliveryCode: deliveryCode(run.notes),
    calls: Number(run.calls),
    attempts: attempts.length,
    settledAttempts,
    pendingAttempts,
    hitTokens,
    missTokens,
    outputTokens,
    paidMicroCny,
    bucketReserved: Number(bucket.reserved),
    bucketPending: Number(bucket.pending),
    bucketSettled: Number(bucket.settled),
    bucketCap: Number(bucket.cap),
    guards,
    committedReads,
  }
}

// run-chat stores the internal failure category in the delivery note, not in the public reply.
export function deliveryCode(notes: string) {
  const note = (JSON.parse(notes) as {callId: string; text: string}[]).findLast(n => n.callId === 'delivery')
  return note && /^[a-z_]{1,48}$/.test(note.text) ? note.text : undefined
}

export function turnChecks({ dbAudit: db, search, sse }: ChatTurnResult) {
  return { noReserved: db.bucketReserved === 0, noPending: db.bucketPending === 0 && db.pendingAttempts === 0,
    attempts: db.calls === db.attempts, receipts: db.settledAttempts === db.calls,
    paid: db.bucketSettled === db.paidMicroCny && db.bucketSettled <= db.bucketCap,
    authorized: search.unauthorized === 0, visible: sse.firstVisibleMs !== null && sse.finalType === 'reply' }
}

export async function auditDecisionAccounts(db: Db, job: Job) {
  const { rows } = await sql<{
    layer: string
    settled: string
    reserved: string
    pending: string
    available: string
  }>`
    select h.layer, sum(h.settled) settled, sum(h.reserved) reserved, sum(h.pending) pending,
      min(cast(b.cap as signed) - b.settled - b.reserved - b.pending) available
    from attempt_hold h join budget_bucket b using(layer, payer, subject_key, period)
    where h.run_id = ${job.runId} group by h.layer order by h.layer
  `.execute(db)
  assert.deepEqual(
    rows.map(r => r.layer),
    ['run', 'team', 'user'],
  )
  for (const r of rows) {
    for (const key of ['settled', 'reserved', 'pending'] as const) {
      assert.equal(Number(r[key]), job.budget[key], `budget mismatch ${r.layer}.${key}`)
    }
    assert.ok(Number(r.available) >= 0, `negative available ${r.layer}`)
  }
  assert.equal(job.budget.reserved, 0)
  const {
    rows: [count],
  } = await sql<{ calls: number; actions: number; status: string }>`
    select calls, actions, status from agent_run where run_id = ${job.runId}
  `.execute(db)
  return count
}

export function searchAudit(reads: number, reply: ChatTurnResult['result']['reply'], approved: boolean, dispatches: boolean[]) {
  return { materialReads: reads, permissionRequests: Number(reply?.name === 'request_permission'),
    searchRequests: Number(reply?.name === 'request_permission' && reply.args.purpose === 'search'),
    approved, outbound: dispatches.length, unauthorized: dispatches.filter(match => !approved || !match).length }
}

export async function openApiHost(
  flags: ApiEnvFlags,
  options: ApiOptions = {},
  decisionOverrides?: DecisionOpt,
) {
  const env = buildApiEnv(flags)
  const experts = gatedExperts(decisionOverrides ?? {})
  const searches = new Map<string, { permission?: unknown; dispatches: boolean[] }>()
  const config = (): ApiOptions => ({
    ...(flags.decisions && decisionOptions(env, experts)), ...options,
    async originals(ctx) {
      const audit = searches.get(ctx.scope.matterId)
      const valid = !!audit?.permission && isDeepStrictEqual(ctx.permission, audit.permission)
      audit?.dispatches.push(valid)
      // This is the outbound adapter boundary, never a real search provider.
      if (!valid) return []
      return options.originals?.(ctx) ?? []
    },
  })
  const merged = config()
  let server = await startApi(env, 0, merged)

  const base = () => server.origin + '/api/p1'
  const address = (v: Visitor) => base() + '/matters/' + v.matter

  function local(url: string, init: RequestInit = {}) {
    assert.equal(new URL(url).origin, server.origin)
    return fetch(url, {
      ...init,
      redirect: 'error',
      signal: init.signal ?? AbortSignal.timeout(45_000),
    })
  }

  async function openVisitor(matterId = randomUUID()): Promise<Visitor> {
    const r = await local(base() + '/session', { method: 'POST' })
    assert.equal(r.status, 204, `session failed status=${r.status}`)
    const cookie = r.headers.get('set-cookie')!.split(';')[0]
    return { cookie, matter: matterId, version: 0 }
  }

  async function snapshot(v: Visitor, taskId?: string) {
    const url = address(v) + (taskId ? '/task/' + encodeURIComponent(taskId) : '')
    const r = await local(url, { headers: { cookie: v.cookie } })
    assert.equal(r.status, 200, `snapshot failed status=${r.status}`)
    const body = (await r.json()) as Record<string, unknown>
    if (!taskId && typeof body.version === 'number') v.version = body.version
    return body
  }

  async function decisionView(v: Visitor): Promise<Decision> {
    const snap = await snapshot(v)
    return (snap.extensions as { decision: Decision }).decision
  }

  async function postRaw(v: Visitor, command: Record<string, unknown>) {
    const body = JSON.stringify({
      topic: 1,
      requestId: randomUUID(),
      expectedVersion: v.version,
      ...command,
    })
    return local(address(v) + '/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: v.cookie },
      body,
    })
  }

  async function post<T = DecisionReceipt>(v: Visitor, command: Record<string, unknown>): Promise<T> {
    const r = await postRaw(v, command)
    const data = (await r.json()) as T & { version?: number; error?: string }
    if (r.status !== 200) throw new Error(`command ${String(command.kind)} failed ${r.status} ${data.error ?? 'unknown'}`)
    if (command.kind !== 'material_add' && typeof data.version === 'number') {
      v.version = Math.max(v.version, data.version)
    }
    return data
  }

  async function chat(v: Visitor, text: string, extraParams: Record<string, unknown> = {}): Promise<ChatTurnResult> {
    const requestId = (extraParams.requestId as string | undefined) ?? randomUUID()
    const audit: { permission?: unknown; dispatches: boolean[] } = { dispatches: [] }
    if (extraParams.searchApproval && v.version) {
      const prior = await snapshot(v)
      const last = (prior.answers as ChatTurnResult['result'][]).at(-1)
      if (last && last.runId === extraParams.searchApproval && last.requestId === (prior.messages as {id:string}[]).at(-1)?.id &&
          last.reply?.name === 'request_permission' && last.reply.args.purpose === 'search') audit.permission = last.reply.args
    }
    const command = { kind: 'chat', text, requestId, expectedVersion: v.version, ...extraParams }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)])

    const stream = await local(address(v) + '/events', {
      signal,
      headers: { cookie: v.cookie },
    })
    assert.equal(stream.status, 200)
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()

    searches.set(v.matter, audit)
    const start = performance.now()
    let firstVisibleMs: number | null = null
    let reads = 0
    let deltas = ''
    const resets: string[] = []
    let finalType: string | null = null
    let finalReason: string | undefined

    const collectPromise = (async () => {
      let buffer = ''
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          buffer += chunk.value
          const frames = buffer.split('\n\n')
          buffer = frames.pop()!
          for (const frame of frames) {
            const line = frame.split('\n').find(s => s.startsWith('data:'))
            if (!line) continue
            const ev = JSON.parse(line.slice(5)) as Record<string, unknown>
            if (ev.matterId !== v.matter) continue
            if (ev.type === 'refresh') {
              finalType = 'refresh'
              finalReason = String(ev.reason ?? '')
              return
            }
            if (ev.requestId !== requestId) continue
            if (ev.type === 'reading_material') {
              reads++
            } else if (ev.type === 'answer_delta') {
              const chunkText = String(ev.text ?? '')
              if (chunkText.trim() && firstVisibleMs === null) {
                firstVisibleMs = performance.now() - start
              }
              deltas += chunkText
            } else if (ev.type === 'reset') {
              resets.push(String(ev.reason ?? 'unknown'))
            } else if (ev.type === 'reply') {
              if (firstVisibleMs === null) {
                const rep = ev.reply as { name?: string; args?: { text?: string; reason?: string } } | undefined
                if (rep?.args?.text?.trim() || rep?.args?.reason?.trim() || ev.question) {
                  firstVisibleMs = performance.now() - start
                }
              }
              finalType = 'reply'
              return
            }
          }
        }
      } catch {
        /* aborted once POST finishes with non-reply */
      }
    })()

    try {
      const result = await post<ChatTurnResult['result']>(v, command)
      if (result.source !== 'model' && result.source !== 'program') {
        await new Promise(resolve => setTimeout(resolve, 120))
        controller.abort()
      }
      await collectPromise
      const completeMs = performance.now() - start
      if (firstVisibleMs === null && (result.reply?.args?.text?.trim() || result.question?.trim())) {
        firstVisibleMs = completeMs
      }
      const snap = await snapshot(v)
      const dbAudit = await auditRunInDb(server.db, result.runId)
      return {
        requestId,
        result,
        sse: {
          firstVisibleMs: firstVisibleMs === null ? null : +firstVisibleMs.toFixed(1),
          completeMs: +completeMs.toFixed(1),
          reads,
          deltas,
          resets,
          finalType,
          finalReason,
        },
        search: searchAudit(reads, result.reply, !!audit.permission, audit.dispatches),
        snapshot: snap,
        dbAudit,
      }
    } finally {
      searches.delete(v.matter)
      controller.abort()
      await reader.cancel().catch(() => {})
    }
  }

  async function restart() {
    await server.close()
    server = await startApi(env, 0, config())
  }

  return {
    env,
    options: merged,
    origin: () => server.origin,
    db: () => server.db,
    sweep: () => server.sweep(),
    openVisitor,
    snapshot,
    decisionView,
    postRaw,
    post,
    chat,
    restart,
    close: () => server.close(),
  }
}

export type ApiHost = Awaited<ReturnType<typeof openApiHost>>

export function initDecisionCommand(text: string, config: Config) {
  return { kind: 'decision_init', text, config }
}
