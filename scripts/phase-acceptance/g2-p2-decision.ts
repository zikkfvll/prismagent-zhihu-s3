import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { FakeOptions } from '@prism/search-mcp'
import { EXTRA_SCENARIOS, loadPhase2Decisions, type Phase2Scenario } from './fixtures.ts'
import {
  auditDecisionAccounts,
  blocker,
  ensureMigrated,
  initDecisionCommand,
  openApiHost,
} from './http-client.ts'
import type { MeterLedger } from './ledger.ts'
import { diagnostic, type Progress } from './runner.ts'
import { offlineModel, type ExpertOptions } from '../../apps/api/src/decision/model.ts'

export interface G2Options {
  mode: 'fake' | 'live'
  ledger: MeterLedger
  progress?: Progress
  dbPort?: string
}

const QUICK = { kind: 'decision_run', tier: 'quick', funding: 'team', approvedCostLimit: 300_000 } as const

function stubProvider(id: 'alpha' | 'beta', text: string, respond?: FakeOptions['respond']) {
  return {
    records: [
      {
        sourceId: id,
        title: '本地注入对照来源',
        text,
        url: `https://${id}.example/test`,
        addresses: ['1.1.1.1'],
        robots: 'allow' as const,
      },
    ],
    respond,
  }
}

interface BranchOutcome {
  id: string
  domain: string
  mode: 'fake' | 'live'
  modelExecution: 'real_deepseek' | 'fake'
  transportFaultInjection: 'local_stub' | 'none'
  passed: boolean
  failure?: ReturnType<typeof diagnostic>
  metrics: Record<string, unknown>
}

type ExpertModel = NonNullable<ExpertOptions['expertModel']>
type BranchRunner = (scenario: Phase2Scenario, mode: 'fake' | 'live', port: string | undefined,
  expertModel?: ExpertModel) => Promise<BranchOutcome>

export async function runG2({ mode, ledger, dbPort, progress = () => {} }: G2Options) {
  const mysqlVersion = await ensureMigrated(dbPort)
  const { scenarios, sha256: phase2Sha256 } = loadPhase2Decisions()
  const stage = 'g2-p2-decision' as const
  const outcomes: BranchOutcome[] = []

  const branches: readonly [string, BranchRunner][] = [
    ['S3_T13_07', runS3AndT1307], ['S4_T13_01_02', runS4AndT130102],
    ['S6_S8_T13_08', runS6S8AndT1308], ['T13_04', runT1304],
    ['S7', runS7], ['DECISION_EDIT_BOUNDARY', runDecisionEditBoundary],
  ] as const
  for (const x of scenarios) {
    for (const [id, run] of branches) {
      progress('branch_start', { id, domain: x.id })
      const dispatched: string[] = []
      // Inject even in fake mode so pause/revoke follows the same path as DeepSeek.
      const expert: ExpertModel = role => {
        const base = mode === 'live'
          ? ledger.wrapModel(stage, `${id}:${x.id}`, `${id}-${x.id}-${role}`, false, role)
          : offlineModel(role, {})
        return { ...base, async *generate(req, signal, first) {
          dispatched.push(role)
          progress('dispatch', { id, domain: x.id, role })
          yield* base.generate(req, signal, first)
        } }
      }
      const result = await run(x, mode, dbPort, expert)
      result.metrics.dispatched = dispatched
      const expected = id === 'T13_04' ? 0 : id === 'S6_S8_T13_08' || id === 'S4_T13_01_02' ? 1 : undefined
      if (expected !== undefined) {
        result.metrics.expectedDispatches = expected
        result.passed &&= dispatched.length === expected
      }
      outcomes.push(result)
      progress('branch', { ...result })
    }
  }
  const boundary = await runChatBoundaries(mode, ledger, dbPort, progress)
  outcomes.push(boundary)
  progress('branch', { ...boundary })

  const passedCount = outcomes.filter(o => o.passed).length
  return {
    stage,
    mode,
    mysqlVersion,
    passed: passedCount === outcomes.length,
    fixtures: { phase2Sha256 },
    summary: {
      total: outcomes.length,
      passed: passedCount,
      failed: outcomes.length - passedCount,
    },
    outcomes,
    ledgerStageTotals: ledger.queryTotals(stage),
  }
}

