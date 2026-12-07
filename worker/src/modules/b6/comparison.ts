import { bool, compile, lit, nullable, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema'
import type { A6 } from '@prism/shared'
import {
  changes,
  comparisonSignature,
  draftJudgment,
  scenarioGuides,
  UUID_V7_PATTERN,
  type Judgment,
  type Matter,
  type JudgmentDiff,
} from '@prism/shared/domain'
import { changeTypes, type ChangeType } from '@prism/shared/domain/types'
import { sha256Hex } from '../../lib/json'
import { assemblePrompt } from '../../ai/assemble'
import { settleCommittedAttempt } from '../../ai/accounting'
import type { ComparisonGrant, RunCode, RunResult, RunSpec } from '../../ai/attempt'
import { CALL_POLICY, deepSeekRunFormat } from '../../ai/config'
import { A6_INSTRUCTIONS, A6_VERSION } from '../../ai/prompts/a6'
import type { MatterDO } from '../../do/matter'
import type { MetricsDO } from '../../do/metrics'
import type { PiRunDO } from '../../do/pi-run'
import { openRunEpoch, recoveryUnavailable } from '../../ops/recovery-access'
import type { Env } from '../../env'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { requestDigest } from '../b1/core/command'
import { projectMatter } from '../b1/core/projection'
import { flushReferenceRevocations } from '../b1/lifecycle/revoke-reference'
import type { SourceGrant } from '../b5/scenario'
import { readGrants, grantsCurrent } from './judgment-snapshot'
import { scopeNotes } from './references'

const id = str({ minLength: 1 })
const targetFields = { target: id, matterId: nullable(id) }
const signature = str({ pattern: '^[0-9a-f]{64}$' })
const schema = compile(obj({
  requestId: str({ pattern: UUID_V7_PATTERN }),
  command: union([
    obj({ ...targetFields, type: lit('explainChanges'), authorized: bool(), signature: opt(signature) }),
    obj({ ...targetFields, type: lit('readChangeConfirmations'), signature }),
    obj({ ...targetFields, type: lit('confirmChange'), signature, diffId: id, classification: oneOf(changeTypes) }),
  ]),
}))
const policy = CALL_POLICY.A6
const scope = { reasons: true, conditions: true }
const replay = () => ({ suggestions: [], notice: '解释已生成过，重新授权可再看一次' })
const missing = () => new ApiError(404, 'NOT_FOUND', '对照记录不存在。')
const denied = () => new ApiError(422, 'RULE_VIOLATION', '需要对此记录单独授权。', { reason: 'not_authorized' })
const stale = () => new ApiError(409, 'REVISION_CONFLICT', '对照内容已变化，请查看最新差异。')
const getRun = (env: Env, id: string) => (env.PI_RUNS as DurableObjectNamespace<PiRunDO>).getByName(id)

function versionRow(sql: SqlExecutor, userId: string, id: string) {
  return sql
    .exec(
      `SELECT j.matter_id,j.version_id,j.judgment_id,j.saved_at,j.snapshot_json FROM judgment_version j
    JOIN matter m ON m.matter_id=j.matter_id AND m.user_id=j.user_id JOIN visitor v ON v.user_id=j.user_id
    WHERE j.version_id=? AND j.user_id=? AND v.deleting_at IS NULL AND m.deleted_at IS NULL`,
      id,
      userId,
    )
    .toArray()[0]
}

function assertVisible(sql: SqlExecutor, grant: ComparisonGrant) {
  if (!versionRow(sql, grant.userId, grant.versionId)) throw missing()
  if (grant.targetKind === 'version') {
    if (!versionRow(sql, grant.userId, grant.targetId)) throw missing()
  } else if (
    !sql
      .exec(
        `SELECT 1 FROM matter WHERE matter_id=? AND user_id=? AND deleted_at IS NULL
    AND (is_saved=1 OR expires_at>?)`,
        grant.targetId,
        grant.userId,
        Date.now(),
      )
      .toArray()[0]
  )
    throw missing()
}

interface DraftComparison {
  judgment: Judgment
  grants: SourceGrant[]
}

export function readComparisonTarget(sql: SqlExecutor, matterId: string, userId: string): DraftComparison | null {
  if (!sql.exec('SELECT 1 FROM matter_state WHERE matter_id=? AND user_id=?', matterId, userId).toArray()[0])
    return null
  const matter = projectMatter(sql, matterId, 0, 'active') as unknown as Matter
  const { reasons, conditions } = draftJudgment(matter, scenarioGuides[matter.scenario])
  const grants = readGrants(
    sql,
    matterId,
    matter.references.map((ref) => ref.id),
  )
  return { judgment: { reasons, conditions, stance: '', confidence: '', next: '' }, grants }
}

function savedJudgment(snapshot: Record<string, unknown>): Judgment {
  return {
    reasons: scopeNotes(snapshot.reasons),
    conditions: scopeNotes(snapshot.conditions),
    stance: '',
    confidence: '',
    next: '',
  }
}

async function loadDraft(env: Env, sql: SqlExecutor, comparison: ComparisonGrant) {
  if (comparison.targetKind !== 'matter') return null
  await flushReferenceRevocations(env, sql, comparison.targetId)
  const draft = await (env.MATTERS as DurableObjectNamespace<MatterDO>)
    .getByName(comparison.targetId).comparisonTarget(comparison.userId)
  if (!draft) throw missing()
  if (!grantsCurrent(sql, comparison.userId, comparison.targetId, draft.grants)) throw denied()
  return draft
}

function diffSignature(diffs: JudgmentDiff[], draft: DraftComparison | null) {
  return comparisonSignature(diffs, draft?.grants.map(grant => grant.id))
}

async function changeConfirmations(
  ctx: DurableObjectState, sql: SqlExecutor, comparison: ComparisonGrant, draft: DraftComparison | null,
  diffs: JudgmentDiff[], command: { type: 'readChangeConfirmations' } |
    { type: 'confirmChange'; diffId: string; classification: ChangeType },
) {
  const selected = command.type === 'confirmChange' ? diffs.find(diff => diff.id === command.diffId) : undefined
  if (command.type === 'confirmChange' && !selected) throw stale()
  const hashes = new Map(await Promise.all(diffs.map(async diff => [diff.id, await sha256Hex(diffSignature([diff], draft))] as const)))
  const keys = [comparison.userId, comparison.versionId, comparison.targetKind, comparison.targetId]
  return ctx.storage.transactionSync(() => {
    assertVisible(sql, comparison)
    if (draft && !grantsCurrent(sql, comparison.userId, comparison.targetId, draft.grants)) throw denied()
    if (command.type === 'confirmChange' && selected) {
      sql.exec(`INSERT INTO comparison_confirmation
        (user_id,source_version_id,target_kind,target_id,diff_id,diff_digest,confirmed_type)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,source_version_id,target_kind,target_id,diff_id)
        DO UPDATE SET diff_digest=excluded.diff_digest,confirmed_type=excluded.confirmed_type`,
        ...keys, selected.id, hashes.get(selected.id), command.classification)
    }
    const rows = sql.exec(`SELECT diff_id,diff_digest,confirmed_type FROM comparison_confirmation
      WHERE user_id=? AND source_version_id=? AND target_kind=? AND target_id=?`, ...keys).toArray()
    return { confirmations: rows.flatMap(row => hashes.get(String(row.diff_id)) === row.diff_digest
      ? [{ id: String(row.diff_id), type: row.confirmed_type as ChangeType }] : []) }
  })
}

function priorReceipt(sql: SqlExecutor, userId: string, requestId: string, digest: string) {
  const prior = sql
    .exec(
      "SELECT request_digest FROM idempotency_record WHERE user_id=? AND scope_id='visitor' AND request_id=? AND expires_at>=?",
      userId,
      requestId,
      Date.now(),
    )
    .toArray()[0]
  if (prior && prior.request_digest !== digest)
    throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')
  return Boolean(prior)
}

type Evidence = { quote?: unknown; publishedAt?: unknown; retrievedAt?: unknown; nodeIds?: unknown }
function buildSpec(
  left: Judgment,
  diffs: JudgmentDiff[],
  evidence: Evidence[],
  savedAt: number,
  comparison: ComparisonGrant,
  deadlineAt: number,
): RunSpec {
  // Only an association frozen with the original reason can establish that evidence concerned this difference.
  const changed = new Set(diffs.map((diff) => diff.id))
  const reasonIds = new Set(left.reasons.map((note) => note.id))
  const timeline = evidence.flatMap((item) => {
    if (typeof item?.quote !== 'string' || !item.quote.trim() || !Array.isArray(item.nodeIds)) return []
    const basis = item.quote
    return item.nodeIds.flatMap((nodeId) => {
      const diffId = 'reasons' + nodeId
      if (!reasonIds.has(nodeId) || !changed.has(diffId)) return []
      return [
        {
          diffId,
          basis,
          publishedAt: typeof item.publishedAt === 'number' ? item.publishedAt : null,
          acquiredAt: typeof item.retrievedAt === 'number' ? item.retrievedAt : null,
        },
      ]
    })
  })
  const blocks = timeline.map((item, index) => ({
    tag: 'material' as const,
    id: 'evidence-' + index,
    text: item.basis,
  }))
  return {
    kind: 'A6',
    runId: uuidv7(),
    comparison,
    deadlineAt,
    instructions: A6_INSTRUCTIONS,
    promptVersion: A6_VERSION,
    manifest: { messages: [], materials: blocks.map((block) => block.id), profiles: [], references: [], nodes: [] },
    blocks,
    ids: { diffs: diffs.map((diff) => diff.id) },
    knownAtSave: { savedAt, evidence: timeline },
    state: {
      diffs,
      savedAt,
      evidence: timeline.map(({ diffId, publishedAt, acquiredAt }, index) => ({
        diffId,
        publishedAt,
        acquiredAt,
        materialId: blocks[index].id,
      })),
    },
    task: '逐条解释本次授权对照中的差异，并给出判断依据。',
  }
}

export function comparisonSourcesAllowed(
  ctx: DurableObjectState,
  runId: string,
  matterId: string,
  check: (grants: SourceGrant[]) => boolean,
) {
  const snapshot = ctx.storage.kv.get<{ matterId: string; grants: SourceGrant[] }>('comparison-sources:' + runId)
  return snapshot?.matterId === matterId && check(snapshot.grants)
}

function currentAuthorization(sql: SqlExecutor, authorizationId: string) {
  return Boolean(
    sql
      .exec("SELECT 1 FROM authorization_record WHERE authorization_id=? AND status='authorized'", authorizationId)
      .toArray()[0],
  )
}

function publicError(code: RunCode) {
  if (code === 'RULE_VIOLATION') return denied()
  return new ApiError(
    code === 'UPSTREAM_TIMEOUT' ? 504 : code === 'RATE_LIMITED' ? 429 : 502,
    code,
    'AI 解释暂不可用，可查看逐条对照。',
  )
}

export async function explainChanges(
  ctx: DurableObjectState,
  env: Env,
  sql: SqlExecutor,
  userId: string,
  sourceId: string,
  body: unknown,
) {
  const input = schema.validate(body)
  if (!input.ok) throw new ApiError(400, 'INVALID_ARGUMENT', '对照请求参数无效。')
  const { requestId, command } = input.value
  if (command.type === 'explainChanges' && !command.authorized) throw denied()
  if (command.target === sourceId) throw new ApiError(400, 'INVALID_ARGUMENT', '请选择另一个版本。')
  const current = command.target === 'matter'
  if (current && !command.matterId) throw missing()
  const comparison: ComparisonGrant = {
    userId,
    versionId: sourceId,
    targetKind: current ? 'matter' : 'version',
    targetId: current ? command.matterId! : command.target,
    scope,
  }
  assertVisible(sql, comparison)
  const digest = await requestDigest(input.value, { user: userId, sourceId })
  if (command.type === 'explainChanges' && priorReceipt(sql, userId, requestId, digest)) return replay()
  const draft = await loadDraft(env, sql, comparison)
  assertVisible(sql, comparison)
  const source = versionRow(sql, userId, sourceId)!
  const targetVersion = current ? null : versionRow(sql, userId, comparison.targetId)!
  const snapshot = JSON.parse(String(source.snapshot_json))
  const left = savedJudgment(snapshot)
  const right = draft?.judgment ?? savedJudgment(JSON.parse(String(targetVersion!.snapshot_json)))
  const diffs = changes(left, right)
  const expected = diffSignature(diffs, draft)
  if (command.signature && command.signature !== await sha256Hex(expected)) throw stale()
  if (command.type !== 'explainChanges')
    return changeConfirmations(ctx, sql, comparison, draft, diffs, command)
  const started = Date.now(),
    deadline = started + policy.timeoutMs
  const task = uuidv7(started),
    authorization = uuidv7(started)
  const epoch = await openRunEpoch(env, userId)
  if (epoch === null) throw recoveryUnavailable()
  const spec = buildSpec(
    left,
    diffs,
    Array.isArray(snapshot.evidence) ? snapshot.evidence : [],
    Number(source.saved_at),
    comparison,
    deadline,
  )
  spec.modelMatterId = comparison.targetKind==='matter' ? comparison.targetId : String(targetVersion!.matter_id)
  spec.recoveryOwner = { userId, epoch }
  spec.format = deepSeekRunFormat(spec.kind, env.DEEPSEEK_JSON_KINDS)
  let { inputDigest } = await assemblePrompt(spec)
  const priorAlarm = await ctx.storage.getAlarm()
  if (priorAlarm === null || deadline < priorAlarm) await ctx.storage.setAlarm(deadline)
  const fresh = ctx.storage.transactionSync(() => {
    assertVisible(sql, comparison)
    if (priorReceipt(sql, userId, requestId, digest)) return false
    sql.exec(
      `INSERT OR REPLACE INTO idempotency_record(user_id,scope_id,request_id,command_type,request_digest,status,http_status,result_json,created_at,expires_at)
      VALUES(?,'visitor',?,'explainChanges',?,'completed',200,?,?,?)`,
      userId,
      requestId,
      digest,
      JSON.stringify(replay()),
      started,
      started + 86_400_000,
    )
    const hasDiff = Boolean(spec.ids?.diffs?.length)
    sql.exec(
      `INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,target_kind,target_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'judgment_comparison',?,?,?,?,?,?,?,?)`,
      authorization,
      userId,
      source.judgment_id,
      sourceId,
      comparison.targetKind,
      comparison.targetId,
      JSON.stringify(scope),
      hasDiff ? 'authorized' : 'consumed',
      started,
      started,
    )
    if (hasDiff)
      sql.exec(
        `INSERT INTO gen_task(task_id,user_id,call_kind,purpose,target_id,trigger_request_id,status,attempt_count,max_attempts,deadline_at,input_digest,created_at,updated_at)
      VALUES(?,?,'A6','change_explain',?,?,'pending',0,?,?,?,?,?)`,
        task,
        userId,
        authorization,
        requestId,
        policy.maxAttempts,
        deadline,
        inputDigest,
        started,
        started,
      )
    return true
  })
  if (!fresh) return replay()
  if (!spec.ids?.diffs?.length) return { suggestions: [] }
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const now = Date.now(),
      runId = spec.runId
    ctx.storage.transactionSync(() => {
      assertVisible(sql, comparison)
      if (!currentAuthorization(sql, authorization)) throw denied()
      sql.exec(
        "UPDATE gen_task SET attempt_count=?,input_digest=?,status='running',started_at=COALESCE(started_at,?),updated_at=? WHERE task_id=?",
        attempt,
        inputDigest,
        now,
        now,
        task,
      )
      if (draft)
        ctx.storage.kv.put('comparison-sources:' + runId, { matterId: comparison.targetId, grants: draft.grants })
      sql.exec(
        `INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
        VALUES(?,?,?,'deepseek-flash',?,'1','running',?)`,
        runId,
        task,
        attempt,
        A6_VERSION,
        now,
      )
    })
    const run = getRun(env, runId)
    await run.start(spec)
    // Pi reports a durable final result even when the last stream frame did not reach the client.
    const stream = await run.stream(0)
    await stream.pipeTo(new WritableStream())
    let result: RunResult = await run.result()
    if (result.status === 'done') {
      const ids = (result.output as A6).items.map((item) => item.diff_id)
      if (new Set(ids).size !== spec.ids!.diffs!.length || ids.length !== spec.ids!.diffs!.length) {
        result = {
          status: 'failed',
          code: 'MODEL_OUTPUT_INVALID',
          issues: ['items: incomplete_or_duplicate_diff'],
          reserved: result.reserved,
          usage: result.usage,
          personal: result.personal,
        }
      }
    }
    let code: RunCode | null =
      result.status === 'done' ? null : result.status === 'failed' ? result.code : 'UPSTREAM_ERROR'
    let permitted =
      await openRunEpoch(env, userId) === epoch && currentAuthorization(sql, authorization) &&
      (!draft || grantsCurrent(sql, userId, comparison.targetId, draft.grants))
    try {
      assertVisible(sql, comparison)
    } catch {
      permitted = false
    }
    const activeRun = sql
      .exec(
        `SELECT 1 FROM gen_run r JOIN gen_task t USING(task_id) WHERE r.run_id=? AND r.status='running'
      AND t.status='running'`,
        runId,
      )
      .toArray()[0]
    if (!activeRun) permitted = false
    if (!permitted) code = 'RULE_VIOLATION'
    else if (Date.now() >= deadline) code = 'UPSTREAM_TIMEOUT'
    const retry =
      code &&
      permitted &&
      attempt < policy.maxAttempts &&
      Date.now() < deadline &&
      code !== 'RATE_LIMITED' &&
      result.status === 'failed' &&
      result.retryable !== false
    ctx.storage.transactionSync(() => {
      const end = Date.now()
      if (!activeRun) return
      sql.exec(
        'UPDATE gen_run SET status=?,completed_at=?,error_code=? WHERE run_id=?',
        code ? 'failed' : 'completed',
        end,
        code,
        runId,
      )
      sql.exec(
        'UPDATE gen_task SET status=?,output_count=?,updated_at=?,completed_at=?,error_code=? WHERE task_id=?',
        retry ? 'pending' : code ? 'failed' : 'completed',
        !code && result.status === 'done' ? (result.output as A6).items.length : 0,
        end,
        retry ? null : end,
        code,
        task,
      )
      if (!retry)
        sql.exec(
          "UPDATE authorization_record SET status='consumed' WHERE authorization_id=? AND status='authorized'",
          authorization,
        )
    })
    await cleanupAttempt(ctx, env, sql, runId, result)
    if (await openRunEpoch(env, userId) !== epoch) throw recoveryUnavailable()
    if (retry) {
      if (result.status === 'failed' && result.issues?.length) spec.task += '\n' + result.issues.join('\n')
      inputDigest = (await assemblePrompt(spec)).inputDigest
      spec.runId = uuidv7()
      continue
    }
    assertVisible(sql, comparison)
    if (
      !sql
        .exec("SELECT 1 FROM authorization_record WHERE authorization_id=? AND status='consumed'", authorization)
        .toArray()[0] ||
      (draft && !grantsCurrent(sql, userId, comparison.targetId, draft.grants))
    )
      throw denied()
    if (code || result.status !== 'done') throw publicError(code ?? 'UPSTREAM_ERROR')
    if (draft) {
      const latest = await loadDraft(env, sql, comparison)
      assertVisible(sql, comparison)
      if (!grantsCurrent(sql, userId, comparison.targetId, draft.grants)) throw denied()
      if (!latest || diffSignature(changes(left, latest.judgment), latest) !== expected) throw stale()
    }
    return {
      suggestions: (result.output as A6).items.map((item) => ({
        id: item.diff_id,
        type: item.suggested_type,
        basis: item.basis,
      })),
    }
  }
  throw publicError('UPSTREAM_ERROR')
}

