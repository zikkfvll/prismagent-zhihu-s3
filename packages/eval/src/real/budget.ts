import { capture, rawDirectory } from './raw.ts'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { GUARD_SYSTEM, REWRITE_SYSTEM, SIDE_SYSTEM, bindReceipt, costMicroCny as reserveCost, dailyBudget, newRunBudget, reserve, settle, type Quote } from '@prism/agent-core'
import type { Model, ModelReceipt } from '@prism/model'
import { costMicroCny, PRICE_VERSION, pricePeriodAt } from '../../../../worker/src/ops/deepseek-price.ts'

// 金额统一为微元。每个角色都受同一输入上界约束，另留四次工具思考和协议包装空间。
export const roundBudget = Object.freeze({
  cap: 6_000_000, askAbove: 5_000_000, inputLimit: 131_072, framing: 16_384, maxOutput: 2_000,
})
const { cap, askAbove, inputLimit, framing, maxOutput } = roundBudget
export const billing = { provider: 'deepseek', billingAccountRef: 'local-r10' }
export const peak: Quote = { version: PRICE_VERSION, period: 'peak', miss: 200, hit: 4, output: 800 }
export function peakHold(outputTokens: number) {
  return reserveCost(peak, { inputMissTokens: inputLimit, inputHitTokens: 0, outputTokens })
}
export function quote(now: number) {
  const period = pricePeriodAt(new Date(now + 8 * 3600_000))
  if (!period) throw new Error('unknown_price')
  return period === 'peak' ? peak : { ...peak, period, miss: 100, hit: 2, output: 400 }
}

