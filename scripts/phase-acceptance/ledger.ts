import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { GUARD_SYSTEM, REWRITE_SYSTEM, SIDE_SYSTEM, chatRoleLimit } from '@prism/agent-core'
import type { Model, ModelEvent, ModelReceipt, ModelRequest } from '@prism/model'
import { deepSeekModel, measureWire } from '@prism/model/deepseek'
import { PRICE_VERSION, costMicroCny, pricePeriodAt } from '../../worker/src/ops/deepseek-price.ts'

export type ContextStage = `${'long50' | 'cross10'}-${'default' | 'all'}`
export type StageId = 'g1-p1-core' | 'g2-p2-decision' | 'g3-context-10x5' | 'g4-j5' | ContextStage
const lineCap = 15_000_000 // T7: settled + held, all paid stages combined

export const BUDGET = {
  globalHardMicroCny: 2_000_000, // ¥2.00 approved total
  globalSoftStopMicroCny: 1_600_000, // 80% of ¥2.00 — mandatory stop & report
  j5HardMicroCny: 250_000, // ¥0.25 approved J5 max
  j5SoftStopMicroCny: 200_000, // 80% of ¥0.25
  stageCapsMicroCny: {
    'g1-p1-core': 500_000, // ¥0.50
    'g2-p2-decision': 350_000, // ¥0.35
    'g3-context-10x5': 500_000, // ¥0.50
    'g4-j5': 250_000, // ¥0.25 (reserved; soft-stop enforced at ¥0.20)
    'long50-default': lineCap, 'long50-all': lineCap,
    'cross10-default': lineCap, 'cross10-all': lineCap,
  } satisfies Record<StageId, number>,
  maxInFlight: 2,
} as const

export class Halt extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.code = code
  }
}

export function lineExposure(settledMicroCny: number, heldMicroCny: number, nextHoldMicroCny: number) {
  const exposure = settledMicroCny + heldMicroCny + nextHoldMicroCny
  if (exposure > lineCap) throw new Halt('line_cap_reached')
  return exposure
}

/**
 * Enforces Beijing off-peak window: 00:30:00 <= CST < 08:30:00,
 * and ensures remaining window accommodates request timeout.
 */
export function checkOffPeakWindow(nowMs: number, timeoutMs = 0) {
  const cst = new Date(nowMs + 8 * 3_600_000)
  const localMs = ((cst.getTime() % 86_400_000) + 86_400_000) % 86_400_000
  const startMs = 30 * 60_000 // 00:30:00 CST
  const endMs = 8 * 3_600_000 + 30 * 60_000 // 08:30:00 CST
  if (pricePeriodAt(cst) !== 'offPeak' || localMs < startMs || localMs + timeoutMs >= endMs) {
    throw new Halt(
      'outside_offpeak_window',
      `CST=${cst.toISOString().replace('T', ' ').slice(0, 19)} timeoutMs=${timeoutMs}`,
    )
  }
}

export function defaultVerifyDir() {
  return join(homedir(), '.prismagent', 't7-acceptance-verify')
}

export function ensureRestrictedDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return dir
}

function classifyLimits(req: ModelRequest, explicitLane?: string) {
  const step = req.system.endsWith(SIDE_SYSTEM)
    ? 101
    : req.system === GUARD_SYSTEM
      ? 102
      : req.system === REWRITE_SYSTEM
        ? 103
        : 1
  const lane =
    explicitLane ??
    (step === 101 ? 'side' : step === 102 ? 'guard' : step === 103 ? 'rewrite' : 'body')
  const chatLimit = chatRoleLimit(step)
  const inputLimit = chatLimit ? chatLimit.inputLimit : 8_000
  const maxTokens = Math.max(req.maxTokens, 1)
  if (maxTokens > 4_000) throw new Halt('wire_limit', `maxTokens=${maxTokens}`)
  return { lane, inputLimit, maxTokens }
}

export interface LedgerTotals {
  calls: number
  settled: number
  pending: number
  notSent: number
  spentMicroCny: number
  heldMicroCny: number
  hitTokens: number
  missTokens: number
  outputTokens: number
}

export interface StageTotals extends LedgerTotals {
  stage: StageId
  capMicroCny: number
}

export interface CallRecord {
  id: string
  stage: StageId
  scenario: string
  label: string
  lane: string
  thinking: number
  startedMs: number
  holdMicroCny: number
  estimateTokens: number
  actualMicroCny: number | null
  hitTokens: number | null
  missTokens: number | null
  outputTokens: number | null
  providerRequestId: string | null
  elapsedMs: number | null
  rawHash: string | null
  httpStatus: number
  state: 'started' | 'settled' | 'pending' | 'not_sent'
}

