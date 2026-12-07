import { effectsSpec, finishEffects } from '../modules/b5/assist-effects'
import type { ThinkingEvent } from '@prism/shared'
import { openRunEpoch } from '../ops/recovery-access'
import { boardSourcesAllowed, boardSourcesCurrent, boardSourcesKey, emptyBoardSources, rememberBoardSources,
  selectBoardSources, type BoardSourceGuard } from '../modules/b3/board-sources'
import { boardStatus } from '../modules/b3/board'
import { BoardSearch } from '../modules/b3/board-search'
import type { A1, A1Chat, A2, A3, A4, A5 } from '@prism/shared'
import type { Env } from '../env'
import type { MetricsDO } from '../do/metrics'
import type { PiRunDO } from '../do/pi-run'
import { uuidv7 } from '../lib/ids'
import { dueJobs, enqueueJob, finishJob, retryJob } from '../modules/b1/lifecycle/jobs'
import { classificationGuard, type ClassificationGuard } from '../modules/b2/fact-classification'
import { finishQuestion, questionMessage, questionRetired, questionSpec } from '../modules/b2/first-question'
import type { SqlExecutor } from '../store/schema'
import { settleCommittedAttempt, type AttemptAccounting } from './accounting'
import { assemblePrompt } from './assemble'
import type { RunResult, RunSpec } from './attempt'
import { A1_CHAT, CALL_POLICY, deepSeekRunFormat } from './config'
import { boardSpec, commitBoardNode, nodeCount } from '../modules/b3/board-nodes'
import { reviewSpec, finishReview } from '../modules/b3/blind-review'
import { materialSpec, finishMaterialCheck, enqueueRemainingMaterials, enqueueMaterialRechecks } from '../modules/b4/material-check'
import { appendMatterEvent } from '../modules/b1/core/events'
import { projectGeneration } from '../modules/b1/core/projection'
import { A3_BATCH } from './validate'
import { retryGuidance, TRUNCATED_OUTPUT } from './retry-guidance'
import { metricIssueCodes } from '../../../scripts/sql/0003_metric_issue_codes.mjs'
import { askDelta, askMessage, askSpec, finishAsk, routeAskCurrent } from '../modules/b5/assistant'
import { referencesAllowed, sourcesAllowed } from '../modules/b5/scenario'
import { explanationSpec, finishExplanation } from '../modules/b5/explanation'
import type { StreamEvent } from './stream-json'
import { ThinkingDisplay } from './thinking-display'

export function enqueueQuestion(sql: SqlExecutor, matterId: string, userId: string, purpose: string,
  requestId: string | null, now: number, replyTo: string | null = null) {
  const id = uuidv7(now)
  const target = purpose === 'classify_fact' ? replyTo : uuidv7(now)
  sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,trigger_request_id,status,
    max_attempts,deadline_at,created_at,updated_at) VALUES(?,?,?,'A1',?,?,?,'pending',?,?,?,?)`,
  id, userId, matterId, purpose, target, requestId, CALL_POLICY.A1.maxAttempts, now + (purpose === 'ask_next' ? A1_CHAT.taskDeadlineMs : CALL_POLICY.A1.timeoutMs), now, now)
  if (purpose === 'ask_next') {
    sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,is_done,task_id,reply_to_message_id,created_at,updated_at)
      VALUES(?,?,'ai','question','',0,?,?,?,?)`, target, matterId, id, replyTo, now + 1, now + 1)
  }
  return id
}

import { currentTopicRevision } from '../modules/b1/core/topic-revision'

interface Task {
  topic_revision: number
  task_id: string; matter_id: string; target_id: string; purpose: string; trigger_request_id: string | null
  call_kind: 'A1' | 'A2' | 'A3' | 'A4' | 'A5'; user_id: string; chain_id: string; chain_step: 'A2' | 'A3_1' | 'A3_2' | 'A4' | null
  status: string; deadline_at: number; attempt_count: number; max_attempts: number
}

/** All effectful work is conditional on the still-current task/run in the owner's SQLite transaction. */
export class MatterRuns {
  private active = new Map<string, Promise<void>>()
  private closing = false
  private search: BoardSearch
  constructor(private state: DurableObjectState, private env: Env) {
    this.search = new BoardSearch(state, env, (id, sending) => this.materialAccess(id, sending))
  }