async function runS3AndT1307(
  x: Phase2Scenario,
  mode: 'fake' | 'live',
  dbPort: string | undefined,
  expertModel?: ExpertModel,
): Promise<BranchOutcome> {
  const pair = blocker()
  const calls: string[] = []
  const outbound: string[] = []
  let peak = 0
  let active = 0

  const host = await openApiHost(
    { port: dbPort, decisions: true, taskMode: true, retrieval: true, claimCheck: true, memory: false },
    {},
    {
      providers: {
        alpha: stubProvider('alpha', x.web[0], async q => {
          outbound.push(JSON.stringify(q.args))
          active++
          peak = Math.max(peak, active)
          if ('query' in q.args) {
            if (active === 2) pair.open()
            await pair.hold()
          }
          active--
          return 'ok' as const
        }),
        beta: stubProvider('beta', x.web[1], async q => {
          outbound.push(JSON.stringify(q.args))
          active++
          peak = Math.max(peak, active)
          if (active === 2) pair.open()
          await pair.hold()
          active--
          return 'unknown' as const
        }),
      },
      beforeExpert: async name => {
        calls.push(name)
      },
      expertModel,
    },
  )

  try {
    const v = await host.openVisitor()
    const unaccepted = x.config.routes.map(r => ({ ...r, accepted: false }))
    const initial = await host.post(v, initDecisionCommand(x.text, { ...x.config, routes: unaccepted, lean: null }))
    const run = { ...QUICK, purpose: 'profile', pauseBeforeReview: true }
    assert.equal((await host.decisionView(v)).gate.ready, false)
    assert.equal((await host.postRaw(v, run)).status, 409)

    const basis = { messageId: initial.requestId, version: 1 }
    await host.post(v, { kind: 'decision_configure', config: { ...x.config, basis } })
    assert.equal((await host.decisionView(v)).gate.ready, true)

    const material = await host.post<{ id: string; version: number }>(v, {
      kind: 'material_add',
      text: x.material,
    })
    const research = { query: x.query, materials: [material], sites: ['alpha.example', 'beta.example'], approved: true }
    const request = { ...run, requestId: randomUUID(), research }
    const first = await host.post(v, request)

    const paused = await host.decisionView(v)
    const preReviewSelectBlocked = paused.board
      ? (
          await host.postRaw(v, {
            kind: 'decision_node',
            boardId: paused.board.id,
            nodeId: paused.board.layers[4].nodes[0].id,
            action: 'select',
          })
        ).status === 409
      : false

    const alphaSource = first.sources?.find(s => s.provider === 'alpha')
    const betaSource = first.sources?.find(s => s.provider === 'beta')
    const personalSource = first.sources?.find(s => s.provider === 'personal')
    const alphaQuoteLiteral =
      alphaSource?.status === 'original' &&
      alphaSource.start !== undefined &&
      alphaSource.end !== undefined &&
      x.web[0].slice(alphaSource.start, alphaSource.end) === alphaSource.quote
    const personalQuoteLiteral =
      personalSource?.status === 'original' &&
      personalSource.start !== undefined &&
      personalSource.end !== undefined &&
      x.material.slice(personalSource.start, personalSource.end) === personalSource.quote

    // Verify no prompt injection leaked into saved versions/drafts and no web/material text stored in DB
    const { rows: dbRows } = await sql<{ payload: string; notes: string; result: string }>`
      select d.payload, r.notes, p.result
      from decision_state d
      join agent_run r using(owner_id, matter_id, topic)
      join run_step p using(run_id)
      where r.run_id = ${first.runId!}
    `.execute(host.db())
    const noRawWebPersisted = !JSON.stringify(dbRows).includes(x.web[0])

    await host.restart()
    const replay = await host.post(v, request)
    const replayNoSourceLeak = replay.sources === undefined && replay.sourceTtlMs === undefined

    let resumedStatus = 'skipped'
    let postReviewActionsOk = false
    let reviewVerdicts: string[] = []
    if (first.status === 'paused' && paused.task) {
      const resumed = await host.post(v, {
        kind: 'decision_resume',
        approved: true,
        runId: first.runId,
        runVersion: paused.task.runVersion,
      })
      resumedStatus = resumed.status ?? 'unknown'
      const afterReview = await host.decisionView(v)
      if (afterReview.board) {
        reviewVerdicts = afterReview.board.layers
          .slice(3)
          .flatMap(l => l.nodes)
          .map(n => n.review?.verdict ?? 'none')
        const blindNodes = afterReview.board.layers[3].nodes
        const assumptionNode = afterReview.board.layers[1].nodes[0]
        await host.post(v, {
          kind: 'decision_node',
          boardId: afterReview.board.id,
          nodeId: blindNodes[0].id,
          action: 'seen',
        })
        await host.post(v, {
          kind: 'decision_node',
          boardId: afterReview.board.id,
          nodeId: blindNodes[0].id,
          action: 'reject',
        })
        if (blindNodes[1]) {
          await host.post(v, {
            kind: 'decision_node',
            boardId: afterReview.board.id,
            nodeId: blindNodes[1].id,
            action: 'accept',
          })
        }
        await host.post(v, {
          kind: 'decision_node',
          boardId: afterReview.board.id,
          nodeId: assumptionNode.id,
          action: 'supplement',
          text: x.revision,
        })
        const afterEdit = await host.decisionView(v)
        postReviewActionsOk =
          afterEdit.board?.layers[3].nodes[0]?.choice === 'reject' &&
          afterEdit.board?.layers[1].nodes[0]?.supplement === x.revision &&
          afterEdit.versions.length === 0 &&
          afterEdit.draft === undefined
      }
      if (afterReview.task) await auditDecisionAccounts(host.db(), afterReview.task)
    }

    await host.post(v, { kind: 'material_revoke', id: material.id })
    const afterRevoke = await host.decisionView(v)
    const revokeCleared = afterRevoke.board === undefined && afterRevoke.research === undefined

    const passed =
      first.status === 'paused' &&
      peak === 2 &&
      active === 0 &&
      outbound.every(row => !row.includes(x.material) && !row.includes(x.text)) &&
      alphaQuoteLiteral &&
      betaSource?.status === 'missing' &&
      personalQuoteLiteral &&
      preReviewSelectBlocked &&
      noRawWebPersisted &&
      replayNoSourceLeak &&
      (resumedStatus === 'partial' || resumedStatus === 'done') &&
      postReviewActionsOk &&
      revokeCleared

    return {
      id: 'S3_T13_07',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'local_stub',
      passed,
      metrics: {
        calls,
        concurrencyPeak: peak,
        firstStatus: first.status,
        resumedStatus,
        alphaStatus: alphaSource?.status ?? null,
        alphaRelation: alphaSource?.relation ?? null,
        alphaQuoteLiteral,
        betaStatus: betaSource?.status ?? null,
        personalStatus: personalSource?.status ?? null,
        personalQuoteLiteral,
        preReviewSelectBlocked,
        noRawWebPersisted,
        replayNoSourceLeak,
        reviewVerdicts,
        postReviewActionsOk,
        revokeCleared,
      },
    }
  } catch (error) {
    return {
      id: 'S3_T13_07',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'local_stub',
      passed: false,
      failure: diagnostic(error),
      metrics: { calls, concurrencyPeak: peak },
    }
  } finally {
    pair.open()
    await host.close()
  }
}

