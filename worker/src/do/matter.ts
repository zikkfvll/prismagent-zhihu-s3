import { queueEffects } from '../modules/b5/assist-effects'
import { inspectTarget, platformProof, restoreTarget, type RestoreStage, markEarly } from '../ops/preview-pitr'
import { previewPitrEnabled, recoveryEnabled, openRecoveryEpoch, openRunEpoch, recoveryMetrics, recoveryUnavailable } from '../ops/recovery-access'
import type { VisitorDO } from './visitor'
import { destructiveCommand, type CleanupStamp } from '../modules/b1/lifecycle/recovery-queue'
import { localRecoveryProof } from '../ops/local-recovery'
import { boardRunAllowed } from '../modules/b3/board-sources'
import { handleReferenceCommand } from '../modules/b6/references'
import { readComparisonTarget } from '../modules/b6/comparison'
import { historyFreeze } from '../modules/b6/versions'
import { archiveExplanation } from '../modules/b6/archive'
import { profileAnswerSource } from '../modules/b7/profiles'
import { installSelectedProfiles, type SelectedProfile } from '../modules/b7/selection'
import { detachProfile, carryToExplore } from '../modules/b2/context-return'
import { deliverClaimTitle, editClaim, reframeTopic, repairOldClaim } from '../modules/b2/edit-claim'
import { askSlot, retractAnswer } from '../modules/b2/targeted-question'
import { assistLab, routeAskCurrent } from '../modules/b5/assistant'
import { carryFromBoard } from '../modules/b5/carry'
import { addVariable, removeVariable, resetLab, editReason, linkReason } from '../modules/b5/controls'
import { referenceMissing, requestedLabReferences } from '../modules/b5/reference-conditions'
import { referencesAllowed, saveScenario, sourcesAllowed } from '../modules/b5/scenario'
import { setLabValue } from '../modules/b5/values'
import { configureLab } from '../modules/b5/configuration'
import { changeEffect, editCondition, routeCommand } from '../modules/b5/ledger-command'
import { correctFact, undoFact } from '../modules/b5/facts'
import { resolvePendingChange } from '../modules/b2/pending-change'
import { assistFact, continueChat, recordAnswer, undoAnswer } from '../modules/b2/answers'
import { boardAction } from '../modules/b3/board-actions'
import { flushBoardRevocations, revokeBoardReference } from '../modules/b3/board-reference'
import { startBoard } from '../modules/b3/board'
import { enqueueMaterialRechecks } from '../modules/b4/material-check'
import { pasteMaterial, readPastedLink } from '../modules/b4/material-command'
import { enqueueQuestion, MatterRuns } from '../ai/matter-runs'
import { DurableObject } from 'cloudflare:workers'
import { ApiError, apiErrorFrom } from '../lib/errors'
import type { Env } from '../env'
import { ensureSchema, type SqlExecutor } from '../store/schema'
import { projectMatter } from '../modules/b1/core/projection'
import { appendGoneEvent, appendMatterEvent, matterSse, resetMatterEvents } from '../modules/b1/core/events'
import {
  eventPatch, executeIdempotent, parseCommandRequest, requestDigest,
  type CommandContext, type CommandResult,
} from '../modules/b1/core/command'
import { runRegisteredMatterCommand } from '../modules/b1/core/registry'
import { exportMatter } from '../modules/b1/lifecycle/export'

function ok(data: unknown, traceId: string): Response {
  return Response.json({ ok: true, data, traceId }, { headers: { 'cache-control': 'no-store' } })
}

function failure(error: unknown, traceId: string): Response {
  const api = apiErrorFrom(error)
  return Response.json({ ok: false, error: { code: api.code, message: api.message, ...(api.details ? { details: api.details } : {}) }, traceId },
    { status: api.status, headers: { 'cache-control': 'no-store' } })
}

export class MatterDO extends DurableObject<Env> {
  private runs = new MatterRuns(this.ctx, this.env)
  private ready = false
  private activeRequests = 0
  private terminalSeq?: number