export interface MeterOptions {
  dir?: string
  dbPath?: string
  now?: () => number
  enforceWindow?: boolean
  baseFactory?: (thinking: boolean) => Model
  writeRaw?: boolean
}

export function openLedger(options: MeterOptions = {}) {
  const dir = ensureRestrictedDir(options.dir ?? defaultVerifyDir())
  const dbPath = options.dbPath ?? join(dir, 'ledger.sqlite')
  const rawRoot = ensureRestrictedDir(join(dir, 'raw'))
  const db = new DatabaseSync(dbPath)
  try {
    chmodSync(dbPath, 0o600)
  } catch {
    /* file may be :memory: */
  }
  const now = options.now ?? Date.now
  const enforceWindow = options.enforceWindow ?? true
  const writeRaw = options.writeRaw ?? false
  const baseFactory = options.baseFactory ?? ((thinking: boolean) => deepSeekModel({ thinking }))

  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      revision TEXT NOT NULL,
      state TEXT NOT NULL,
      created_ms INTEGER NOT NULL,
      peak_exposure INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS stage_runs (
      stage TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      started_ms INTEGER NOT NULL,
      finished_ms INTEGER,
      note TEXT
    );
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      stage TEXT NOT NULL,
      scenario TEXT NOT NULL,
      label TEXT NOT NULL,
      lane TEXT NOT NULL,
      thinking INTEGER NOT NULL,
      started_ms INTEGER NOT NULL,
      hold_micro_cny INTEGER NOT NULL,
      estimate_tokens INTEGER NOT NULL,
      actual_micro_cny INTEGER,
      hit_tokens INTEGER,
      miss_tokens INTEGER,
      output_tokens INTEGER,
      provider_request_id TEXT UNIQUE,
      elapsed_ms INTEGER,
      raw_hash TEXT,
      http_status INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL
    );
  `)

  function tx<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function queryTotals(stage?: StageId): LedgerTotals {
    const row = (
      stage
        ? db
            .prepare(
              `SELECT
                count(*) AS calls,
                sum(CASE WHEN state = 'settled' THEN 1 ELSE 0 END) AS settled,
                sum(CASE WHEN state IN ('pending','started') THEN 1 ELSE 0 END) AS pending,
                sum(CASE WHEN state = 'not_sent' THEN 1 ELSE 0 END) AS notSent,
                coalesce(sum(CASE WHEN state = 'settled' THEN actual_micro_cny ELSE 0 END), 0) AS spentMicroCny,
                coalesce(sum(CASE WHEN state IN ('pending','started') THEN hold_micro_cny ELSE 0 END), 0) AS heldMicroCny,
                coalesce(sum(CASE WHEN state = 'settled' THEN hit_tokens ELSE 0 END), 0) AS hitTokens,
                coalesce(sum(CASE WHEN state = 'settled' THEN miss_tokens ELSE 0 END), 0) AS missTokens,
                coalesce(sum(CASE WHEN state = 'settled' THEN output_tokens ELSE 0 END), 0) AS outputTokens
              FROM calls WHERE stage = ?`,
            )
            .get(stage)
        : db
            .prepare(
              `SELECT
                count(*) AS calls,
                sum(CASE WHEN state = 'settled' THEN 1 ELSE 0 END) AS settled,
                sum(CASE WHEN state IN ('pending','started') THEN 1 ELSE 0 END) AS pending,
                sum(CASE WHEN state = 'not_sent' THEN 1 ELSE 0 END) AS notSent,
                coalesce(sum(CASE WHEN state = 'settled' THEN actual_micro_cny ELSE 0 END), 0) AS spentMicroCny,
                coalesce(sum(CASE WHEN state IN ('pending','started') THEN hold_micro_cny ELSE 0 END), 0) AS heldMicroCny,
                coalesce(sum(CASE WHEN state = 'settled' THEN hit_tokens ELSE 0 END), 0) AS hitTokens,
                coalesce(sum(CASE WHEN state = 'settled' THEN miss_tokens ELSE 0 END), 0) AS missTokens,
                coalesce(sum(CASE WHEN state = 'settled' THEN output_tokens ELSE 0 END), 0) AS outputTokens
              FROM calls`,
            )
            .get()
    ) as Record<string, number | null>
    return {
      calls: Number(row.calls ?? 0),
      settled: Number(row.settled ?? 0),
      pending: Number(row.pending ?? 0),
      notSent: Number(row.notSent ?? 0),
      spentMicroCny: Number(row.spentMicroCny ?? 0),
      heldMicroCny: Number(row.heldMicroCny ?? 0),
      hitTokens: Number(row.hitTokens ?? 0),
      missTokens: Number(row.missTokens ?? 0),
      outputTokens: Number(row.outputTokens ?? 0),
    }
  }

  function initSession(revision: string) {
    tx(() => {
      const existing = db.prepare('SELECT state, revision FROM meta WHERE singleton = 1').get() as
        | { state: string; revision: string }
        | undefined
      if (!existing) {
        db.prepare('INSERT INTO meta (singleton, revision, state, created_ms) VALUES (1, ?, ?, ?)').run(
          revision,
          'running',
          now(),
        )
        return
      }
      if (existing.state !== 'running') {
        throw new Halt('ledger_halted', `state=${existing.state}`)
      }
    })
  }

  function markHalted(code: string) {
    tx(() => {
      db.prepare("UPDATE meta SET state = ? WHERE singleton = 1 AND state = 'running'").run(code)
    })
  }

  function beginStage(stage: StageId) {
    tx(() => {
      const meta = db.prepare('SELECT state FROM meta WHERE singleton = 1').get() as { state: string } | undefined
      if (!meta || meta.state !== 'running') {
        throw new Halt('ledger_not_running', meta?.state ?? 'uninitialized')
      }
      const existing = db.prepare('SELECT state FROM stage_runs WHERE stage = ?').get(stage) as
        | { state: string }
        | undefined
      if (existing) {
        if (existing.state === 'completed') throw new Halt('stage_already_completed', stage)
        throw new Halt('stage_in_progress_or_failed', `${stage}:${existing.state}`)
      } else {
        db.prepare("INSERT INTO stage_runs (stage, state, started_ms) VALUES (?, 'running', ?)").run(stage, now())
      }
    })
  }

  function finishStage(stage: StageId, state: 'completed' | 'halted' | 'failed', note = '') {
    tx(() => {
      db.prepare('UPDATE stage_runs SET state = ?, finished_ms = ?, note = ? WHERE stage = ?').run(
        state,
        now(),
        note,
        stage,
      )
    })
  }

  function checkBudget(stage: StageId, nextHold: number) {
    const global = queryTotals()
    const st = queryTotals(stage)
    const stageCap = BUDGET.stageCapsMicroCny[stage]
    const globalExposure = lineExposure(global.spentMicroCny, global.heldMicroCny, nextHold)
    const stageExposure = st.spentMicroCny + st.heldMicroCny + nextHold

    if (global.pending >= BUDGET.maxInFlight) {
      throw new Halt('in_flight_limit', `pending=${global.pending}`)
    }
    if (stageCap === lineCap) return { globalExposure, stageExposure }
    if (globalExposure > BUDGET.globalHardMicroCny) {
      throw new Halt('global_hard_limit', `exposure=${globalExposure} > ${BUDGET.globalHardMicroCny}`)
    }
    if (globalExposure > BUDGET.globalSoftStopMicroCny) {
      throw new Halt('global_80pct_stop', `exposure=${globalExposure} > ${BUDGET.globalSoftStopMicroCny}`)
    }
    if (stage === 'g4-j5') {
      if (stageExposure > BUDGET.j5HardMicroCny) {
        throw new Halt('j5_hard_limit', `exposure=${stageExposure} > ${BUDGET.j5HardMicroCny}`)
      }
      if (stageExposure > BUDGET.j5SoftStopMicroCny) {
        throw new Halt('j5_80pct_stop', `exposure=${stageExposure} > ${BUDGET.j5SoftStopMicroCny}`)
      }
    }
    if (stageExposure > stageCap) {
      throw new Halt('stage_cap_reached', `${stage}: exposure=${stageExposure} > ${stageCap}`)
    }
    return { globalExposure, stageExposure }
  }

  function saveRaw(stage: StageId, callId: string, payload: unknown): string | null {
    if (!writeRaw) return null
    const stageDir = ensureRestrictedDir(join(rawRoot, stage))
    const file = join(stageDir, `${callId}.json`)
    const text = JSON.stringify(payload)
    writeFileSync(file, text, { mode: 0o600 })
    chmodSync(file, 0o600)
    return createHash('sha256').update(text).digest('hex')
  }

  function wrapModel(stage: StageId, scenario: string, label: string, thinking: boolean, explicitLane?: string): Model {
    const build = (base: Model, isThinking: boolean): Model => ({
      discardReasoning: () => base.discardReasoning(),
      reasoningBytes: req => base.reasoningBytes?.(req) ?? 0,
      fork: base.fork && (nextThinking => build(base.fork!(nextThinking), nextThinking ?? isThinking)),
      async *generate(req, signal, first) {
        signal.throwIfAborted()
        const { lane, inputLimit, maxTokens } = classifyLimits(req, explicitLane)
        const estimateTokens = Math.max(1, measureWire(req, base))
        // Reserve worst-case peak cost for input ceiling + max output tokens
        const holdInput = Math.max(estimateTokens, inputLimit)
        const hold = costMicroCny(PRICE_VERSION, 'peak', holdInput, 0, maxTokens)
        if (hold === null) throw new Halt('pricing_error')

        const callId = randomUUID()
        const startedMs = tx(() => {
          const meta = db.prepare('SELECT state FROM meta WHERE singleton = 1').get() as { state: string } | undefined
          if (!meta || meta.state !== 'running') {
            throw new Halt('ledger_halted', meta?.state ?? 'uninitialized')
          }
          const t = now()
          if (enforceWindow) checkOffPeakWindow(t, req.timeoutMs)
          const { globalExposure } = checkBudget(stage, hold)
          db.prepare(
            `INSERT INTO calls (id, stage, scenario, label, lane, thinking, started_ms, hold_micro_cny, estimate_tokens, state)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'started')`,
          ).run(callId, stage, scenario, label, lane, isThinking ? 1 : 0, t, hold, estimateTokens)
          db.prepare('UPDATE meta SET peak_exposure = max(peak_exposure, ?) WHERE singleton = 1').run(globalExposure)
          return t
        })

        // Re-check window right before network dispatch; if window closed while waiting for lock, mark not_sent
        if (enforceWindow) {
          try {
            checkOffPeakWindow(now(), req.timeoutMs)
          } catch (error) {
            tx(() => {
              db.prepare("UPDATE calls SET actual_micro_cny = 0, state = 'not_sent' WHERE id = ?").run(callId)
            })
            throw error
          }
        }

        const journal = (state: string, usage?: ModelReceipt['usage'], actual?: number) => {
          appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify({
            id: callId, time: new Date(startedMs).toISOString(), stage, scenario, label, lane, state,
            estimateTokens, maxTokens, usage, estimatedYuan: (actual ?? hold) / 1e6, price: PRICE_VERSION,
          }) + '\n', { mode: 0o600 })
        }
        journal('started')
        const events: ModelEvent[] = []
        let receipt: ModelReceipt | undefined
        let invalidReceipt = false
        let httpStatus = 200
        let firstKind: string | undefined
        let firstAtMs: number | undefined

        try {
          for await (const ev of base.generate(req, signal, kind => {
            if (!firstKind) {
              firstKind = kind
              firstAtMs = now() - startedMs
            }
            first?.(kind)
          })) {
            if (ev.type === 'usage') {
              if (receipt) invalidReceipt = true
              receipt = ev
            }
            events.push(ev)
            yield ev
          }
        } catch (error) {
          httpStatus = Number((error as { status?: number })?.status) || 0
          if (
            error instanceof Error &&
            /^(invalid_usage|conflicting_usage|conflicting_provider_request_id)$/.test(error.message)
          ) {
            invalidReceipt = true
          }
          throw error
        } finally {
          const elapsedMs = Math.max(0, now() - startedMs)
          let rawHash: string | null = null
          try {
            rawHash = saveRaw(stage, callId, {
              id: callId,
              stage,
              scenario,
              label,
              lane,
              thinking: isThinking,
              startedMs,
              elapsedMs,
              firstKind,
              firstAtMs,
              httpStatus,
              estimateTokens,
              maxTokens,
              receipt,
              eventCount: events.length,
              events,
            })
          } catch {
            /* preserve accounting even if disk write fails */
          }

          let settled: number | undefined
          tx(() => {
            const rid = receipt?.providerRequestId
            const u = receipt?.usage
            const duplicate =
              typeof rid === 'string' && !!rid.trim()
                ? Boolean(db.prepare('SELECT 1 FROM calls WHERE provider_request_id = ?').get(rid))
                : false
            const valid =
              !invalidReceipt &&
              !duplicate &&
              typeof rid === 'string' &&
              !!rid.trim() &&
              !!u &&
              [u.inputHitTokens, u.inputMissTokens, u.outputTokens].every(
                n => Number.isSafeInteger(n) && n >= 0,
              )

            const actual = valid
              ? costMicroCny(PRICE_VERSION, pricePeriodAt(new Date(startedMs + 8 * 3600000)) ?? 'peak',
                  u!.inputMissTokens, u!.inputHitTokens, u!.outputTokens)
              : null

            if (actual === null) {
              // Missing or invalid receipt: hold conservatively as pending, NEVER resend
              db.prepare(
                `UPDATE calls SET elapsed_ms = ?, raw_hash = ?, http_status = ?, state = 'pending' WHERE id = ?`,
              ).run(elapsedMs, rawHash, httpStatus, callId)
              db.prepare("UPDATE meta SET state = 'reconciliation_required' WHERE singleton = 1").run()
            } else {
              settled = actual
              db.prepare(
                `UPDATE calls
                 SET actual_micro_cny = ?, hit_tokens = ?, miss_tokens = ?, output_tokens = ?,
                     provider_request_id = ?, elapsed_ms = ?, raw_hash = ?, http_status = ?, state = 'settled'
                 WHERE id = ?`,
              ).run(
                actual,
                u!.inputHitTokens,
                u!.inputMissTokens,
                u!.outputTokens,
                rid!,
                elapsedMs,
                rawHash,
                httpStatus,
                callId,
              )
            }
          })

          journal(settled === undefined ? 'pending' : 'settled', receipt?.usage, settled)
          if (settled === undefined) {
            throw new Halt('reconciliation_required', `missing_or_invalid_receipt callId=${callId}`)
          }
        }
      },
    })

    const checked = (inner: Model): Model => ({
      ...inner,
      fork: inner.fork && (nextThinking => checked(inner.fork!(nextThinking))),
      async *generate(req, signal, first) {
        try {
          yield* inner.generate(req, signal, first)
        } catch (error) {
          if (error instanceof Halt) {
            markHalted(error.code)
          }
          throw error
        }
      },
    })

    return checked(build(baseFactory(thinking), thinking))
  }

  function status() {
    const meta = db.prepare('SELECT revision, state, created_ms, peak_exposure FROM meta WHERE singleton = 1').get() as
      | { revision: string; state: string; created_ms: number; peak_exposure: number }
      | undefined
    const stages = (Object.keys(BUDGET.stageCapsMicroCny) as StageId[]).map(stage => ({
      stage,
      capMicroCny: BUDGET.stageCapsMicroCny[stage],
      ...queryTotals(stage),
      run: db.prepare('SELECT state, started_ms, finished_ms, note FROM stage_runs WHERE stage = ?').get(stage) ?? null,
    }))
    const global = queryTotals()
    return {
      dbPath,
      meta: meta ?? null,
      budget: BUDGET,
      global,
      stages,
    }
  }

  function listCalls(stage?: StageId): CallRecord[] {
    const rows = (
      stage
        ? db.prepare('SELECT * FROM calls WHERE stage = ? ORDER BY started_ms, id').all(stage)
        : db.prepare('SELECT * FROM calls ORDER BY started_ms, id').all()
    ) as Record<string, unknown>[]
    return rows.map(r => ({
      id: String(r.id),
      stage: r.stage as StageId,
      scenario: String(r.scenario),
      label: String(r.label),
      lane: String(r.lane),
      thinking: Number(r.thinking),
      startedMs: Number(r.started_ms),
      holdMicroCny: Number(r.hold_micro_cny),
      estimateTokens: Number(r.estimate_tokens),
      actualMicroCny: r.actual_micro_cny == null ? null : Number(r.actual_micro_cny),
      hitTokens: r.hit_tokens == null ? null : Number(r.hit_tokens),
      missTokens: r.miss_tokens == null ? null : Number(r.miss_tokens),
      outputTokens: r.output_tokens == null ? null : Number(r.output_tokens),
      providerRequestId: r.provider_request_id == null ? null : String(r.provider_request_id),
      elapsedMs: r.elapsed_ms == null ? null : Number(r.elapsed_ms),
      rawHash: r.raw_hash == null ? null : String(r.raw_hash),
      httpStatus: Number(r.http_status),
      state: r.state as CallRecord['state'],
    }))
  }

  return {
    dir,
    dbPath,
    initSession,
    beginStage,
    finishStage,
    wrapModel,
    queryTotals,
    status,
    listCalls,
    close() {
      db.close()
    },
  }
}

export type MeterLedger = ReturnType<typeof openLedger>