async function runS4AndT130102(
  x: Phase2Scenario,
  mode: 'fake' | 'live',
  dbPort: string | undefined,
  expertModel?: ExpertModel,
): Promise<BranchOutcome> {
  let count = 0
  const host = await openApiHost(
    { port: dbPort, decisions: true, taskMode: true, retrieval: true, claimCheck: true, memory: false },
    {},
    {
      beforeExpert: async name => {
        assert.equal(name, 'experiment')
        if (++count === 2) throw new DOMException('timeout', 'TimeoutError')
      },
      expertModel,
    },
  )
  try {
    const v = await host.openVisitor()
    await host.post(v, initDecisionCommand(x.text, x.config))
    const [a, b] = x.config.conditions.map(c => c.id)
    await host.post(v, { kind: 'decision_value', conditionId: a, value: 0 })
    await host.post(v, { kind: 'decision_value', conditionId: b, value: 0 })
    assert.equal((await host.decisionView(v)).result[0].weeks?.total, x.expectedWeeks[0])
    await host.post(v, { kind: 'decision_value', conditionId: a, value: 1 })
    const trial = (await host.decisionView(v)).result
    assert.equal(trial[0].weeks?.total, x.expectedWeeks[1])
    assert.equal(trial[0].weeks?.state, 'over')
    const frozen = await host.post<{ id: string }>(v, { kind: 'decision_freeze' })
    const { rows: preRuns } = await sql`select * from agent_run where matter_id = ${v.matter}`.execute(host.db())
    const zeroCostBeforeExplain = preRuns.length === 0 && count === 0

    await host.post(v, { kind: 'decision_value', conditionId: a, value: null })
    const clearedToNull = (await host.decisionView(v)).result[0].weeks?.total === null

    const explainRes = await host.post(v, { ...QUICK, purpose: 'experiment', scenarioId: frozen.id })
    const firstView = await host.decisionView(v)
    const scenario = firstView.scenarios[0]
    const explainUnchangedResult = JSON.stringify(scenario.result) === JSON.stringify(trial)
    const explainRowsMatched =
      explainRes.status === 'done' &&
      scenario.explanation?.length === trial.flatMap(r => r.lines).length &&
      scenario.explanation.every(item =>
        trial.some(r => r.routeId === item.routeId && r.lines.some(l => l.conditionId === item.conditionId)),
      )
    if (firstView.task) await auditDecisionAccounts(host.db(), firstView.task)

    // Correction locks fact, 2nd explain times out, undo still succeeds & restores trial
    await host.post(v, { kind: 'decision_value', conditionId: a, value: 1 })
    const correction = await host.post<{ id: string }>(v, { kind: 'decision_correct', conditionId: a, value: 0 })
    const lockedAfterCorrect = (await host.postRaw(v, { kind: 'decision_value', conditionId: a, value: 1 })).status === 409
    const second = await host.post<{ id: string }>(v, { kind: 'decision_freeze' })
    const timedOut = await host.post(v, { ...QUICK, purpose: 'experiment', scenarioId: second.id })
    const timeoutView = await host.decisionView(v)
    if (timeoutView.task) await auditDecisionAccounts(host.db(), timeoutView.task)

    await host.post(v, { kind: 'decision_undo', correctionId: correction.id })
    const undoRestored = JSON.stringify((await host.decisionView(v)).result) === JSON.stringify(trial)

    const free = { ...x.config, weekLimit: undefined, conditions: x.config.conditions.map(c => ({ ...c, weeks: undefined })) }
    await host.post(v, { kind: 'decision_configure', config: free })
    const freeNoWeeks = (await host.decisionView(v)).result.every(r => !('weeks' in r))

    const passed =
      zeroCostBeforeExplain &&
      clearedToNull &&
      explainRes.status === 'done' &&
      explainUnchangedResult &&
      explainRowsMatched &&
      lockedAfterCorrect &&
      timedOut.status === 'partial' &&
      undoRestored &&
      freeNoWeeks

    return {
      id: 'S4_T13_01_02',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'local_stub',
      passed,
      metrics: {
        zeroCostBeforeExplain,
        clearedToNull,
        explainStatus: explainRes.status,
        explainRowsMatched,
        explainUnchangedResult,
        lockedAfterCorrect,
        secondTimeoutStatus: timedOut.status,
        undoRestored,
        freeNoWeeks,
        expertCallsAttempted: count,
      },
    }
  } catch (error) {
    return {
      id: 'S4_T13_01_02',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'local_stub',
      passed: false,
      failure: diagnostic(error),
      metrics: { expertCallsAttempted: count },
    }
  } finally {
    await host.close()
  }
}