  async materialAccess(matterId: string, sending = false) {
    if (this.stopped) return false
    const row = this.sql.exec('SELECT user_id,model_mode FROM matter_state WHERE matter_id=?', matterId).toArray()[0]
    if (!row || sending && row.model_mode === 'replay') return false
    const result = await this.env.VISITORS.getByName(String(row.user_id)).fetch(new Request('https://visitor/authorize',
      { method: 'POST', body: JSON.stringify({ matterId }) }))
    if (result.status >= 500) throw Error('matter_access_unavailable')
    return result.ok && !this.stopped
  }

  private get sql() { return this.state.storage.sql }
  private stub(runId: string) {
    return (this.env.PI_RUNS as DurableObjectNamespace<PiRunDO>).getByName(runId, { locationHint: 'apac' })
  }
  forgetSearches(changedTopic = false) { this.search.clear(changedTopic) }

  stop() {
    this.forgetSearches()
    this.closing = true
    this.state.storage.kv.put('purging', true)
  }

  get busy() { return this.active.size > 0 }

  get stopped() { return this.closing || this.state.storage.kv.get<boolean>('purging') === true }

  wake(taskId: string) {
    if (this.stopped || this.active.has(taskId)) return
    const work = this.drive(taskId).catch(async () => {
      if (!this.closing) await this.arm(Date.now() + 1000)
    }).finally(() => this.active.delete(taskId))
    this.active.set(taskId, work)
    this.state.waitUntil(work)
  }

  async arm(at: number) {
    const alarm = await this.state.storage.getAlarm()
    if (!this.closing && (alarm === null || at < alarm)) await this.state.storage.setAlarm(at)
  }

  async resume() {
    if (this.stopped) return
    const pending = this.state.storage.kv.get<string>('boardAwaitingMaterials')
    if (pending) await this.search.register(this.state.id.name!, pending)
    if (this.stopped) return
    await this.cleanup()
    this.wakeReady()
  }

  private wakeReady() {
    for (const row of this.sql.exec(`SELECT t.task_id,t.chain_id FROM gen_task t
      WHERE (t.call_kind IN ('A1','A2','A3','A4') OR (t.call_kind='A5' AND t.purpose IN ('scenario_explain','assist_answer'))) AND t.status IN ('pending','running','uncertain')
      AND NOT EXISTS(SELECT 1 FROM gen_task p WHERE p.chain_id=t.chain_id AND p.status IN ('pending','running','uncertain')
        AND ((t.chain_step='A3_2' AND p.chain_step IN ('A2','A3_1')) OR (t.chain_step='A4' AND p.chain_step IN ('A2','A3_1','A3_2'))))`)) {
      if (row.chain_id && row.chain_id === this.state.storage.kv.get('boardAwaitingMaterials')) continue
      this.wake(String(row.task_id))
    }
  }