  private owner() {
    const sql = this.ctx.storage.sql
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name='matter_state'").toArray()[0]) return null
    const row = sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?', this.ctx.id.name!).toArray()[0]
    return row ? String(row.user_id) : null
  }

  async earlyPreviewPoint(userId: string, generation: number) {
    if (!previewPitrEnabled(this.env)) return null
    return this.ctx.blockConcurrencyWhile(async () => {
      const state = await recoveryMetrics(this.env).visitorRecoveryState(userId)
      if (state.status !== 'open' || state.generation !== generation || state.operation?.pending || this.owner() !== userId) return null
      return markEarly(this.ctx, generation)
    })
  }

  async inspectPreviewPoint(userId: string, lock: string) {
    if (!previewPitrEnabled(this.env)) return 'unknown'
    return this.ctx.blockConcurrencyWhile(async () => {
      const target = await recoveryMetrics(this.env).previewTarget(userId, lock, this.ctx.id.toString())
      return target ? inspectTarget(this.ctx, target) : 'unknown'
    })
  }

  async restorePreviewPoint(userId: string, lock: string, stage: RestoreStage) {
    if (!previewPitrEnabled(this.env) || (stage !== 'early' && stage !== 'clean')) return false
    return restoreTarget(this.ctx, stage, () => recoveryMetrics(this.env).previewTarget(userId, lock, this.ctx.id.toString(), stage))
  }

  async localRecoveryPoint(userId: string, lockId: string, capture: boolean) {
    if (!recoveryEnabled(this.env) || !await recoveryMetrics(this.env).localRecoveryPhase(userId, lockId, capture) ||
      this.activeRequests || this.reading || this.runs.busy || this.owner() !== userId) return null
    const pending = this.ctx.storage.sql.exec(`SELECT 1 FROM cross_store_job WHERE status<>'done'
      UNION ALL SELECT 1 FROM gen_task WHERE status IN ('pending','running','uncertain')
      UNION ALL SELECT 1 FROM gen_run WHERE runtime_purged_at IS NULL LIMIT 1`).toArray()[0]
    if (pending || this.runs.stopped) return null
    return (previewPitrEnabled(this.env) ? this.ctx.blockConcurrencyWhile(() => platformProof(this.ctx, lockId, capture)) :
      localRecoveryProof(this.ctx.storage, this.ctx.id.toString(), lockId, capture))
  }

  private sql(): SqlExecutor {
    if (!this.ready) {
      ensureSchema(this.ctx.storage.sql, Date.now(), (work) => this.ctx.storage.transactionSync(work))
      const sql = this.ctx.storage.sql, matterId = this.ctx.id.name!
      this.ctx.storage.transactionSync(() => {
        repairOldClaim(sql, matterId)
        enqueueMaterialRechecks(sql, matterId)
      })
      if (sql.exec(`SELECT 1 FROM evidence_relation r JOIN gen_task t ON t.task_id=r.recheck_task_id
        WHERE t.status IN ('pending','running','uncertain') LIMIT 1`).toArray().length) {
        this.ctx.waitUntil(this.runs.arm(Date.now() + 1000))
      }
      this.ready = true
      const mirror = this.ctx.storage.sql.exec("SELECT next_attempt_at FROM cross_store_job WHERE kind='mirror_matter' AND status='pending'").toArray()[0]
      if (mirror) this.ctx.waitUntil(this.runs.arm(Math.max(Date.now() + 1, Number(mirror.next_attempt_at))))
    }
    return this.ctx.storage.sql
  }