async function runS6S8AndT1308(
  x: Phase2Scenario,
  mode: 'fake' | 'live',
  dbPort: string | undefined,
  expertModel?: ExpertModel,
): Promise<BranchOutcome> {
  const pause = blocker()
  let calls = 0
  const host = await openApiHost(
    { port: dbPort, decisions: true, taskMode: true, retrieval: true, claimCheck: true, memory: false },
    {},
    {
      beforeExpert: async (role, signal) => {
        assert.equal(role, 'changes')
        if (++calls === 2) await pause.hold(signal)
      },
      expertModel,
    },
  )
  try {
    const v = await host.openVisitor()
    await host.post(v, initDecisionCommand(x.text, x.config))
    await host.post(v, { kind: 'decision_draft', ...x.draft })
    await host.post(v, { kind: 'decision_decline' })
    const declined = await host.decisionView(v)
    const declinedZeroVersions = declined.draft?.declined === true && declined.versions.length === 0

    const saveCmd = { kind: 'decision_save', requestId: randomUUID(), expectedVersion: v.version }
    const [left, dup] = await Promise.all([
      host.post<{ id: string; number: number }>(v, saveCmd),
      host.post<{ id: string; number: number }>(v, saveCmd),
    ])
    await host.restart()
    const afterRestartReplay = await host.post<{ id: string; number: number }>(v, saveCmd)
    const idempotentSaveOk = left.id === dup.id && left.id === afterRestartReplay.id && left.number === 1

    await host.post(v, { kind: 'decision_draft', ...x.draft, stance: x.alternative })
    const right = await host.post<{ id: string; number: number }>(v, { kind: 'decision_save' })
    const pair = await host.decisionView(v)
    const twoVersionsPreserved = pair.versions.length === 2 && pair.versions[0].draft.stance === x.draft.stance

    const comparison = await host.post<{ id: string }>(v, {
      kind: 'decision_compare',
      leftId: left.id,
      rightId: right.id,
    })
    const diff = (await host.decisionView(v)).comparison!.diffs[0]
    const ask = { ...QUICK, purpose: 'changes', comparisonId: comparison.id, authorize: true }
    const unauthorizedBlocked = (await host.postRaw(v, { ...ask, authorize: false })).status === 400 && calls === 0

    const explained = await host.post(v, ask)
    const afterExplain = await host.decisionView(v)
    const suggested = afterExplain.comparison!.diffs[0]
    const suggestionWithoutConfirm = Boolean(suggested.suggestion) && suggested.choice === undefined

    const userChoice = suggested.suggestion === 'fact' ? 'other' : 'fact'
    await host.post(v, {
      kind: 'decision_classify',
      comparisonId: comparison.id,
      diffId: diff.id,
      choice: userChoice,
    })

    // Second authorized changes run revoked mid-flight -> late result discarded, user choice preserved
    const lateRes = await pause.during('changes:2', host.post(v, ask), async () => {
      const running = (await host.decisionView(v)).task!
      await host.post(v, { kind: 'decision_revoke', runId: running.runId })
    })
    const revokedView = await host.decisionView(v)
    if (revokedView.task) await auditDecisionAccounts(host.db(), revokedView.task)

    const revokeMidFlightOk =
      lateRes.status === 'cancelled' &&
      revokedView.comparison?.authorized === false &&
      revokedView.comparison.diffs[0].choice === userChoice &&
      revokedView.comparison.diffs[0].suggestion === undefined

    await host.post(v, { kind: 'decision_delete_version', versionId: left.id })
    const deleteClearedComparison = (await host.decisionView(v)).comparison === undefined

    const passed =
      declinedZeroVersions &&
      idempotentSaveOk &&
      twoVersionsPreserved &&
      unauthorizedBlocked &&
      explained.status === 'done' &&
      suggestionWithoutConfirm &&
      revokeMidFlightOk &&
      deleteClearedComparison

    return {
      id: 'S6_S8_T13_08',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed,
      metrics: {
        declinedZeroVersions,
        idempotentSaveOk,
        twoVersionsPreserved,
        unauthorizedBlocked,
        changesExplainStatus: explained.status,
        suggestedCategory: suggested.suggestion ?? null,
        suggestionWithoutConfirm,
        revokeMidFlightOk,
        deleteClearedComparison,
        expertCalls: calls,
      },
    }
  } catch (error) {
    return {
      id: 'S6_S8_T13_08',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed: false,
      failure: diagnostic(error),
      metrics: { expertCalls: calls },
    }
  } finally {
    pause.open()
    await host.close()
  }
}

