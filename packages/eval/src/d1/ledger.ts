import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { GUARD_SYSTEM, REWRITE_SYSTEM, SIDE_SYSTEM, chatRoleLimit } from '@prism/agent-core'
import type { Model, ModelRequest, ModelReceipt } from '@prism/model'
import { measureWire } from '@prism/model/deepseek'
import { PRICE_VERSION, costMicroCny, pricePeriodAt } from '../../../../worker/src/ops/deepseek-price.ts'
import { capture } from '../real/raw.ts'

export type Phase = 'probe' | 'dev' | 'test' | 'actor' | 'online' | 'audit'
export type Factory = (phase: Phase, label: string, thinking?: boolean) => Model
export const ceiling = 1_500_000, confirmAbove = 1_200_000
export class Halt extends Error {}

export function checkWindow(ms: number, timeout = 0) {
  const t = new Date(ms + 8 * 3_600_000)
  const local = t.getTime() % 86_400_000
  if (pricePeriodAt(t) !== 'offPeak' || !(local >= 1_800_000 && local + timeout < 30_600_000)) throw new Halt('outside_window')
}

export function checkFunds(spent: number, held: number, next: number) {
  const exposure = spent + held + next
  if (![spent, held, next, exposure].every(n => Number.isSafeInteger(n) && n >= 0) || exposure > ceiling) throw new Halt('hard_limit')
  // 不提供命令行越线开关。若预计超过确认线，先停并另行报批。
  if (exposure > confirmAbove) throw new Halt('approval_required')
}

function role(req: ModelRequest, phase: Phase) {
  const step = req.system.endsWith(SIDE_SYSTEM) ? 101 : req.system === GUARD_SYSTEM ? 102 : req.system === REWRITE_SYSTEM ? 103 : 1
  const limits = chatRoleLimit(step)!
  const lane = phase === 'actor' ? 'actor' : step === 101 ? 'side' : step === 102 ? 'guard' : step === 103 ? 'rewrite' : 'body'
  return { ...limits, lane } as const
}

export function totals(db: DatabaseSync) {
  return db.prepare(`SELECT count(*) calls, coalesce(sum(actual),0) spent,
    coalesce(sum(CASE WHEN actual IS NULL THEN hold ELSE 0 END),0) held,
    count(*)-count(actual) unsettled FROM calls`).get() as { calls:number, spent:number, held:number, unsettled:number }
}

