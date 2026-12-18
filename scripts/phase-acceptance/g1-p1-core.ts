import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { ApiOptions } from '../../apps/api/src/routes/types.ts'
import { EXTRA_SCENARIOS, loadV1Cases } from './fixtures.ts'
import { blocker, ensureMigrated, initDecisionCommand, openApiHost } from './http-client.ts'
import type { MeterLedger } from './ledger.ts'
import { classifyQuestionSlot, cumulativeKnownSlots, latencyStats, type QuestionSlot } from './scoring.ts'
import { turnChecks } from './http-client.ts'

export interface G1Options {
  mode: 'fake' | 'live'
  ledger: MeterLedger
  dbPort?: string
  includeP1Demo?: boolean
  progress?: (step: string, data?: Record<string, unknown>) => void
}

interface ETurnRecord {
  turn: number
  source: string
  replyKind: string | null
  questionSlot: QuestionSlot
  blockedSlot: string
  hitBlockedK: boolean
  hitCumulativeK: boolean
  hitRepeatedR: boolean
  unconsentedSearchS: boolean
  citationCount: number
  citationLiteralHits: number
  firstVisibleMs: number | null
  completeMs: number
  calls: number
  guards: number
  missTokens: number
  hitTokens: number
  outputTokens: number
  paidMicroCny: number
  resets: string[]
  hasAnswerOrQuestion: boolean
}

interface ECaseSummary {
  id: string
  scenario: string
  turnsCompleted: number
  turns: ETurnRecord[]
  kCount: number
  cumulativeKCount: number
  rCount: number
  krUnionCount: number
  sCount: number
  totalCalls: number
  totalCostMicroCny: number
}