  async fetch(request: Request): Promise<Response> {
    const traceId = request.headers.get('x-trace-id') ?? crypto.randomUUID()
    this.activeRequests++
    try {
      const url = new URL(request.url)
      if (url.pathname === '/initialize') return await this.initialize(request, traceId)
      const owner = this.owner()
      if (!owner && url.pathname === '/alarm') return await this.schedule(request, traceId)
      if (!owner) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      const epoch = await openRecoveryEpoch(this.env, owner)
      if (epoch === null) throw recoveryUnavailable()
      if (url.pathname === '/events') return this.events(request, owner, epoch)
      if (url.pathname === '/command') return await this.command(request, traceId)
      if (url.pathname === '/alarm') return this.schedule(request, traceId)
      if (url.pathname === '/history-freeze') return ok(await historyFreeze(this.ctx, this.sql(), await request.json()), traceId)
      if (url.pathname === '/archive-explanation') return ok(archiveExplanation(this.sql(), await request.json()), traceId)
      if (url.pathname === '/commit') return this.commitState(traceId)
      if (url.pathname === '/export') return ok({ matterId: this.ctx.id.name ?? '', data: exportMatter(this.sql(), this.ctx.id.name ?? '') }, traceId)
      if (url.pathname === '/gone') return this.gone(traceId)
      if (url.pathname === '/save-state') return await this.saveState(request, traceId)
      if (url.pathname === '/revoke-reference') return await this.revokeReference(request, traceId)
      if (url.pathname === '/purge') return await this.purge(traceId)
      return failure(new ApiError(404, 'NOT_FOUND', '找不到事项接口。'), traceId)
    } catch (error) {
      return failure(error, traceId)
    } finally {
      this.activeRequests--
    }
  }

  private gone(traceId: string): Response {
    this.runs.stop()
    const matterId = this.ctx.id.name ?? ''
    this.terminalSeq = this.ctx.storage.transactionSync(() => appendGoneEvent(this.sql(), matterId))
    return ok({ gone: true }, traceId)
  }

  private async saveState(request: Request, traceId: string): Promise<Response> {
    const body = await request.json() as { isSaved?: unknown; saveStateSeq?: unknown }
    const matterId = this.ctx.id.name ?? ''
    const isSaved = body.isSaved === true
    const saveStateSeq = Number(body.saveStateSeq ?? 0)
    if (!Number.isSafeInteger(saveStateSeq) || saveStateSeq < 0) throw new ApiError(400, 'INVALID_ARGUMENT', 'saveStateSeq 无效。')
    const sql = this.sql()
    const result = this.ctx.storage.transactionSync(() => {
      const state = sql.exec('SELECT save_state_seq FROM matter_state WHERE matter_id = ?', matterId).toArray()[0]
      if (!state) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      if (saveStateSeq <= Number(state.save_state_seq)) return { accepted: false, seq: Number(state.save_state_seq) }
      sql.exec('UPDATE matter_state SET is_saved = ?, save_state_seq = ?, updated_at = ? WHERE matter_id = ?',
        isSaved ? 1 : 0, saveStateSeq, Date.now(), matterId)
      const patch = eventPatch({ draft: !isSaved })
      appendMatterEvent(sql, matterId, patch.type, patch.payload, Date.now())
      return { accepted: true, seq: saveStateSeq }
    })
    return ok(result, traceId)
  }