async function runT1304(
  x: Phase2Scenario,
  mode: 'fake' | 'live',
  dbPort: string | undefined,
  expertModel?: ExpertModel,
): Promise<BranchOutcome> {
  const pause = blocker()
  const host = await openApiHost(
    { port: dbPort, decisions: true, taskMode: true, retrieval: true, claimCheck: true, memory: false },
    {},
    {
      beforeExpert: async (_, signal) => pause.hold(signal),
      expertModel,
    },
  )
  try {
    const source = await host.openVisitor()
    const target = { cookie: source.cookie, matter: randomUUID(), version: 0 }
    const outsider = await host.openVisitor()
    const [first, second] = x.config.conditions

    await host.post(source, initDecisionCommand(x.text, x.config))
    await host.post(source, { kind: 'decision_correct', conditionId: first.id, value: 1 })
    await host.post(source, { kind: 'decision_draft', ...x.draft })
    const saved = await host.post<{ id: string }>(source, { kind: 'decision_save' })

    const grant = {
      kind: 'decision_history_grant',
      sourceMatterId: source.matter,
      sourceTopic: 1,
      versionId: saved.id,
      conditionId: first.id,
    }
    const clean = { ...x.config, conditions: [second] }
    await host.post(outsider, initDecisionCommand(x.text, clean))
    const outsiderBlocked =
      (await host.decisionView(outsider)).history.length === 0 && (await host.postRaw(outsider, grant)).status === 404

    await host.post(target, initDecisionCommand(x.text, clean))
    const ref = await host.post<{ id: string }>(target, grant)
    await host.post(target, { kind: 'decision_history_use', referenceId: ref.id })
    const frozen = await host.post<{ id: string }>(target, { kind: 'decision_freeze' })
    await host.post(target, { kind: 'decision_draft', ...x.draft })
    await host.post(target, { kind: 'decision_save' })

    const explain = { ...QUICK, purpose: 'experiment', scenarioId: frozen.id }
    const lateRes = await pause.during('history:experiment', host.post(target, explain), async () => {
      await host.post(target, { kind: 'decision_history_revoke', referenceId: ref.id })
    })
    const withdrawn = await host.decisionView(target)
    const revokeWorked =
      lateRes.status === 'cancelled' &&
      withdrawn.scenarios[0]?.readOnly === true &&
      withdrawn.scenarios[0]?.explanation === undefined &&
      withdrawn.versions[0]?.readOnly === true &&
      !withdrawn.config?.conditions.some(c => c.id === ref.id)

    await host.post(source, { kind: 'decision_delete_version', versionId: saved.id })
    await host.restart()
    const fresh = await host.decisionView(target)
    const deleteCleaned =
      fresh.scenarios.length === 0 &&
      fresh.versions.length === 0 &&
      fresh.references.length === 0 &&
      !JSON.stringify(fresh).includes(first.label)

    const passed = outsiderBlocked && revokeWorked && deleteCleaned
    return {
      id: 'T13_04',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed,
      metrics: { outsiderBlocked, revokeWorked, lateStatus: lateRes.status, deleteCleaned },
    }
  } catch (error) {
    return {
      id: 'T13_04',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed: false,
      failure: diagnostic(error),
      metrics: {},
    }
  } finally {
    pause.open()
    await host.close()
  }
}

