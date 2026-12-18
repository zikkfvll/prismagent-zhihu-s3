import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { denied } from '@prism/memory'
import type { Model } from '@prism/model'
import { measureWire } from '@prism/model/deepseek'
import { localModel } from '../../apps/api/src/adapters/local-model.ts'
import { ensureMigrated, openApiHost, type Visitor } from './http-client.ts'
import { type ContextStage, Halt } from './ledger.ts'
import { longTurns, topics } from './long-inputs.ts'
import { cliFlags, runStage, type RunOptions } from './runner.ts'
import { latencyStats, linearSlope, median } from './scoring.ts'

type Kind = 'long50' | 'cross10'
interface Sample { lane: string; input: number | null; marker: boolean; memory: boolean }

// Compare like-for-like: first body call, not retries/guard count or cache misses.
// Test the plateau after warm-up; never impute missing receipts as zero.
export function stability(kind: Kind, curve: (number | null)[]) {
  const long = kind === 'long50'
  if (curve.length !== (long ? 50 : 10) || curve.some(x => !x || x < 0)) return { passed: false, curve }
  const window = (curve as number[]).slice(long ? 10 : 0)
  const n = long ? 10 : 3
  const baseline = median(window.slice(0, n))
  const drift = (median(window.slice(-n)) - baseline) / baseline
  const slope = linearSlope(window)
  const projected = slope * (window.length - 1) / baseline
  const spread = (Math.max(...window) - Math.min(...window)) / baseline
  const passed = long ? drift <= 0.15 && projected <= 0.15 :
    Math.abs(drift) <= 0.1 && Math.abs(projected) <= 0.1 && spread <= 0.2
  return { passed, curve, slope, projected, drift, spread }
}