  private async revokeReference(request: Request, traceId: string): Promise<Response> {
    const body = await request.json() as { referenceId?: unknown; versionId?: unknown }
    const matterId = this.ctx.id.name ?? ''
    const sql = this.sql()
    // The grant RPC can still be returning when deletion or withdrawal reaches this object.
    // Remember the target even when its local reference has not been installed yet.
    const withdrawn = body.referenceId || body.versionId
    if (typeof withdrawn === 'string' && withdrawn) this.ctx.storage.kv.put('revoked-history:' + withdrawn, true)
    let referenceIds: string[] = []
    if (typeof body.referenceId === 'string' && body.referenceId) referenceIds = [body.referenceId]
    else if (typeof body.versionId === 'string' && body.versionId) {
      referenceIds = sql.exec("SELECT reference_id FROM history_reference WHERE matter_id = ? AND version_id = ? AND status = 'active'",
        matterId, body.versionId).toArray().map((row) => String(row.reference_id))
    }
    if (referenceIds.length === 0) return ok({ revoked: false, missing: true }, traceId)
    const result = this.ctx.storage.transactionSync(() => {
      let revoked = 0
      for (const referenceId of referenceIds) {
        if (revokeBoardReference(sql, matterId, referenceId, this.ctx.storage.kv, Date.now())) revoked++
      }
      if (revoked > 0) {
        sql.exec(`UPDATE matter_state SET lab_ready=0 WHERE matter_id=? AND
          (SELECT COUNT(*) FROM lab_route WHERE matter_id=?)<2`, matterId, matterId)
        enqueueMaterialRechecks(sql, matterId)
        const snapshot = projectMatter(sql, matterId, 1)
        resetMatterEvents(sql, matterId, snapshot)
      }
      return { revoked: revoked > 0, count: revoked }
    })
    return ok(result, traceId)
  }

  private async purge(traceId: string): Promise<Response> {
    this.runs.stop()
    const matterId = this.ctx.id.name ?? ''
    const sql = this.sql()
    // T04b 删除事项前先清空所有 PiRunDO，不能把模型会话/历史留在临时对象里。
    const runs = sql.exec(`SELECT r.run_id FROM gen_run r
      JOIN gen_task t ON t.task_id = r.task_id WHERE t.matter_id = ?`, matterId).toArray()
    for (const row of runs) {
      const runId = String(row.run_id)
      const response = await this.env.PI_RUNS.get(this.env.PI_RUNS.idFromName(runId))
        .fetch(new Request('https://pi-run/purge', { method: 'POST' }))
      if (!response.ok && response.status !== 404) throw new Error(`Pi 运行记录清理失败：${response.status}`)
    }
    this.ctx.storage.transactionSync(() => {
      const state = this.ctx.storage.sql.exec('SELECT seq_high FROM matter_state WHERE matter_id = ?', matterId).toArray()[0]
      if (state) this.terminalSeq = appendGoneEvent(this.ctx.storage.sql, matterId)
    })
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.ready = false
    return ok({ purged: true }, traceId)
  }

  /** T04b 查询端口：目录按此列修正草稿期限。 */
  private commitState(traceId: string): Response {
    const row = this.sql().exec('SELECT last_user_commit_at FROM matter_state WHERE matter_id = ?', this.ctx.id.name ?? '').toArray()[0]
    if (!row) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    return ok({ lastUserCommitAt: row.last_user_commit_at === null ? null : Number(row.last_user_commit_at) }, traceId)
  }

  /** T04a 的统一调度入口：T04b/T07 只调用这一处，MatterDO 始终只有一个 alarm。 */
  async schedule(request: Request, traceId: string): Promise<Response> {
    const body = await request.json() as { at?: unknown }
    const at = Number(body.at)
    if (!Number.isFinite(at)) throw new ApiError(400, 'INVALID_ARGUMENT', 'at 必须是毫秒时间戳。')
    const desired = Math.max(Date.now() + 1, at)
    const current = await this.ctx.storage.getAlarm()
    // 唯一 alarm 与所有待办共享，只能取最早时间，不能被较晚的期限覆盖。
    if (current === null || desired < current) await this.ctx.storage.setAlarm(desired)
    const effective = current === null ? desired : Math.min(current, desired)
    return ok({ at: effective }, traceId)
  }

  async alarm(): Promise<void> {
    this.activeRequests++
    try { await this.runAlarm() } finally { this.activeRequests-- }
  }