export function meter(db: DatabaseSync, base: (thinking: boolean) => Model, raw?: string, now = Date.now) {
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS session(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT,
      state TEXT, since INTEGER, strict INTEGER DEFAULT 0, peak INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, phase TEXT, label TEXT, lane TEXT, started INTEGER,
      hold INTEGER, estimate INTEGER, actual INTEGER, hit INTEGER, miss INTEGER, output INTEGER,
      provider TEXT UNIQUE, ms INTEGER, rawHash TEXT, status INTEGER, state TEXT)`)
  function tx<T>(work: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try { const v = work(); db.exec('COMMIT'); return v }
    catch (e) { db.exec('ROLLBACK'); throw e }
  }
  let owner = false, failure: string | undefined
  function start(revision: string) {
    checkWindow(now())
    tx(() => {
      if (db.prepare('SELECT 1 FROM session').get() || totals(db).calls) throw new Halt('already_started')
      db.prepare("INSERT INTO session(singleton,revision,state,since) VALUES (1,?,'running',?)").run(revision, now())
    })
    owner = true
  }
  function verify() {
    if (failure) throw new Halt(failure)
    const row = db.prepare('SELECT state,strict FROM session').get()
    if (!owner || !row) throw new Halt('no_session')
    if (row.state !== 'running') throw new Halt(String(row.state))
    return Boolean(row.strict)
  }
  function end(code: string): never {
    failure ??= code
    if (owner) db.prepare("UPDATE session SET state=? WHERE state='running'").run(failure)
    throw new Halt(failure)
  }
  function wrap(model: Model, phase: Phase, label: string): Model {
    return {
      discardReasoning: () => model.discardReasoning(),
      fork: model.fork && (thinking => wrap(model.fork!(thinking), phase, label)),
      reasoningBytes: req => model.reasoningBytes?.(req) ?? 0,
      async *generate(req, signal, first) {
        signal.throwIfAborted()
        const { lane, inputLimit, maxTokens } = role(req, phase)
        if (![req.maxTokens,req.timeoutMs].every(v=>Number.isSafeInteger(v) && v>0) ||
          req.maxTokens > maxTokens || phase === 'actor' && req.maxTokens > 180) throw new Halt('wire_limit')
        const id = randomUUID(), estimate = measureWire(req,model), bytes = measureWire(req,model,true)
        const hold = costMicroCny(PRICE_VERSION,'peak',inputLimit,0,req.maxTokens)
        if (hold === null) throw new Halt('wire_limit')
        const at = tx(() => {
          const strict = verify()
          const t = now()
          checkWindow(t,req.timeoutMs)
          if (![estimate,bytes].every(v => Number.isSafeInteger(v) && v > 0) ||
            (strict ? bytes : estimate) > inputLimit) throw new Halt('wire_limit')
          const { spent, held, unsettled } = totals(db)
          if (unsettled >= 2 || held + hold > 46_200) throw new Halt('in_flight_limit')
          checkFunds(spent,held,hold)
          db.prepare(`INSERT INTO calls(id,phase,label,lane,started,hold,estimate,state) VALUES (?,?,?,?,?,?,?,'started')`)
            .run(id,phase,label,lane,t,hold,estimate)
          db.prepare('UPDATE session SET peak=max(peak,?)').run(spent + held + hold)
          return t
        })
        try { checkWindow(now(),req.timeoutMs) }
        catch (e) {
          // 事务等待跨越截止时刻，尚未发出请求。保留拒发记录，释放这一笔预留。
          db.prepare("UPDATE calls SET actual=0,state='not_sent' WHERE id=?").run(id)
          throw e
        }
        const record = capture(id,label,!req.tools.length,at,req.effort,lane === 'actor' ? undefined : lane)
        let receipt: ModelReceipt | undefined, invalid = false, status = 0
        try {
          for await (const e of model.generate(req,signal,kind => { record.arrived(kind); first?.(kind) })) {
            if (e.type === 'usage') {
              if (receipt) invalid = true
              receipt = e
            }
            record.record(e)
            yield e
          }
        } catch (e) {
          status = Number((e as {status?:number})?.status) || 0
          invalid ||= e instanceof Error && /^(invalid_usage|conflicting_usage|conflicting_provider_request_id)$/.test(e.message)
          throw e
        } finally {
          let hash: string | null = null
          try { if (raw) hash = record.save(raw,status) } catch { /* 仍须按票结算，禁止补跑 */ }
          tx(() => {
            const rid = receipt?.providerRequestId
            const u = receipt?.usage
            const valid = !invalid && typeof rid === 'string' && !!rid.trim() && !db.prepare('SELECT 1 FROM calls WHERE provider=?').get(rid) && u &&
              [u.inputHitTokens,u.inputMissTokens,u.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0) &&
              u.inputHitTokens + u.inputMissTokens <= inputLimit && u.outputTokens <= req.maxTokens
            const actual = valid ? costMicroCny(PRICE_VERSION,'offPeak',u!.inputMissTokens,u!.inputHitTokens,u!.outputTokens) : null
            if (valid && u!.inputHitTokens + u!.inputMissTokens > estimate) db.exec('UPDATE session SET strict=1')
            db.prepare('UPDATE calls SET actual=?,hit=?,miss=?,output=?,provider=?,ms=?,rawHash=?,status=?,state=? WHERE id=?')
              .run(actual,valid ? u!.inputHitTokens : null,valid ? u!.inputMissTokens : null,valid ? u!.outputTokens : null,
                valid ? rid! : null,now()-at,hash,status,actual === null ? 'pending' : 'settled',id)
            if (actual === null || raw && !hash) db.exec("UPDATE session SET state='reconciliation_required'")
          })
          verify()
        }
      },
    }
  }
  // collect() 将异常转为结果。持久化预算/时段失败，防止产品兜底绕过停机门槛。
  function checked(model: Model): Model {
    return { ...model, fork: model.fork && (thinking => checked(model.fork!(thinking))),
      async *generate(req,signal,first) {
        try { yield* model.generate(req,signal,first) }
        catch (e) {
          if (e instanceof Halt) end(e.message)
          if (String((e as {code?:string})?.code).startsWith('ERR_SQLITE')) end('ledger_error')
          throw e
        }
      } }
  }
  const factory: Factory = (phase,label,thinking = false) => checked(wrap(base(thinking),phase,label))
  return { start, verify, end, factory }
}

// §13.8.3 逐笔估算，S-2 不含低思考探索。压力列按全不复用、全双审和原登记压力计。
export function estimate(devPrefixes=91,testPrefixes=107) {
  const parts = {
    probes:[17,6*1980+5*628+3*1510+1380+2*890],
    dev:[devPrefixes+100,devPrefixes*750+100*573],
    test:[testPrefixes+220,testPrefixes*750+220*573],
    online:[70+120+120+55+50+30+70,70*815+120*1181+120*675+55*309+50*363+30*553+70*533],
    retry:[15,5*1181+5*1162+5*553],
  }
  const calls = Object.values(parts).reduce((sum,[n])=>sum+n,0)
  const mean = Object.values(parts).reduce((sum,[,cost])=>sum+cost,0)
  const peakHold = 46_200
  const pressure = { probes:parts.probes[1], dev:Math.max(118_300,devPrefixes*750+120*573),
    test:Math.max(242_600,testPrefixes*750+252*573), online:466_500+17_100 }
  const stress = Object.values(pressure).reduce((sum,cost)=>sum+cost,0)
  checkFunds(stress,peakHold,0)
  return { parts,pressure,calls,mean,stress,peakHold,withHold:mean+peakHold,stressWithHold:stress+peakHold }
}