async function cleanupAttempt(
  ctx: DurableObjectState | null,
  env: Env,
  sql: SqlExecutor,
  runId: string,
  known?: RunResult,
) {
  const row = sql
    .exec(
      `SELECT r.started_at,r.completed_at,r.error_code,t.task_id,t.trigger_request_id FROM gen_run r JOIN gen_task t USING(task_id)
    WHERE r.run_id=? AND r.runtime_purged_at IS NULL`,
      runId,
    )
    .toArray()[0]
  if (!row) return
  const run = getRun(env, runId)
  const result = known ?? (await run.result())
  const metrics = (env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global')
  const started = Number(row.started_at)
  if (result.personal) sql.exec("UPDATE gen_run SET model_name='personal-api' WHERE run_id=?",runId)
  await settleCommittedAttempt(metrics, {
    runId,
    reserved: 'reserved' in result && result.reserved,
    usage: 'usage' in result ? result.usage : {},
    metric: {
      metricId: runId,
      taskId: String(row.task_id),
      requestId: row.trigger_request_id ? String(row.trigger_request_id) : undefined,
      callKind: 'A6',
      promptVersion: A6_VERSION,
      modelName: result.personal ? undefined : 'deepseek-flash',
      errorCode: row.error_code ? String(row.error_code) : undefined,
      totalMs: Math.max(0, Number(row.completed_at ?? Date.now()) - started),
      createdAt: started,
    },
  })
  await run.purge()
  ctx?.storage.kv.delete('comparison-sources:' + runId)
  sql.exec('UPDATE gen_run SET runtime_purged_at=? WHERE run_id=?', Date.now(), runId)
}

export function nextComparisonWake(sql: SqlExecutor): number | null {
  const at = sql
    .exec(
      `SELECT MIN(deadline_at) AS at FROM gen_task t WHERE call_kind='A6' AND
    (status IN ('pending','running') OR EXISTS (SELECT 1 FROM gen_run r WHERE r.task_id=t.task_id AND r.runtime_purged_at IS NULL))`,
    )
    .one().at
  return typeof at === 'number' ? at : null
}

/** A6 results are delivery-only. After a lost response retire the one-off grant and clean the numeric receipt and Pi state. */
export async function recoverComparisons(ctx: DurableObjectState, env: Env, sql: SqlExecutor, userId: string) {
  const now = Date.now()
  ctx.storage.transactionSync(() => {
    const abandoned = sql
      .exec(
        `SELECT t.task_id,t.target_id FROM gen_task t LEFT JOIN authorization_record a ON a.authorization_id=t.target_id
      WHERE t.call_kind='A6' AND t.user_id=? AND t.status IN ('running','pending') AND
      (t.deadline_at<=? OR a.authorization_id IS NULL OR a.status<>'authorized')`,
        userId,
        now,
      )
      .toArray()
    for (const task of abandoned) {
      sql.exec(
        "UPDATE gen_task SET status='cancelled',completed_at=?,updated_at=?,error_code='UPSTREAM_TIMEOUT' WHERE task_id=?",
        now,
        now,
        task.task_id,
      )
      sql.exec(
        "UPDATE gen_run SET status='cancelled',completed_at=?,error_code='UPSTREAM_TIMEOUT' WHERE task_id=? AND status='running'",
        now,
        task.task_id,
      )
      sql.exec(
        "UPDATE authorization_record SET status='expired' WHERE authorization_id=? AND status='authorized'",
        task.target_id,
      )
    }
  })
  const runs = sql
    .exec(
      `SELECT r.run_id FROM gen_run r JOIN gen_task t USING(task_id) WHERE t.call_kind='A6' AND t.user_id=?
    AND r.status<>'running' AND r.runtime_purged_at IS NULL`,
      userId,
    )
    .toArray()
  for (const run of runs) await cleanupAttempt(ctx, env, sql, String(run.run_id))
}

export async function purgeComparisons(env: Env, sql: SqlExecutor, userId: string, ctx?: DurableObjectState) {
  const runs = sql
    .exec(
      `SELECT r.run_id FROM gen_run r JOIN gen_task t USING(task_id) WHERE t.call_kind='A6' AND t.user_id=?
    AND r.runtime_purged_at IS NULL`,
      userId,
    )
    .toArray()
  for (const run of runs) await cleanupAttempt(ctx ?? null, env, sql, String(run.run_id))
  sql.exec("DELETE FROM gen_task WHERE user_id=? AND call_kind='A6'", userId)
}