  private async runAlarm() {
    const owner = this.owner()
    if (!owner) return
    if (await openRecoveryEpoch(this.env, owner) === null) {
      await this.runs.arm(Date.now() + 60_000)
      return
    }
    const sql = this.sql()
    if (this.runs.stopped) return
    const matterId = this.ctx.id.name!
    await deliverClaimTitle(sql, this.env, matterId, true)
    await flushBoardRevocations(sql, this.env, matterId, true)
    await this.drainReads(matterId)
    await this.runs.resume()
    if (this.runs.stopped) return
    if (!sql.exec("SELECT name FROM sqlite_master WHERE name='matter_state'").toArray().length) return
    const due = sql.exec(`SELECT MIN(at) AS at FROM (
      SELECT next_attempt_at AS at FROM cross_store_job WHERE status = 'pending'
      UNION ALL
      SELECT CASE WHEN call_kind IN ('A3','A4') THEN MIN(deadline_at, ?) ELSE deadline_at END AS at FROM gen_task
        WHERE status IN ('pending','running','uncertain') AND deadline_at IS NOT NULL
    )`, Date.now() + 10_000).one()
    if (due.at !== null && due.at !== undefined) {
      await this.runs.arm(Math.max(Date.now() + 1, Number(due.at)))
    }
  }