async function benchmark(kind: Kind, stage: ContextStage, all: boolean, { mode, ledger, progress }: RunOptions) {
  assert.equal(longTurns.length, 50)
  assert.equal(topics.length, 10)
  const mysql = await ensureMigrated()
  const live = mode === 'live'
  const marker = '青竹' + randomUUID().slice(0, 6)
  const quote = `我喜欢清晨的${marker}活动。`
  let samples: Sample[] = [], current = '', label = ''
  const host = await openApiHost({ live, memory: all, retrieval: all, taskMode: all, decisions: all, claimCheck: all }, {
    modelFor(ctx): Model {
      const base = live ? ledger.wrapModel(stage, kind, label, false, ctx.lane) :
        localModel(ctx, {}, current, 1, all, () => false, ref => ref.startsWith('m') ? current : undefined)
      const turn = samples
      return {
        discardReasoning: () => base.discardReasoning(),
        reasoningBytes: req => base.reasoningBytes?.(req) ?? 0,
        async *generate(req, signal, first) {
          const wire = JSON.stringify(req)
          const sample: Sample = { lane: ctx.lane, input: live ? null : measureWire(req),
            marker: wire.includes(marker), memory: wire.includes('<memory_block>') }
          turn.push(sample)
          for await (const event of base.generate(req, signal, first)) {
            if (live && event.type === 'usage') sample.input = event.usage.inputHitTokens + event.usage.inputMissTokens
            yield event
          }
        },
      }
    },
  })
  const starts: number[] = []
  async function chat(v: Visitor, session: number, round: number, text: string, expected = false) {
    label = `s${session}-t${round}`
    samples = []
    current = text
    progress('turn_start', { label })
    if (starts.length >= 6) {
      if (live) await wait(Math.max(0, starts.at(-6)! + 60_500 - Date.now()))
      else if (starts.length % 6 === 0) {
        // Exercise durable history across process restarts in the offline run.
        await host.restart()
        progress('fake_restart', { label })
      }
    }
    starts.push(Date.now())
    const { result, sse, dbAudit: db, snapshot, search } = await host.chat(v, text)
    const body = samples.find(x => x.lane === 'body')
    const seen = samples.some(x => x.marker) || JSON.stringify(result).includes(marker)
    const cited = result.citations?.some(c => c.kind === 'memory' && !c.local) ?? false
    const fallback = result.source !== 'model'
    const notice = result.reply?.args.text ?? ''
    const reason = !fallback ? null : result.source !== 'program' ? result.source : db.deliveryCode ?? (
      notice.includes('超时') ? 'timeout' : notice.includes('用量回执') ? 'missing_receipt' : 'no_deliverable')
    const checks = {
      visible: sse.firstVisibleMs !== null && sse.finalType === 'reply',
      accounting: db.bucketReserved === 0 && db.bucketPending === 0 && db.calls === db.attempts &&
        db.settledAttempts === db.calls && db.bucketSettled === db.paidMicroCny,
      context: !!body?.input && samples.every(s => !!s.input) && (!live ||
        samples.reduce((sum, x) => sum + x.input!, 0) === db.hitTokens + db.missTokens),
      memory: session === 1 || (expected ? !!body?.marker && body.memory : !seen && !cited && !samples.some(s => s.memory)),
      features: isEnabled(snapshot, all) && !!host.options.claimChecker === all,
      search: search.unauthorized === 0,
    }
    const row = { session, round, label, contextTokens: body?.input ?? null, samples, source: result.source,
      firstVisibleMs: sse.firstVisibleMs, completeMs: sse.completeMs, fallback, reason, expected, seen, cited,
      checks, hit: db.hitTokens, miss: db.missTokens, output: db.outputTokens, status: db.status }
    progress('turn', row)
    if (live && ledger.status().meta?.state !== 'running') throw new Halt('ledger_halted')
    if (!checks.memory || !checks.search) throw new Halt('authority_mismatch')
    return { row, snapshot, requestId: result.requestId }
  }
  try {
    const visitor = await host.openVisitor()
    const rows: Awaited<ReturnType<typeof chat>>['row'][] = []
    if (kind === 'long50') {
      for (const [i, text] of longTurns.entries()) rows.push((await chat(visitor, 1, i + 1, text)).row)
    } else {
      const rights = { ...denied, retain: true, excerpt: true, cite: true, recommend: true }
      for (const [i, topic] of topics.entries()) {
        const session = i + 1
        const v = i ? { ...visitor, matter: randomUUID(), version: 0 } : visitor
        const opening = await chat(v, session, 1, `我正考虑参加${topic}，请帮我比较周末和工作日。` + (i ? '' : quote))
        rows.push(opening.row)
        const allowed = all && session % 2 === 1
        if (allowed || (all && session === 10)) {
          progress('grant', { session })
          const grant = await host.post<{consentVersion:number}>(v, { kind: 'memory_grant', rights,
            expectedConsentVersion: opening.snapshot.consentVersion })
          if (session === 1) {
            const save = await host.post<{action:string}>(v, { kind: 'memory_save', messageId: opening.requestId,
              sourceVersion: 1, quote, shared: true, expectedConsentVersion: grant.consentVersion })
            assert.equal(save.action, 'ADD')
          }
          if (session === 10) await host.post(v, { kind: 'memory_grant', rights: denied,
            expectedConsentVersion: grant.consentVersion })
          const after = await host.snapshot(v)
          assert.equal((after.rights as typeof rights).recommend, allowed)
        }
        rows.push((await chat(v, session, 2, '按我喜欢的活动时间，给出一个简短建议。', allowed)).row)
      }
    }
    const curves = (kind === 'long50' ? [0] : [1, 2]).map(round =>
      stability(kind, rows.filter(r => !round || r.round === round).map(r => r.contextTokens)))
    const passed = curves.every(c => c.passed) && rows.every(r => Object.values(r.checks).every(Boolean))
    const fallbacks = rows.filter(r => r.fallback).map(({ label, reason }) => ({ label, reason }))
    return { stage, mode, mysql, all, passed, curves, rows, fallbacks, tokens: live ? 'provider' : 'measureWire estimate',
      first: latencyStats(rows.flatMap(r => r.firstVisibleMs ?? [])), complete: latencyStats(rows.map(r => r.completeMs)),
      ledger: ledger.queryTotals(stage) }
  } finally { await host.close() }
}

function isEnabled(snap: Record<string, unknown>, all: boolean) {
  const flags = snap.features as Record<string, boolean>
  return ['memory', 'retrieval', 'taskMode'].every(k => flags[k] === all)
}

export async function runContext(kind: Kind) {
  const { mode, all } = cliFlags()
  const stage: ContextStage = `${kind}-${all ? 'all' : 'default'}`
  await runStage(stage, mode, options => benchmark(kind, stage, all, options))
}