// 跨进程、跨日共享同一个实验上限。两臂使用产品循环，禁用工具补答也单独占用总账。
// 外层每笔使用个人 deep 档承载受限请求，以峰价封顶。缺票、崩溃均不释放。
export function ledger(file: string, approvedAboveThreshold = false) {
  const raw = file === ':memory:' ? undefined : rawDirectory(file)
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS statement(requests INTEGER, tokens INTEGER, displayedFen INTEGER,
      missing INTEGER, extra INTEGER, bound INTEGER);
    CREATE TABLE IF NOT EXISTS covered(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, label TEXT, at INTEGER, hold INTEGER,
      state TEXT, actual INTEGER, period TEXT, providerId TEXT UNIQUE, usage TEXT, ms INTEGER, status INTEGER, rawHash TEXT)`)
  function totals() {
    return db.prepare(`WITH adjusted AS (
        SELECT actual,CASE WHEN id IN (SELECT id FROM covered) THEN 0 ELSE hold END hold FROM calls
      ), batch AS (SELECT coalesce(sum(bound),0) FROM statement)
      SELECT count(*) calls, coalesce(sum(hold),0) + (SELECT * FROM batch) exposure,
        coalesce(sum(actual),0) actual, count(*)-count(actual) uncertain,
        coalesce(sum(CASE WHEN actual IS NULL THEN hold ELSE 0 END),0) + (SELECT * FROM batch) pending
      FROM adjusted`).get() as { calls: number, exposure: number, actual: number, uncertain: number, pending: number }
  }
  // exposure 保留为全峰价敏感性分析。限额按实付加在途、缺票与整批待核上界执行。
  function remaining() {
    const t = totals()
    return cap - t.actual - t.pending
  }
  // collect 会把异常作为结果交给循环。总账拒绝不应被误当作模型兜底样本。
  let failure: 'budget_denied' | 'reconciliation_required' | 'approval_required' | undefined
  function verify() { if (failure) throw new Error(failure) }
  function wrap(model: Model, label: string): Model {
    return {
      discardReasoning: () => model.discardReasoning(),
      fork: model.fork && (thinking => wrap(model.fork!(thinking), label)),
      reasoningBytes: req => model.reasoningBytes?.(req) ?? 0,
      async *generate(req, signal, first) {
        verify()
        signal.throwIfAborted()
        const runId = randomUUID(), nowMs = Date.now()
        const period = quote(nowMs).period === 'peak' ? 'peak' : 'offPeak'
        const run = newRunBudget(runId, { mode: 'task', tier: 'deep', funding: 'personal' })
        const daily = dailyBudget(nowMs, 'personal')
        const inputTokens = Buffer.byteLength(JSON.stringify(req)) + framing
        if (inputTokens > inputLimit || !Number.isSafeInteger(req.maxTokens) || req.maxTokens < 1 || req.maxTokens > maxOutput) {
          failure = 'budget_denied'
          throw new Error(failure)
        }
        const call = { ...billing, quote: peak, inputLimit, inputTokens, maxTokens: req.maxTokens }
        db.exec('BEGIN IMMEDIATE')
        let start
        try {
          if (db.prepare("SELECT 1 FROM calls WHERE state='frozen'").get()) {
            failure = 'reconciliation_required'
            throw new Error(failure)
          }
          const available = remaining()
          run.money.limit = Math.max(0, Math.min(run.money.limit, available))
          start = reserve({ run, daily }, { runId, step: 1, attempt: 1 }, call, { nowMs, activeMs: 0, latest: null })
          if (start.kind !== 'started') { failure = 'budget_denied'; throw new Error(failure) }
          // 逐笔核准时计入并发占用和本次预留，不能等到下一次调用才发现已经越线。
          if (!approvedAboveThreshold && cap - available + start.charge.amount > askAbove) {
            failure = 'approval_required'
            throw new Error(failure)
          }
          db.prepare('INSERT INTO calls(id,label,at,hold,state,period) VALUES (?,?,?,?,?,?)')
            .run(runId, label, nowMs, start.charge.amount, 'started', period)
          db.exec('COMMIT')
        } catch (error) { db.exec('ROLLBACK'); throw error }
        const lane = req.system === SIDE_SYSTEM ? 'side' : req.system === GUARD_SYSTEM ? 'guard' :
          req.system === REWRITE_SYSTEM ? 'rewrite' : 'body'
        const captureOutput = capture(runId, label, !req.tools.length, nowMs, req.effort, lane)
        let bill: ModelReceipt | null = null
        let status = 0
        try {
          for await (const e of model.generate(req, signal, kind => {
            captureOutput.arrived(kind)
            first?.(kind)
          })) {
            captureOutput.record(e)
            if (e.type === 'usage') bill = { usage: { ...e.usage }, providerRequestId: e.providerRequestId }
            yield e
          }
        } catch (error) {
          status = Number((error as { status?: number })?.status) || 0
          throw error
        } finally {
          const duplicate = bill?.providerRequestId && db.prepare('SELECT id FROM calls WHERE providerId=?').get(bill.providerRequestId)
          const end = settle(start.accounts, start.charge, bill && bindReceipt(call, bill), null,
            duplicate ? { runId: String(duplicate.id), step: 1, attempt: 1 } : null)
          const u = end.charge.receipt?.usage
          const actual = u ? costMicroCny(PRICE_VERSION, period, u.inputMissTokens, u.inputHitTokens, u.outputTokens) : null
          // 保存失败仍按真实票结算，然后停止，不因核验文件缺失而重发。
          let hash: string | null = null
          try { if (raw) hash = captureOutput.save(raw, status) } catch { failure = 'reconciliation_required' }
          db.prepare('UPDATE calls SET state=?, hold=?, actual=?, providerId=?, usage=?, ms=?, status=?, rawHash=? WHERE id=?')
            .run(end.charge.state, actual === null ? start.charge.amount : end.accounts.run.money.settled,
              actual, duplicate ? null : bill?.providerRequestId ?? null, u ? JSON.stringify(u) : null, Date.now() - nowMs, status, hash, runId)
          if (end.charge.state === 'frozen' || raw && !hash) { failure = 'reconciliation_required'; throw new Error(failure) }
        }
      },
    }
  }
  return { totals, remaining, wrap, verify, db, raw, approvedAboveThreshold }
}
export type Ledger = ReturnType<typeof ledger>