  private async initialize(request: Request, traceId: string): Promise<Response> {
    const body = await request.json() as Record<string, unknown>
    const matterId = String(body.matterId ?? '')
    const userId = String(body.userId ?? '')
    if (await openRunEpoch(this.env, userId) === null) throw recoveryUnavailable()
    const visitor = (this.env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
    if (!await visitor.initializationAllowed(matterId) || this.runs.stopped) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    const sql = this.sql()
    const topic = String(body.topic ?? '')
    const scenario = String(body.scenario ?? 'career')
    const entry = String(body.entry ?? 'explore')
    const expiresAt = body.expiresAt === null || body.expiresAt === undefined ? null : Number(body.expiresAt)
    if (!matterId || !userId || !topic) throw new ApiError(400, 'INVALID_ARGUMENT', '初始化事项缺少参数。')
    const now = Date.now()
    let taskId: string | undefined
    const seq = this.ctx.storage.transactionSync(() => {
      const exists = sql.exec('SELECT matter_id FROM matter_state WHERE matter_id = ?', matterId).toArray().length > 0
      if (exists) return 1 // Original creation snapshot; later projections may already have advanced.
      sql.exec(`INSERT INTO matter_state
        (matter_id, user_id, topic, original_topic, topic_revision, scenario, is_saved, model_mode, seq_high,
         event_floor_seq, turn_allowance, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, 0, ?, 0, 0, 20, ?, ?)`,
      matterId, userId, topic, topic, scenario, body.modelMode ?? 'live', now, now)
      const messageId = crypto.randomUUID()
      sql.exec(`INSERT INTO message (message_id, matter_id, role, kind, text, is_done, place, slot, created_at, updated_at)
        VALUES (?, ?, 'user', 'answer', ?, 1, 'chat', 'topic', ?, ?)`, messageId, matterId, topic, now, now)
      sql.exec(`INSERT INTO checklist_item (matter_id, slot, value_text, status, origin, source_message_id, updated_at)
        VALUES (?, 'topic', ?, 'confirmed', 'start', ?, ?)`, matterId, topic, messageId, now)
      installSelectedProfiles(sql, matterId, (body.profiles ?? []) as SelectedProfile[], now)
      sql.exec('INSERT INTO strata_progress (matter_id, is_started, updated_at) VALUES (?, 0, ?)', matterId, now)
      taskId = enqueueQuestion(sql, matterId, userId, entry === 'lab' ? 'start_candidates' : 'ask_next',
        typeof body.requestId === 'string' ? body.requestId : null, now, messageId)
      const snapshot = projectMatter(sql, matterId, 1)
      return appendMatterEvent(sql, matterId, 'snapshot', { matter: snapshot }, now)
    })
    if (!taskId) taskId = sql.exec('SELECT task_id FROM gen_task WHERE matter_id=? ORDER BY created_at LIMIT 1', matterId).toArray()[0]?.task_id as string | undefined
    if (taskId) {
      await this.runs.arm(now + 1000)
      this.runs.wake(taskId)
    }
    return ok({ seq, created: matterId, expiresAt, taskId }, traceId)
  }

  private events(request: Request, owner: string, epoch: number): Response {
    const sql = this.sql()
    const url = new URL(request.url)
    const raw = url.searchParams.get('since') ?? request.headers.get('last-event-id')
    const since = raw === null || raw === '' ? undefined : Number(raw)
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new ApiError(400, 'INVALID_ARGUMENT', 'since 必须是非负整数。')
    return matterSse(sql, String(new URL(request.url).searchParams.get('matterId') ?? ''), since, { signal: request.signal, onThinking: listener=>this.runs.onThinking(listener), terminalSeq: () => this.terminalSeq, allowed: async () => await openRecoveryEpoch(this.env, owner) === epoch })
  }

  async boardAllowed(runId: string, digest: string) {
    if (this.runs.stopped) return false
    return boardRunAllowed(this.sql(), this.ctx.storage.kv, this.env, this.ctx.id.name!, runId, digest)
  }

  async comparisonTarget(userId: string) {
    if (await openRecoveryEpoch(this.env, userId) === null) throw recoveryUnavailable()
    return readComparisonTarget(this.sql(), this.ctx.id.name!, userId)
  }

  async profileAnswerSource(userId: string, matterId: string, slot: string) {
    if (await openRecoveryEpoch(this.env, userId) === null) throw recoveryUnavailable()
    return profileAnswerSource(this.sql(), userId, matterId, slot)
  }

  async explanationAllowed(runId: string, digest: string, snapshotId: string) {
    if (this.runs.stopped) return false
    const sql = this.sql(), matterId = this.ctx.id.name!
    const task = sql.exec(`SELECT t.user_id FROM gen_task t JOIN gen_run r USING(task_id)
      JOIN scenario_snapshot s ON s.snapshot_id=t.target_id AND s.explanation_task_id=t.task_id AND s.matter_id=t.matter_id
      WHERE t.matter_id=? AND s.snapshot_id=? AND t.purpose='scenario_explain' AND s.explanation_status='pending'
      AND r.run_id=? AND r.status='running' AND t.status='running' AND r.attempt=t.attempt_count AND t.input_digest=? AND t.deadline_at>?`,
      matterId, snapshotId, runId, digest, Date.now()).toArray()[0]
    return !!task && sourcesAllowed(sql, this.env, matterId, String(task.user_id), snapshotId)
  }

  async askAllowed(runId: string, digest: string, target: string) {
    if (this.runs.stopped) return false
    const sql = this.sql(), matterId = this.ctx.id.name!
    const task = sql.exec(`SELECT t.user_id FROM gen_task t JOIN gen_run r USING(task_id)
      JOIN message m ON m.task_id=t.task_id AND m.message_id=t.target_id AND m.matter_id=t.matter_id
      WHERE t.matter_id=? AND t.target_id=? AND t.purpose='assist_answer' AND m.is_done=0
      AND r.run_id=? AND r.status='running' AND t.status='running' AND r.attempt=t.attempt_count AND t.input_digest=? AND t.deadline_at>?`,
      matterId,target,runId,digest,Date.now()).toArray()[0]
    return !!task && routeAskCurrent(sql, matterId, target) &&
      await referencesAllowed(sql, this.env, matterId, String(task.user_id),
        this.ctx.storage.kv.get<string[]>('lab:ask-refs:' + target) ?? []) &&
      routeAskCurrent(sql, matterId, target)
  }

  private async command(request: Request, traceId: string): Promise<Response> {
    const sql = this.sql()
    const body = await request.json() as Record<string, unknown>
    const requestEnvelope = parseCommandRequest({
      requestId: body.requestId,
      expectedRevision: body.expectedRevision,
      matterId: body.matterId,
      command: body.command,
    })
    const matterId = String(body.matterId ?? '')
    const userId = String(body.userId ?? '')
    const expiresAt = body.expiresAt === null || body.expiresAt === undefined ? null : Number(body.expiresAt)
    // 摘要计算有 await；期限复核必须放到同一个同步事务内，检查与首次写入之间不能再有 await。
    const digest = await requestDigest(requestEnvelope, { user: userId })
    // A committed follow-up must be recoverable even if the instance exits before wake().
    const command = requestEnvelope.command
    if (destructiveCommand(command)) {
      const stamp = body.cleanup as CleanupStamp | undefined
      const state = await recoveryMetrics(this.env).visitorRecoveryState(userId)
      if (!stamp || state.status !== 'open' || !state.operation?.pending || state.operation.id !== stamp.id ||
        state.generation !== stamp.generation) throw recoveryUnavailable()
    }
    if (['reference', 'useReference', 'revoke'].includes(command.type)) {
      const result = await handleReferenceCommand(this.ctx, this.env, sql, userId, matterId, requestEnvelope, digest, expiresAt,
        async referenceId => {
          await this.revokeReference(new Request('https://matter/revoke-reference', {
            method: 'POST', body: JSON.stringify({ referenceId }),
          }), traceId)
        })
      return ok(result, traceId)
    }
    let baseAllowed = true
    if (command.type === 'labSaveScenario' && typeof command.base === 'string') {
      // A replay is served inside executeIdempotent, even after the source was withdrawn.
      const replay = sql.exec('SELECT 1 FROM idempotency_record WHERE scope_id=? AND user_id=? AND request_id=? AND expires_at>=?',
        matterId, userId, requestEnvelope.requestId, Date.now()).toArray().length > 0
      baseAllowed = !replay && await sourcesAllowed(sql, this.env, matterId, userId, command.base)
    }
    const refs = requestedLabReferences(sql, matterId, command)
    const grantsValid = !refs.length || await referencesAllowed(sql, this.env, matterId, userId, refs)
    const classify = command.type === 'assist' && command.mode === 'fact'
    const revisesClaims = ['clue', 'route', 'reason', 'configure', 'labCarry', 'resolvePendingChange', 'correct', 'undo', 'undoAnswer'].includes(command.type)
    if (revisesClaims || classify || command.type === 'assist' && (command.mode === 'ask' || command.mode === 'effects') || ['editClaim', 'answer', 'continueChat', 'askSlot', 'retractAnswer', 'detachProfile', 'board', 'material', 'clue', 'carryToExplore', 'labSaveScenario'].includes(command.type)) await this.runs.arm(Date.now() + 1000)
    const outcome = this.ctx.storage.transactionSync(() => {
      const now = Date.now()
      const state = sql.exec('SELECT * FROM matter_state WHERE matter_id = ?', matterId).toArray()[0]
      if (this.runs.stopped || !state || String(state.user_id) !== userId) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      if (expiresAt !== null && now >= expiresAt) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      return executeIdempotent({
        sql, userId, scopeId: matterId, now, request: requestEnvelope, digest, matterId, expiresAt,
      }, (context) => {
        if (!grantsValid || requestedLabReferences(sql, matterId, command).some(id => !refs.includes(id))) return referenceMissing()
        const result = command.type === 'labSaveScenario' ? saveScenario(context, baseAllowed) : this.runMatterCommand(context)
        if (revisesClaims && !(command.type === 'route' && 'targets' in command) || command.type === 'board') enqueueMaterialRechecks(sql, matterId, now)
        if ((classify || command.type === 'answer' && !command.skip) && typeof result.data.taskId === 'string') {
          this.runs.captureClassification(result.data.taskId, matterId)
        }
        return result
      })
    })
    if (['detachProfile','retractAnswer'].includes(command.type) || command.type === 'editClaim' && command.changeType === 'decision') this.runs.forgetSearches(command.type === 'editClaim')
    if (typeof outcome.data.taskId === 'string') this.runs.wake(outcome.data.taskId)
    if (command.type === 'board') this.ctx.waitUntil(this.runs.resume())
    if (command.type === 'editClaim') await deliverClaimTitle(sql, this.env, matterId)
    if (command.type === 'material') this.queueReads(matterId)
    if (command.type === 'clue' && command.op === 'remove') await flushBoardRevocations(sql, this.env, matterId)
    return ok(outcome.data, traceId)
  }

  private reading?: Promise<void>

  private queueReads(matterId: string) {
    this.ctx.waitUntil(this.drainReads(matterId).catch(() => this.runs.arm(Date.now() + 1000)))
  }

  private drainReads(matterId: string) {
    if (!this.reading) this.reading = this.readPages(matterId).finally(() => { this.reading = undefined })
    return this.reading
  }

  private async readPages(matterId: string) {
    const sql = this.sql()
    const pending = sql.exec(`SELECT e.evidence_id,e.source_id,s.url FROM evidence e JOIN material_source s
      ON s.source_id=e.source_id AND s.matter_id=e.matter_id WHERE e.matter_id=? AND e.source_message_id IS NOT NULL
      AND s.url IS NOT NULL AND s.fetch_status='not_fetched' ORDER BY e.created_at LIMIT 6`, matterId).toArray()
    if (!pending.length || this.runs.stopped) return
    const network = this.env.ZHIHU_MODE === 'live' &&
      sql.exec('SELECT model_mode FROM matter_state WHERE matter_id=?', matterId).toArray()[0]?.model_mode === 'live'
    const localPage = async () => new Response(null, { status: 404 })
    for (const row of pending) {
      if (this.runs.stopped) return
      await readPastedLink(sql, matterId, { evidenceId: String(row.evidence_id), sourceId: String(row.source_id),
        url: String(row.url), text: '' }, network ? fetch : localPage,
        () => this.runs.materialAccess(matterId, network), work => this.ctx.storage.transactionSync(work))
    }
    if (pending.length === 6) await this.runs.arm(Date.now() + 1000)
  }

  private runMatterCommand(context: CommandContext): CommandResult {
    const { command } = context
    const registered = runRegisteredMatterCommand(command.type, context)
    if (registered) return registered
    switch (command.type) {
      case 'detachProfile': return detachProfile(context)
      case 'carryToExplore': return carryToExplore(context)
      case 'assist':
        if (command.mode === 'fact') return assistFact(context)
        if (command.mode === 'effects') return queueEffects(context,this.ctx.storage.kv)
        return assistLab(context)
      case 'labCarry': return carryFromBoard(context, this.ctx.storage.kv)
      case 'labAdd': return addVariable(context)
      case 'labRemove': return removeVariable(context)
      case 'labReset': return resetLab(context)
      case 'reason': return editReason(context)
      case 'linkReason': return linkReason(context)
      case 'board': return startBoard(context, this.ctx.storage.kv)
      case 'clue': case 'geoBegin': case 'geoVisit': case 'geoAnnotate': return boardAction(context, this.ctx.storage.kv)
      case 'material': return pasteMaterial(context)
      case 'resolvePendingChange': return resolvePendingChange(context)
      case 'setup': case 'configure': case 'labRoutes': return configureLab(context, this.ctx.storage.kv)
      case 'route': return routeCommand(context)
      case 'condition': return editCondition(context)
      case 'conditionEffect': return changeEffect(context)
      case 'labValue': return setLabValue(context)
      case 'correct': return correctFact(context)
      case 'undo': return undoFact(context)
      case 'askSlot': return askSlot(context)
      case 'retractAnswer': return retractAnswer(context)
      case 'answer': return recordAnswer(context)
      case 'undoAnswer': return undoAnswer(context)
      case 'continueChat': return continueChat(context)
      case 'editClaim': return editClaim(context)
      case 'reframeTopic': return reframeTopic(context)
      default:
        throw new ApiError(400, 'INVALID_ARGUMENT', '这条命令尚未实现。', { reason: 'unknown_command' })
    }
  }
}