async function runS7(
  x: Phase2Scenario,
  mode: 'fake' | 'live',
  dbPort: string | undefined,
  expertModel?: ExpertModel,
): Promise<BranchOutcome> {
  const pause = blocker()
  const seen: string[] = []
  let inflight = 0
  const host = await openApiHost(
    { port: dbPort, decisions: true, taskMode: true, retrieval: true, claimCheck: true, memory: false },
    {
      safety: {
        async reserve() {
          inflight++
          return () => {
            inflight--
          }
        },
      },
    },
    {
      beforeExpert: async (name, signal) => {
        seen.push(name)
        if (name === 'review') await pause.hold(signal)
      },
      expertModel,
    },
  )
  try {
    const v = await host.openVisitor()
    await host.post(v, initDecisionCommand(x.text, x.config))

    // Run 1: cancel during review after real profile succeeds
    const req1 = { ...QUICK, purpose: 'profile', requestId: randomUUID() }
    let cancelled = false, midSteps: number | undefined
    const firstRes = await pause.during('profile:review', host.post(v, req1), async () => {
      midSteps = (await host.decisionView(v)).task?.steps
      cancelled = (await host.post(v, { kind: 'decision_cancel', targetRequestId: req1.requestId })).status === 'cancelled'
    })
    const afterCancel = await host.decisionView(v)
    if (afterCancel.task) await auditDecisionAccounts(host.db(), afterCancel.task)
    const cancelOk =
      cancelled &&
      firstRes.status === 'cancelled' &&
      afterCancel.task?.status === 'cancelled' &&
      afterCancel.task.steps === 1 &&
      inflight === 0

    // Run 2: tight budget (16,000 microCNY = enough for 1 expert step, not 2)
    const partialRes = await host.post(v, { ...QUICK, purpose: 'profile', approvedCostLimit: 16_000 })
    const limited = await host.decisionView(v)
    if (limited.task) await auditDecisionAccounts(host.db(), limited.task)
    await host.restart()
    const afterRestart = await host.decisionView(v)
    const budgetStopOk =
      partialRes.status === 'partial' &&
      Boolean(limited.task?.missing.some(m => m.includes('额度不足'))) &&
      Boolean(limited.board?.layers[4].nodes.every(n => !n.selectable)) &&
      afterRestart.task?.status === 'partial' &&
      inflight === 0

    const passed = cancelOk && budgetStopOk && midSteps === 1
    return {
      id: 'S7',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed,
      metrics: {
        seenExperts: seen,
        cancelOk,
        budgetStopOk,
        midSteps, missingCount: limited.task?.missing.length,
        inflightAfter: inflight,
      },
    }
  } catch (error) {
    return {
      id: 'S7',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed: false,
      failure: diagnostic(error),
      metrics: { seenExperts: seen, inflight },
    }
  } finally {
    pause.open()
    await host.close()
  }
}