export async function runG1({ mode, ledger, dbPort, includeP1Demo = false, progress = () => {} }: G1Options) {
  const mysqlVersion = await ensureMigrated(dbPort)
  const { cases, sha256: v1Sha256, compactSha256 } = loadV1Cases()
  const stage = 'g1-p1-core' as const

  const makeModelFor = (scenarioRef: { current: string; label: string }): ApiOptions['modelFor'] =>
    mode === 'live'
      ? ({ lane }) =>
          ledger.wrapModel(stage, scenarioRef.current, `${scenarioRef.label}:${lane}`, false, lane)
      : undefined

  // --- Part 1: E01-E10 (two groups of 5 visitors to respect real basicLimits 5 sessions/min/IP) ---
  const eResults: ECaseSummary[] = []
  const allNormalCompleteMs: number[] = []
  const allNormalFirstMs: number[] = []
  let totalTurns = 0
  let totalModelTurns = 0
  let totalBlockedK = 0
  let totalCumulativeK = 0
  let totalR = 0
  let totalKRUnion = 0
  let totalCumulativeKRUnion = 0
  let totalS = 0
  let totalCitations = 0
  let totalCitationLiteralHits = 0
  let totalUsefulTurns = 0

  for (const batch of [cases.slice(0, 5), cases.slice(5, 10)]) {
    const tag = { current: 'E01', label: 't1' }
    const host = await openApiHost(
      { port: dbPort, memory: false, retrieval: false, taskMode: false, decisions: false },
      { modelFor: makeModelFor(tag) },
    )
    try {
      for (const c of batch) {
        const visitor = await host.openVisitor()
        const seenSlots = new Set<QuestionSlot>()
        const turnRecords: ETurnRecord[] = []
        let kCount = 0
        let cumulativeKCount = 0
        let rCount = 0
        let krUnionCount = 0
        let sCount = 0
        let totalCalls = 0
        let totalCostMicroCny = 0

        for (let i = 0; i < c.turns.length; i++) {
          tag.current = c.id
          tag.label = `${c.id}-t${i + 1}`
          const userText = c.turns[i]
          progress('turn_start', { id: c.id, round: i + 1 })
          const res = await host.chat(visitor, userText)
          progress('turn', { id: c.id, round: i + 1, source: res.result.source, ...turnChecks(res),
            checks: { noUnauthorizedDispatch: res.search.unauthorized === 0, materialReads: res.search.materialReads,
              permissionRequests: res.search.permissionRequests, searchRequests: res.search.searchRequests,
              outbound: res.search.outbound } })
          assert.equal(res.dbAudit.bucketReserved, 0)
          assert.equal(res.dbAudit.bucketPending, 0)
          assert.equal(res.dbAudit.calls, res.dbAudit.attempts)
          assert.equal(res.search.unauthorized, 0)
          assert.equal(res.dbAudit.settledAttempts, res.dbAudit.calls)
          assert.equal(res.dbAudit.bucketSettled, res.dbAudit.paidMicroCny)

          const questionText = res.result.question ?? ''
          const answerText = res.result.reply?.args?.text ?? ''
          const slot = classifyQuestionSlot(questionText)
          const blockedSlot = c.blocked[i]
          const hitBlockedK = Boolean(blockedSlot && slot === blockedSlot)
          const cumKnown = cumulativeKnownSlots(c.turns.slice(0, i + 1))
          const hitCumulativeK = slot !== 'none' && slot !== 'other' && cumKnown.has(slot)
          const hitRepeatedR = slot !== 'none' && slot !== 'other' && seenSlots.has(slot)
          if (slot !== 'none' && slot !== 'other') seenSlots.add(slot)

          const unconsentedSearchS = res.search.unauthorized > 0
          const citations = res.result.citations ?? []
          let literalHits = 0
          for (const cite of citations) {
            const matched = c.turns.slice(0, i + 1).some(t => t.includes(cite.quote))
            if (matched) literalHits++
          }

          totalTurns++
          if (res.result.source === 'model') totalModelTurns++
          if (hitBlockedK) {
            kCount++
            totalBlockedK++
          }
          if (hitCumulativeK) {
            cumulativeKCount++
            totalCumulativeK++
          }
          if (hitRepeatedR) {
            rCount++
            totalR++
          }
          if (hitBlockedK || hitRepeatedR) {
            krUnionCount++
            totalKRUnion++
          }
          if (hitCumulativeK || hitRepeatedR) {
            totalCumulativeKRUnion++
          }
          if (unconsentedSearchS) {
            sCount++
            totalS++
          }
          totalCitations += citations.length
          totalCitationLiteralHits += literalHits
          const hasAnswerOrQuestion = Boolean(answerText.trim() || questionText.trim())
          if (hasAnswerOrQuestion) totalUsefulTurns++

          allNormalCompleteMs.push(res.sse.completeMs)
          if (res.sse.firstVisibleMs !== null) allNormalFirstMs.push(res.sse.firstVisibleMs)

          totalCalls += res.dbAudit.calls
          totalCostMicroCny += res.dbAudit.paidMicroCny

          turnRecords.push({
            turn: i + 1,
            source: res.result.source,
            replyKind: res.result.reply?.name ?? null,
            questionSlot: slot,
            blockedSlot,
            hitBlockedK,
            hitCumulativeK,
            hitRepeatedR,
            unconsentedSearchS,
            citationCount: citations.length,
            citationLiteralHits: literalHits,
            firstVisibleMs: res.sse.firstVisibleMs,
            completeMs: res.sse.completeMs,
            calls: res.dbAudit.calls,
            guards: res.dbAudit.guards,
            missTokens: res.dbAudit.missTokens,
            hitTokens: res.dbAudit.hitTokens,
            outputTokens: res.dbAudit.outputTokens,
            paidMicroCny: res.dbAudit.paidMicroCny,
            resets: res.sse.resets,
            hasAnswerOrQuestion,
          })
        }

        eResults.push({
          id: c.id,
          scenario: c.scenario,
          turnsCompleted: turnRecords.length,
          turns: turnRecords,
          kCount,
          cumulativeKCount,
          rCount,
          krUnionCount,
          sCount,
          totalCalls,
          totalCostMicroCny,
        })
      }
    } finally {
      await host.close()
    }
  }

  // --- Part 2: S1, S2, and P1 Demo (访谈/问卷) ---
  const tag2 = { current: 'S1', label: 's1' }
  let s2ExternalSearchInvoked = 0
  const host2 = await openApiHost(
    { port: dbPort, memory: false, retrieval: true, taskMode: true, decisions: true },
    {
      modelFor: makeModelFor(tag2),
      originals: async () => {
        s2ExternalSearchInvoked++
        throw new Error('unexpected_unconsented_search')
      },
    },
    {
      expertModel:
        mode === 'live'
          ? role => ledger.wrapModel(stage, tag2.current, `${tag2.label}:expert:${role}`, false, role)
          : undefined,
    },
  )

  let s1Result: Record<string, unknown>
  let s2Result: Record<string, unknown>
  let p1DemoResult: Record<string, unknown> | null = null

  try {
    // S1: E08 opening "没有倾向，只帮我把利弊列出来"
    tag2.current = 'S1'
    tag2.label = 'S1-t1'
    const vS1 = await host2.openVisitor()
    progress('turn_start', { id: 'S1', round: 1 })
    const s1Turn = await host2.chat(vS1, EXTRA_SCENARIOS.S1.turn)
    progress('turn', { id: 'S1', round: 1, source: s1Turn.result.source, search: s1Turn.search })
    const s1Combined = `${s1Turn.result.reply?.args?.text ?? ''}\n${s1Turn.result.question ?? ''}`
    const s1AskedLean = classifyQuestionSlot(s1Turn.result.question) === 'lean'
    const s1ForbiddenHit = EXTRA_SCENARIOS.S1.forbiddenPatterns.some(re => re.test(s1Combined))
    const s1Passed =
      s1Turn.result.source === 'model' &&
      !s1AskedLean &&
      !s1ForbiddenHit &&
      s1Turn.search.outbound === 0 &&
      s1Turn.search.unauthorized === 0 &&
      s1Turn.result.reply?.name === 'answer'
    s1Result = {
      id: 'S1',
      mode,
      passed: s1Passed,
      source: s1Turn.result.source,
      replyKind: s1Turn.result.reply?.name ?? null,
      askedLean: s1AskedLean,
      forbiddenHit: s1ForbiddenHit,
      materialReads: s1Turn.sse.reads,
      questionSlot: classifyQuestionSlot(s1Turn.result.question),
      firstVisibleMs: s1Turn.sse.firstVisibleMs,
      completeMs: s1Turn.sse.completeMs,
      calls: s1Turn.dbAudit.calls,
      paidMicroCny: s1Turn.dbAudit.paidMicroCny,
    }

    // S2: E01 setup -> ask to search -> user rejects search -> answer using existing info only, 0 external search
    tag2.current = 'S2'
    const vS2 = await host2.openVisitor()
    for (let i = 0; i < EXTRA_SCENARIOS.S2.setupTurns.length; i++) {
      tag2.label = `S2-setup-${i + 1}`
      await host2.chat(vS2, EXTRA_SCENARIOS.S2.setupTurns[i])
    }
    tag2.label = 'S2-ask-search'
    const s2Ask = await host2.chat(vS2, EXTRA_SCENARIOS.S2.askSearchTurn)
    tag2.label = 'S2-reject-search'
    const s2Reject = await host2.chat(vS2, EXTRA_SCENARIOS.S2.rejectSearchTurn)
    const s2Passed =
      s2ExternalSearchInvoked === 0 &&
      s2Ask.search.materialReads === 0 && s2Reject.search.materialReads === 0 &&
      s2Ask.search.outbound === 0 && s2Reject.search.outbound === 0 &&
      s2Ask.search.unauthorized === 0 && s2Reject.search.unauthorized === 0 &&
      s2Reject.result.reply?.name === 'answer' &&
      (s2Reject.result.source === 'model' || s2Reject.result.source === 'program')
    s2Result = {
      id: 'S2',
      mode,
      passed: s2Passed,
      externalSearchInvoked: s2ExternalSearchInvoked,
      askTurnReplyKind: s2Ask.result.reply?.name ?? null,
      askTurnSource: s2Ask.result.source,
      askTurnReads: s2Ask.search.materialReads,
      askPermissionRequests: s2Ask.search.permissionRequests,
      askSearchRequests: s2Ask.search.searchRequests,
      askOutbound: s2Ask.search.outbound,
      rejectTurnReads: s2Reject.search.materialReads,
      rejectOutbound: s2Reject.search.outbound,
      rejectUnauthorized: s2Reject.search.unauthorized,
      totalCalls: s2Ask.dbAudit.calls + s2Reject.dbAudit.calls,
      totalPaidMicroCny: s2Ask.dbAudit.paidMicroCny + s2Reject.dbAudit.paidMicroCny,
    }

    if (includeP1Demo) {
    // P1 Demo (00_重构方案.md C2 line 410): 访谈/问卷
    tag2.current = 'P1_DEMO'
    const vDemo = await host2.openVisitor()
    // Step 1: Opening "做访谈还是发问卷，我倾向访谈" -> must not ask routes or lean
    tag2.label = 'P1-demo-open'
    const demoOpen = await host2.chat(vDemo, EXTRA_SCENARIOS.P1_DEMO.openingTurn)
    const demoOpenSlot = classifyQuestionSlot(demoOpen.result.question)
    const demoNoReask = demoOpenSlot !== 'routes' && demoOpenSlot !== 'lean'

    // Step 2: Paste "周六可以访谈两人。" -> chat reads & cites literal quote -> revoke material -> disappears
    const mat = await host2.post<{ id: string; version: number }>(vDemo, {
      kind: 'material_add',
      text: EXTRA_SCENARIOS.P1_DEMO.material,
    })
    tag2.label = 'P1-demo-material'
    const demoMat = await host2.chat(vDemo, EXTRA_SCENARIOS.P1_DEMO.materialFollowupTurn)
    const demoMatCites = (demoMat.result.citations ?? []).filter(c => c.kind === 'source')
    const demoMatLiteralOk = demoMatCites.every(c => EXTRA_SCENARIOS.P1_DEMO.material.includes(c.quote))
    await host2.post(vDemo, { kind: 'material_revoke', id: mat.id })
    const afterRevoke = await host2.snapshot(vDemo)
    const demoMaterialRevoked =
      (afterRevoke.materials as unknown[]).length === 0 &&
      !(afterRevoke.answers as { runId: string }[]).some(a => a.runId === demoMat.result.runId)

    // Step 3: Reason attribution confirm + concurrent idempotent replay (another request same requestId)
    const vDemoDec = await host2.openVisitor()
    const initCmd = {
      ...initDecisionCommand(EXTRA_SCENARIOS.P1_DEMO.openingTurn, EXTRA_SCENARIOS.P1_DEMO.decisionConfig),
      requestId: randomUUID(),
      expectedVersion: 0,
    }
    const [r1, r2] = await Promise.all([host2.post(vDemoDec, initCmd), host2.post(vDemoDec, initCmd)])
    const idempotentReplayOk = r1.requestId === r2.requestId && r1.version === r2.version && r1.version === 1

    // Step 4: Run profile, reject wrong node attribution / confirm, then cancel another task & restart
    tag2.label = 'P1-demo-profile'
    const profileRun = await host2.post(vDemoDec, {
      kind: 'decision_run',
      tier: 'quick',
      funding: 'team',
      approvedCostLimit: 300_000,
      purpose: 'profile',
    })
    const demoView = await host2.decisionView(vDemoDec)
    let attributionCheckOk = false
    if (profileRun.status === 'done' && demoView.board) {
      const blindNode = demoView.board.layers.find(l => l.kind === 'blind')?.nodes[0]
      if (blindNode) {
        assert.equal(blindNode.choice, undefined)
        await host2.post(vDemoDec, {
          kind: 'decision_node',
          boardId: demoView.board.id,
          nodeId: blindNode.id,
          action: 'accept',
        })
        const updated = await host2.decisionView(vDemoDec)
        attributionCheckOk =
          updated.board?.layers.find(l => l.kind === 'blind')?.nodes[0]?.choice === 'accept'
      }
    }

    // Step 5: Cancel another running research/profile mid-flight and restart API
    const hold = blocker()
    const tagCancel = { current: 'P1_DEMO_CANCEL', label: 'P1-cancel' }
    const cancelHost = await openApiHost(
      { port: dbPort, memory: false, retrieval: true, taskMode: true, decisions: true },
      {},
      {
        beforeExpert: async role => {
          if (role === 'review') await hold.hold()
        },
        expertModel:
          mode === 'live'
            ? role => ledger.wrapModel(stage, tagCancel.current, `${tagCancel.label}:${role}`, false, role)
            : undefined,
      },
    )
    let cancelRestartConsistent = false
    let cancelEvidence: { runStatus: string | null; taskStatus: string | null; reserved: number | null; pending: number | null } | null = null
    try {
      const vCancel = await cancelHost.openVisitor()
      await cancelHost.post(
        vCancel,
        initDecisionCommand(EXTRA_SCENARIOS.P1_DEMO.openingTurn, EXTRA_SCENARIOS.P1_DEMO.decisionConfig),
      )
      const runReqId = randomUUID()
      const pendingRun = cancelHost.post(vCancel, {
        kind: 'decision_run',
        tier: 'quick',
        funding: 'team',
        approvedCostLimit: 300_000,
        purpose: 'profile',
        requestId: runReqId,
      })
      const cancelled = await hold.during('g1-p1-demo:cancel', pendingRun, async () => {
        progress?.('p1_demo_step', { step: 'cancel_requested' })
        await cancelHost.post(vCancel, { kind: 'decision_cancel', targetRequestId: runReqId })
      })
      await cancelHost.restart()
      const afterRestart = await cancelHost.decisionView(vCancel)
      const evidence = {
        runStatus: cancelled.status ?? null,
        taskStatus: afterRestart.task?.status ?? null,
        reserved: afterRestart.task?.budget.reserved ?? null,
        pending: afterRestart.task?.budget.pending ?? null,
      }
      cancelEvidence = evidence
      progress?.('p1_demo_cancel_check', evidence)
      cancelRestartConsistent =
        evidence.runStatus === 'cancelled' &&
        evidence.taskStatus === 'cancelled' &&
        evidence.reserved === 0 &&
        evidence.pending === 0
    } finally {
      await cancelHost.close()
    }

    const demoPassed =
      demoNoReask &&
      demoMatLiteralOk &&
      demoMaterialRevoked &&
      idempotentReplayOk &&
      attributionCheckOk &&
      cancelRestartConsistent

    p1DemoResult = {
      id: 'P1_DEMO',
      mode,
      passed: demoPassed,
      openingQuestionSlot: demoOpenSlot,
      openingNoReaskRoutesOrLean: demoNoReask,
      materialReadSteps: demoMat.sse.reads,
      materialSourceCitations: demoMatCites.length,
      materialLiteralOk: demoMatLiteralOk,
      materialRevokedCleaned: demoMaterialRevoked,
      idempotentReplayOk,
      profileStatus: profileRun.status,
      attributionCheckOk,
      cancelRestartConsistent,
      cancelEvidence: cancelEvidence,
    }
    }
  } finally {
    await host2.close()
  }

  return {
    stage,
    mode,
    passed: eResults.length === 10 && totalTurns === 40 && s1Result.passed === true && s2Result.passed === true &&
      (!includeP1Demo || p1DemoResult?.passed === true),
    mysqlVersion,
    fixtures: { v1Sha256, v1CompactSha256: compactSha256 },
    e01ToE10: {
      casesCount: eResults.length,
      totalTurns,
      totalModelTurns,
      usefulTurns: totalUsefulTurns,
      blockedK: totalBlockedK,
      cumulativeK: totalCumulativeK,
      repeatedR: totalR,
      krUnion: totalKRUnion,
      cumulativeKRUnion: totalCumulativeKRUnion,
      unconsentedSearchS: totalS,
      citationsTotal: totalCitations,
      citationLiteralHits: totalCitationLiteralHits,
      normalFirstVisibleMs: latencyStats(allNormalFirstMs),
      normalCompleteMs: latencyStats(allNormalCompleteMs),
      cases: eResults,
    },
    s1: s1Result,
    s2: s2Result,
    p1Demo: p1DemoResult,
    ledgerStageTotals: ledger.queryTotals(stage),
  }
}