  private async cleanup() {
    for (const job of dueJobs(this.sql)) {
      if (job.kind !== 'purge_run' || this.closing) continue
      const record = job.payload.accounting as AttemptAccounting | undefined
      if (!record) continue
      try {
        const metrics = (this.env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global', { locationHint: 'apac' })
        await settleCommittedAttempt(metrics, record)
        await this.stub(record.runId).purge()
        if (this.closing) return
        this.state.storage.transactionSync(() => {
          this.sql.exec('UPDATE gen_run SET runtime_purged_at=? WHERE run_id=?', Date.now(), record.runId)
          finishJob(this.sql, job.jobId)
        })
      } catch {
        if (!this.closing) retryJob(this.sql, job.jobId, Date.now(), 'INTERNAL_ERROR')
      }
    }
  }

  private scopeCurrent(task: Task) {
    return task.purpose === 'scenario_explain' || task.topic_revision === currentTopicRevision(this.sql, task.matter_id)
  }

  private current(taskId: string, runId: string) {
    return !this.closing && this.sql.exec(`SELECT 1 FROM gen_run r JOIN gen_task t USING(task_id)
      WHERE t.task_id=? AND r.run_id=? AND r.status='running' AND t.status='running'`, taskId, runId).toArray().length > 0
  }

  private prepare(task: Task, runId: string, batch: 1 | 2, allowed: boolean, sources: BoardSourceGuard) {
    const summaries = this.search.materialSummaries(task.matter_id)
    switch (task.call_kind) {
      case 'A1': return questionSpec(this.sql, task.matter_id, runId, task.purpose, task.target_id)
      case 'A2': return materialSpec(this.sql, task.matter_id, task.task_id, runId, summaries)
      case 'A3': return !task.chain_id && task.target_id
        ? effectsSpec(this.sql,task.matter_id,task.target_id,runId)
        : boardSpec(this.sql, task.matter_id, task.task_id, runId, batch, sources, this.state.storage.kv, summaries)
      case 'A5': return task.purpose === 'assist_answer' ? askSpec(this.sql, task.matter_id, task.target_id, runId) : explanationSpec(this.sql, task.matter_id, task.target_id, runId, allowed)
      case 'A4': return reviewSpec(this.sql, task.matter_id, task.chain_id, runId, sources, this.state.storage.kv)
    }
  }

  captureClassification(taskId: string, matterId: string) {
    this.state.storage.kv.put('classification:' + taskId, classificationGuard(this.sql, matterId))
  }

  private async drive(taskId: string) {
    let issues: string[] = []
    while (!this.closing) {
      const row = this.sql.exec('SELECT * FROM gen_task WHERE task_id=?', taskId).toArray()[0]
      if (!row || !['pending','running','uncertain'].includes(String(row.status))) return
      const task = row as unknown as Task
      const epoch = await openRunEpoch(this.env, task.user_id)
      if (epoch === null || this.stopped) return
      const stillOpen = async () => await openRunEpoch(this.env, task.user_id) === epoch && !this.stopped
      // After eviction a pending replacement must still wait for the prior attempt's seal.
      if (this.sql.exec(`SELECT 1 FROM gen_run WHERE task_id=? AND status <> 'running'
        AND runtime_purged_at IS NULL LIMIT 1`, taskId).toArray().length) {
        await this.cleanup()
        if (this.closing || this.sql.exec(`SELECT 1 FROM gen_run WHERE task_id=? AND status <> 'running'
          AND runtime_purged_at IS NULL LIMIT 1`, taskId).toArray().length) return
      }
      const prior = this.sql.exec("SELECT run_id,started_at FROM gen_run WHERE task_id=? AND status='running'", taskId).toArray()[0]
      if (!prior && !this.scopeCurrent(task)) {
        this.sql.exec("UPDATE gen_task SET status='cancelled', completed_at=?, updated_at=? WHERE task_id=?", Date.now(), Date.now(), taskId)
        return
      }
      const runId = prior ? String(prior.run_id) : uuidv7()
      const batch = task.chain_step === 'A3_2' ? 2 : 1
      const ask = task.purpose === 'assist_answer'
      const refsKey = 'lab:ask-refs:' + task.target_id
      const checkSources = () => sourcesAllowed(this.sql, this.env, task.matter_id, task.user_id, task.target_id).catch(() => false)
      const allowed = task.call_kind !== 'A5' || ask || await checkSources()
      const usesBoard = task.call_kind === 'A3' && Boolean(task.chain_id || !task.target_id) || task.call_kind === 'A4'
      const kv = this.state.storage.kv
      const original = prior ? kv.get<BoardSourceGuard>(boardSourcesKey(runId)) : undefined
      const sources = usesBoard && !prior ? await selectBoardSources(this.sql, this.env, task.matter_id)
        : original ?? emptyBoardSources(task.matter_id)
      if (this.stopped) return
      if (!prior && task.call_kind === 'A2' && this.sql.exec(
        'SELECT 1 FROM evidence_relation WHERE recheck_task_id=? LIMIT 1', taskId).toArray().length) {
        await this.search.recoverRecheckSummaries(task.matter_id, taskId)
        if (!await stillOpen()) return
      }
      const spec = this.prepare(task, runId, batch, allowed, sources)
      const materialGuardKey = 'material-claims:' + runId
      const materialRevisions = spec.kind !== 'A2' ? undefined : prior
        ? kv.get<Record<string, number>>(materialGuardKey) ?? {}
        : Object.fromEntries((spec.state as { claims: { id: string; revision: number }[] }).claims.map(({ id, revision }) => [id, revision]))
      const guardKey = 'classification:' + taskId
      if (spec.kind === 'A1' && !prior && !kv.get(guardKey)) this.captureClassification(taskId, task.matter_id)
      if (!prior && spec.kind === 'A2' && (!spec.manifest.nodes.length || !spec.blocks.some(block => block.text.trim()))) {
        const now = Date.now()
        this.state.storage.transactionSync(() => {
          this.sql.exec("UPDATE gen_task SET status='completed',output_count=0,updated_at=?,completed_at=? WHERE task_id=?", now, now, taskId)
          finishMaterialCheck(this.sql, task.matter_id, taskId, { items: [] }, spec)
          enqueueRemainingMaterials(this.sql, task.matter_id, taskId)
          enqueueMaterialRechecks(this.sql, task.matter_id, now)
        })
        const metrics = (this.env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global', { locationHint: 'apac' })
        this.state.waitUntil(metrics.writeTurnMetric({ metricId: taskId, taskId, matterId: task.matter_id,
          callKind: 'A2', chainStep: task.chain_step ?? undefined, promptVersion: spec.promptVersion,
          errorCode: 'NO_MATERIAL_TEXT', createdAt: now }).catch(() => undefined))
        if (task.chain_step || spec.kind === 'A2') this.wakeReady()
        return
      }
      const mode = this.sql.exec('SELECT model_mode,scenario FROM matter_state WHERE matter_id=?', task.matter_id).one()
      if (mode.model_mode === 'replay' && !spec.effectsFor) {
        // Some tasks do not include personal sources in their prompt. They still cannot
        // claim a recording for a matter that has a changed topic or personal context.
        const personal = this.sql.exec(`SELECT 1 FROM matter_state WHERE matter_id=?1 AND (topic_revision<>1 OR
          EXISTS(SELECT 1 FROM profile_snapshot WHERE matter_id=?1) OR
          EXISTS(SELECT 1 FROM history_reference WHERE matter_id=?1) OR
          EXISTS(SELECT 1 FROM evidence WHERE matter_id=?1 AND is_sample=0))`, task.matter_id).toArray()
        spec.replaySample = personal.length ? 'unmatched' : mode.scenario === 'research' ? 'research' : 'career'
      }
      if (!prior && !spec.replaySample) spec.format = spec.chat ? 'tool' : deepSeekRunFormat(spec.kind, this.env.DEEPSEEK_JSON_KINDS)
      const refs = ask && prior ? this.state.storage.kv.get<string[]>(refsKey) ?? [] : spec.manifest.references
      const askAllowed = async () => routeAskCurrent(this.sql, task.matter_id, task.target_id) &&
        await referencesAllowed(this.sql, this.env, task.matter_id, task.user_id, refs).catch(() => false) &&
        routeAskCurrent(this.sql, task.matter_id, task.target_id)
      const retryIssuesKey = 'retry-issues:' + taskId
      const targetSlot = spec.kind === 'A1' ? (spec.state as { requestedSlot?: string }).requestedSlot : undefined
      const guidance = retryGuidance(spec.kind, issues, targetSlot, spec.chat) || (kv.get<string>(retryIssuesKey) ?? '')
      if (guidance) spec.task += '\n' + guidance
      spec.deadlineAt = task.deadline_at
      spec.modelMatterId = task.matter_id
      spec.recoveryOwner = { userId: task.user_id, epoch }
      const { inputDigest } = await assemblePrompt(spec)
      if (!await stillOpen()) return
      const retired = () => !this.scopeCurrent(task) || task.call_kind === 'A1' && (task.purpose === 'ask_next'
        ? questionRetired(this.sql, task.matter_id, task.target_id)
        : this.sql.exec('SELECT target_id FROM gen_task WHERE task_id=?', taskId).one().target_id === null)
      if (!prior && retired()) {
        this.state.storage.transactionSync(() => {
          this.sql.exec(
            "UPDATE gen_task SET status='cancelled',completed_at=?,updated_at=?,output_count=0 WHERE task_id=?",
            Date.now(), Date.now(), taskId)
          kv.delete(guardKey)
          kv.delete(retryIssuesKey)
          appendMatterEvent(this.sql, task.matter_id, 'patch', { set: projectGeneration(this.sql, task.matter_id) })
        })
        return
      }
      const started = prior ? Number(prior.started_at) : Date.now()
      if (!prior) this.state.storage.transactionSync(() => {
        if (materialRevisions) kv.put(materialGuardKey, materialRevisions)
        if (usesBoard) {
          kv.put(boardSourcesKey(runId), sources)
          rememberBoardSources(kv, taskId, sources)
        }
        this.sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
          VALUES(?,?,?,?,?,?,'running',?)`, runId, taskId, task.attempt_count + 1,
          spec.replaySample ? 'fixed-replay' : 'deepseek-flash', spec.promptVersion, spec.chat ? 'a1-chat.v1' : '1', started)
        this.sql.exec("UPDATE gen_task SET status='running',attempt_count=attempt_count+1,started_at=COALESCE(started_at,?),input_digest=?,updated_at=? WHERE task_id=?",
          started, inputDigest, started, taskId)
        if (ask) {
          if (refs.length) this.state.storage.kv.put(refsKey, [...refs])
          else this.state.storage.kv.delete(refsKey)
          if (task.attempt_count > 0) {
            this.sql.exec("UPDATE message SET text='' WHERE message_id=? AND is_done=0", task.target_id)
            appendMatterEvent(this.sql, task.matter_id, 'message', { message: askMessage(this.sql, task.matter_id, task.target_id) })
          }
        }
        if (task.chain_step) appendMatterEvent(this.sql, task.matter_id, 'patch', { set: projectGeneration(this.sql, task.matter_id) })
        if (task.purpose === 'ask_next' && task.attempt_count > 0) {
          this.sql.exec("UPDATE message SET text='' WHERE message_id=? AND is_done=0", task.target_id)
          questionMessage(this.sql, task.matter_id, task.target_id)
        }
      })
      const run = this.stub(runId)
      const authorized = !ask || await askAllowed()
      if (!await stillOpen()) return
      if (authorized && !prior && Date.now() < task.deadline_at) await run.start(spec)
      let result: RunResult = authorized || prior ? await run.result()
        : { status: 'failed', code: 'RULE_VIOLATION', retryable: false, reserved: false, usage: {} }
      if (result.status === 'running' || result.status === 'done' || (spec.kind === 'A3' && result.status !== 'empty')) {
        await this.readStream(run, task, spec, ask && refs.length === 0, stillOpen)
        result = await run.result()
      }
      if (!await stillOpen() || !this.current(taskId, runId)) return
      if (result.status === 'running') throw Error('stream_interrupted')
      if (spec.chat && result.status === 'done' && !('notes' in result.output)) {
        // An in-flight legacy ask_next receipt may finish after the new schema is deployed.
        result = { status: 'failed', code: 'MODEL_OUTPUT_INVALID', reserved: result.reserved, usage: result.usage }
      }
      const personal = result.personal
      let boardAllowed = !usesBoard || await boardSourcesAllowed(this.sql, this.env, sources)
      if (!await stillOpen() || !this.current(taskId, runId)) return
      boardAllowed = boardAllowed && this.scopeCurrent(task)
      if (boardAllowed && spec.kind === 'A3' && !spec.effectsFor && result.status === 'done') {
        const nodes = (result.output as A3).nodes
        this.state.storage.transactionSync(() => {
          boardAllowed = boardSourcesCurrent(this.sql, sources)
          if (!boardAllowed) return
          for (const node of nodes) commitBoardNode(this.sql, task.matter_id, taskId, spec, node, this.state.storage.kv)
        })
        if (nodeCount(this.sql, taskId) < A3_BATCH[batch].minAccepted) {
          result = { status: 'failed', code: 'MODEL_OUTPUT_INVALID', issues: ['nodes: below_minimum'],
            reserved: result.reserved, usage: result.usage, dropped: result.dropped }
        }
      }
      const outputAllowed = boardAllowed && (!usesBoard || boardSourcesCurrent(this.sql, sources)) &&
        (task.call_kind !== 'A5' || (ask ? await askAllowed() : allowed && await checkSources()))
      if (!await stillOpen() || !this.current(taskId, runId)) return
      if (!outputAllowed) result = { status: 'failed', code: 'RULE_VIOLATION', retryable: false,
        reserved: 'reserved' in result && result.reserved, usage: 'usage' in result ? result.usage : {} }
      const failedIssues = result.status === 'failed' ? result.issues ?? [] : []
      const issueCodes = metricIssueCodes(spec.kind, [...failedIssues, ...(result.dropped ?? [])])
      const done = result.status === 'done'
      const uncertain = result.status === 'uncertain' || result.status === 'empty'
      const code = done ? null : result.status === 'failed' ? result.code :
        Date.now() >= task.deadline_at ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR'
      const attempts = prior ? task.attempt_count : task.attempt_count + 1
      const withdrawn = retired()
      const retry = !withdrawn && !done && code !== 'RATE_LIMITED' && !(result.status === 'failed' && result.retryable === false) && attempts < task.max_attempts && Date.now() < task.deadline_at
      const now = Date.now()
      const accounting: AttemptAccounting = { runId, reserved: 'reserved' in result && result.reserved,
        usage: 'usage' in result ? result.usage : {}, metric: { metricId: runId, taskId, matterId: task.matter_id,
          callKind: spec.kind, promptVersion: spec.promptVersion, modelName: personal || spec.replaySample ? undefined : 'deepseek-flash', errorCode: code ?? undefined,
          issueCodes, totalMs: now - started, createdAt: started } }
      let prefetch: string[] = []
      this.state.storage.transactionSync(() => {
        if (personal) this.sql.exec("UPDATE gen_run SET model_name='personal-api' WHERE run_id=?",runId)
        this.sql.exec('UPDATE gen_run SET status=?,completed_at=?,error_code=? WHERE run_id=?',
          done ? 'completed' : uncertain ? 'uncertain' : 'failed', now, code, runId)
        let outputCount = retry || withdrawn ? 0 : 1
        if (!withdrawn && spec.kind === 'A3') outputCount = nodeCount(this.sql, taskId)
        if (!withdrawn && !retry && spec.kind === 'A2') outputCount = finishMaterialCheck(this.sql, task.matter_id, taskId,
          result.status === 'done' ? result.output as A2 : { items: [] }, spec,
          result.status === 'done' ? result.checkedSearchQuotes : undefined, materialRevisions, done)
        if (!withdrawn && spec.kind === 'A4') outputCount = result.status === 'done'
          ? finishReview(this.sql, task.matter_id, task.chain_id, taskId, result.output as A4, spec.ids?.candidates ?? []) : 0
        this.sql.exec('UPDATE gen_task SET status=?,error_code=?,updated_at=?,completed_at=?,output_count=? WHERE task_id=?',
          withdrawn ? 'cancelled' : retry ? 'pending' : done ? 'completed' : 'failed', code, now, retry ? null : now, outputCount, taskId)
        if (withdrawn && spec.effectsFor) kv.delete('effect-revision:'+taskId)
        if (!withdrawn && spec.effectsFor && !retry) {
          const key='effect-revision:'+taskId
          const count=finishEffects(this.sql,task.matter_id,spec,kv.get<number>(key),result.status==='done' ? result.output as A3 : undefined)
          this.sql.exec('UPDATE gen_task SET output_count=? WHERE task_id=?',count,taskId)
          kv.delete(key)
        }
        if (!withdrawn && !retry && ask) finishAsk(this.sql, task.matter_id, task.target_id, result.status === 'done' ? result.output as A5 : undefined)
        if (!withdrawn && !retry && spec.kind === 'A5' && !ask) finishExplanation(this.sql, task.matter_id, task.target_id, taskId, spec,
          result.status === 'done' ? result.output as A5 : undefined, outputAllowed && code !== 'RULE_VIOLATION')
        if (!retry && spec.kind === 'A1') {
          if (withdrawn) appendMatterEvent(this.sql, task.matter_id, 'patch', { set: projectGeneration(this.sql, task.matter_id) })
          else finishQuestion(this.sql, task.matter_id, taskId, task.target_id, task.purpose,
            result.status === 'done' ? result.output as A1 | A1Chat : undefined, this.state.storage.kv.get<ClassificationGuard>(guardKey),
            result.keepCurrentReason)
          if (!withdrawn && task.purpose === 'ask_next' && result.status === 'done') {
            const guard = kv.get<ClassificationGuard>(guardKey)
            if (guard) prefetch = this.search.remember((result.output as A1Chat).search_queries, guard.topicRevision)
          }
          kv.delete(guardKey)
        }
        if (!withdrawn && spec.kind === 'A2' && !retry) enqueueRemainingMaterials(this.sql, task.matter_id, taskId)
        if (!withdrawn && (spec.kind === 'A1' || spec.kind === 'A2') && !retry) {
          enqueueMaterialRechecks(this.sql, task.matter_id, now, spec.kind === 'A2' && !done ? taskId : undefined)
        }
        if (materialRevisions) kv.delete(materialGuardKey)
        if (task.chain_step || spec.kind === 'A2') {
          const status = !withdrawn && task.chain_step ? boardStatus(this.sql, task.matter_id, task.chain_id) : undefined
          appendMatterEvent(this.sql, task.matter_id, 'patch', { set: { ...projectGeneration(this.sql, task.matter_id), ...(status ? { status } : {}) } })
        }
        const boardTruncated = (spec.kind === 'A3' || spec.kind === 'A4') && failedIssues.includes(TRUNCATED_OUTPUT)
        const nextGuidance = boardTruncated || (retry && spec.kind !== 'A2')
          ? retryGuidance(spec.kind, failedIssues, targetSlot, spec.chat) : ''
        if (nextGuidance) kv.put(retryIssuesKey, nextGuidance)
        else kv.delete(retryIssuesKey)
        if (usesBoard) kv.delete(boardSourcesKey(runId))
        enqueueJob(this.sql, 'purge_run', runId, { accounting }, now)
      })
      if (prefetch.length) this.state.waitUntil(this.search.prefetch(task.matter_id, prefetch).catch(() => undefined))
      await this.cleanup()
      if (!retry) {
        if (task.chain_step || spec.kind === 'A2' || spec.kind === 'A1') this.wakeReady()
        return
      }
      const old = this.sql.exec('SELECT runtime_purged_at FROM gen_run WHERE run_id=?', runId).toArray()[0]
      if (!old?.runtime_purged_at) throw Error('previous_attempt_pending_cleanup')
      issues = failedIssues
    }
  }

  private readonly thinkingListeners = new Set<(event: ThinkingEvent) => void>()

  onThinking(listener: (event: ThinkingEvent) => void) {
    this.thinkingListeners.add(listener)
    return () => { this.thinkingListeners.delete(listener) }
  }

  private publishThinking(event: ThinkingEvent) {
    for (const listener of this.thinkingListeners) listener(event)
  }

  private async readStream(run: DurableObjectStub<PiRunDO>, task: Task, spec: RunSpec, streamAsk: boolean, stillOpen: () => Promise<boolean>) {
    const reader = (await run.stream(0,Boolean(spec.chat))).getReader()
    const display = new ThinkingDisplay()
    let thinkingOffset = 0
    let firstThinking: number | undefined
    const publish = (chunk: string) => {
      if (!chunk) return
      this.publishThinking({type:'thinking',message:task.target_id,offset:thinkingOffset,chunk})
      thinkingOffset += chunk.length
    }
    const decoder = new TextDecoder()
    let buffer = ''
    let offset = 0
    try {
      while (!this.closing) {
        const part = await reader.read()
        if (part.done) {
          if (this.scopeCurrent(task) && this.current(task.task_id,spec.runId)) publish(display.finish())
          return
        }
        buffer += decoder.decode(part.value, { stream: true })
        let boundary: number
        while ((boundary = buffer.indexOf('\n')) >= 0) {
          const frame = JSON.parse(buffer.slice(0,boundary)) as {event:StreamEvent} | {thinking:string}
          buffer = buffer.slice(boundary+1)
          if (!this.scopeCurrent(task)) continue
          if ('thinking' in frame) {
            if (spec.chat && this.current(task.task_id,spec.runId)) {
              firstThinking ??= Date.now()
              publish(display.push(frame.thinking))
            }
            continue
          }
          const { event } = frame
          if (!await stillOpen() || !this.current(task.task_id, spec.runId)) return
          if (spec.kind === 'A3' && !spec.effectsFor && event.type === 'element' && event.path === 'nodes') {
            if (spec.boardSources && !await boardSourcesAllowed(this.sql, this.env, spec.boardSources)) return
            if (!await stillOpen()) return
            this.state.storage.transactionSync(() => {
              if (this.scopeCurrent(task) && this.current(task.task_id, spec.runId) && (!spec.boardSources || boardSourcesCurrent(this.sql, spec.boardSources)))
                commitBoardNode(this.sql, task.matter_id, task.task_id, spec, event.value, this.state.storage.kv)
            })
          }
          // A1 questions are published by finishQuestion after validation and ledger updates.
          if (event.type === 'string_delta' && streamAsk) {
            this.state.storage.transactionSync(() => askDelta(this.sql, task.matter_id, task.target_id, event.delta, offset))
            offset += event.delta.length
          }
        }
      }
    } finally {
      if (firstThinking !== undefined) this.publishThinking({type:'thinking',message:task.target_id,done:true,ms:Date.now()-firstThinking})
      await reader.cancel()
    }
  }
}