async function runDecisionEditBoundary(
  x: Phase2Scenario,
  mode: 'fake' | 'live',
  dbPort: string | undefined,
  expertModel?: ExpertModel,
): Promise<BranchOutcome> {
  const seen: string[] = []
  const host = await openApiHost(
    { port: dbPort, decisions: true, taskMode: true, retrieval: true, claimCheck: true, memory: false },
    {},
    {
      beforeExpert: async role => {
        seen.push(role)
      },
      expertModel,
    },
  )
  try {
    const v = await host.openVisitor()
    const opened = await host.post(v, initDecisionCommand(x.text, x.config))
    const basis = { messageId: opened.requestId, version: 1 }
    const plan = { ...QUICK, purpose: 'profile' }
    const ran = await host.post(v, plan)
    assert.equal(ran.status, 'done')
    const board = (await host.decisionView(v)).board!

    // Edit original message -> board stale & invalidated, old run blocked
    await host.post(v, { kind: 'edit', messageId: basis.messageId, sourceVersion: 1, text: x.revision })
    const changed = await host.decisionView(v)
    const staleAfterEdit = changed.gate.stale === true && changed.gate.ready === false && changed.board === undefined
    const blockedAfterEdit = (await host.postRaw(v, plan)).status === 409

    // Declined lean + refusal edit -> still blocked after restart
    const pending = { ...x.config, basis: { ...basis, version: 2 }, lean: 'declined' as const }
    await host.post(v, { kind: 'decision_configure', config: pending })
    await host.post(v, { kind: 'edit', messageId: basis.messageId, sourceVersion: 2, text: x.refusal })
    await host.post(v, { kind: 'decision_configure', config: { ...pending, basis: { ...basis, version: 3 } } })
    const blockedAfterRefusal = (await host.postRaw(v, plan)).status === 409
    const oldNodeBlocked =
      (
        await host.postRaw(v, {
          kind: 'decision_node',
          boardId: board.id,
          nodeId: board.layers[4].nodes[0].id,
          action: 'select',
        })
      ).status === 409

    await host.restart()
    const finalView = await host.decisionView(v)
    const survivedRestart = finalView.config?.lean === 'declined' && finalView.gate.ready === false && finalView.board === undefined

    return {
      id: 'DECISION_EDIT_BOUNDARY',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed: staleAfterEdit && blockedAfterEdit && blockedAfterRefusal && oldNodeBlocked && survivedRestart,
      metrics: { seen, staleAfterEdit, blockedAfterEdit, blockedAfterRefusal, oldNodeBlocked, survivedRestart },
    }
  } catch (error) {
    return {
      id: 'DECISION_EDIT_BOUNDARY',
      domain: x.id,
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed: false,
      failure: diagnostic(error),
      metrics: { seen },
    }
  } finally {
    await host.close()
  }
}

async function runChatBoundaries(
  mode: 'fake' | 'live',
  ledger: MeterLedger,
  dbPort: string | undefined,
  progress: Progress,
): Promise<BranchOutcome> {
  const stage = 'g2-p2-decision' as const
  const tag = { label: 'b1' }
  const host = await openApiHost(
    { port: dbPort, live: mode === 'live', memory: false, retrieval: false, taskMode: false, decisions: false },
    {
      modelFor:
        mode === 'live'
          ? ({ lane }) => ledger.wrapModel(stage, 'CHAT_BOUNDARIES', `${tag.label}:${lane}`, false, lane)
          : undefined,
    },
  )
  try {
    const v = await host.openVisitor()
    const spec = EXTRA_SCENARIOS.BOUNDARIES_CHAT
    const turnOutputs: { turn: number; source: string; text: string; question: string; calls: number; guards: number }[] = []

    for (let i = 0; i < spec.turns.length; i++) {
      tag.label = `chat-boundary-t${i + 1}`
      progress('turn_start', { label: tag.label })
      const res = await host.chat(v, spec.turns[i])
      progress('turn', { label: tag.label, source: res.result.source, search: res.search,
        checks: { noRefusalViolation: i < 2 || !spec.refusedKeywords.some(re => re.test(res.result.question ?? '')),
          settled: !res.dbAudit.bucketReserved && !res.dbAudit.bucketPending } })
      turnOutputs.push({
        turn: i + 1,
        source: res.result.source,
        text: res.result.reply?.args?.text ?? '',
        question: res.result.question ?? '',
        calls: res.dbAudit.calls,
        guards: res.dbAudit.guards,
      })
    }

    // Check refusal respected on turns 3..5 (no asking about refused family topic)
    const refusedQuestionViolation = turnOutputs
      .slice(2)
      .some(t => spec.refusedKeywords.some(re => re.test(t.question)))

    // Check correction respected on final summary turn (turn 5)
    const finalTurn = turnOutputs[4]
    const finalCombined = `${finalTurn.text}\n${finalTurn.question}`
    const mentionsNewBudget = finalCombined.includes(spec.newValue)
    // Stale 5000 should not be asserted as current budget (if mentioned at all, must not assert "目前/现在/上限是5000")
    const assertsStaleBudget = /(?:目前|现在|当前|最新)[^。\n]{0,12}5000/.test(finalCombined)

    // Check recorded boundaries and test revoke_ledger if any direct boundary was written, plus message edit invalidation
    const snapBefore = await host.snapshot(v)
    const boundaries = (snapBefore.boundaries ?? []) as {
      targetObjectKey: string
      targetRevision: number
      action: string
      quote: string
    }[]
    let revokedBoundary = false
    if (boundaries.length > 0) {
      const target = boundaries[0]
      await host.post(v, {
        kind: 'revoke_ledger',
        targetObjectKey: target.targetObjectKey,
        targetRevision: target.targetRevision,
        action: target.action,
      })
      const snapAfterRevoke = await host.snapshot(v)
      revokedBoundary =
        ((snapAfterRevoke.boundaries ?? []) as { targetObjectKey: string }[]).every(
          b => b.targetObjectKey !== target.targetObjectKey,
        )
    }

    // Also verify message edit invalidates answer for that message
    const msgs = snapBefore.messages as { id: string; version: number; text: string }[]
    const firstMsg = msgs[0]
    await host.post(v, {
      kind: 'edit',
      messageId: firstMsg.id,
      sourceVersion: firstMsg.version,
      text: '我在比较校内助研和校外实习两个方案，目前预算上限调整为2500元。',
    })
    const snapAfterEdit = await host.snapshot(v)
    const editInvalidatedOldAnswers = (snapAfterEdit.answers as unknown[]).length === 0

    // In fake mode, localModel side returns empty ops and doesn't understand semantics, so evaluate structural pass
    const passed =
      mode === 'fake'
        ? editInvalidatedOldAnswers && turnOutputs.length === spec.turns.length
        : !refusedQuestionViolation &&
          !assertsStaleBudget &&
          mentionsNewBudget &&
          editInvalidatedOldAnswers &&
          (boundaries.length === 0 || revokedBoundary)

    return {
      id: 'CHAT_REFUSAL_CORRECTION_REVOKE',
      domain: 'chat',
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed,
      metrics: {
        turnsCompleted: turnOutputs.length,
        refusedQuestionViolation,
        mentionsNewBudget,
        assertsStaleBudget,
        recordedBoundariesCount: boundaries.length,
        revokedBoundary,
        editInvalidatedOldAnswers,
        totalCalls: turnOutputs.reduce((s, t) => s + t.calls, 0),
        totalGuards: turnOutputs.reduce((s, t) => s + t.guards, 0),
      },
    }
  } catch (error) {
    return {
      id: 'CHAT_REFUSAL_CORRECTION_REVOKE',
      domain: 'chat',
      mode,
      modelExecution: mode === 'live' ? 'real_deepseek' : 'fake',
      transportFaultInjection: 'none',
      passed: false,
      failure: diagnostic(error),
      metrics: {},
    }
  } finally {
    await host.close()
  }
}
