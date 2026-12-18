import { CURRENT_TOPIC, topicBasis } from '../b1/core/topic-revision'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { Env } from '../../env'
import type { SqlExecutor } from '../../store/schema'
import { assertCommandFields, assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { appendWorkspaceEvent, resetMatterEvents } from '../b1/core/events'
import { projectKnown, projectMatter } from '../b1/core/projection'
import { enqueueJob, finishJob, retryJob } from '../b1/lifecycle/jobs'
import { retireQuestions } from './targeted-question'

function confirmTopic(sql: SqlExecutor, matterId: string, topic: string, now: number) {
  sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at,topic_revision) VALUES(?,'topic',?,'confirmed','claim_edit',?,${CURRENT_TOPIC})
    ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET carried_from_topic_revision=NULL, value_text=excluded.value_text,status='confirmed',origin='claim_edit',
    source_message_id=NULL,profile_id=NULL,updated_at=excluded.updated_at`, matterId, topic, now)
}

function queueMirror(sql: SqlExecutor, matterId: string, userId: string, now: number) {
  // The MatterDO owns a single matter. A later edit supersedes any undelivered title.
  sql.exec("DELETE FROM cross_store_job WHERE kind='mirror_matter'")
  enqueueJob(sql, 'mirror_matter', userId, { matterId }, now)
}

export function editClaim(context: CommandContext): CommandResult {
  const { sql, userId, command, expectedRevision, now } = context
  const matterId = context.matterId!
  assertCommandFields(command, ['type', 'text', 'changeType'])
  const topic = typeof command.text === 'string' ? command.text.trim() : ''
  if (!topic || topic.startsWith('\0') || Array.from(topic).length > 500) {
    throw new ApiError(400, 'INVALID_ARGUMENT', '主张长度必须在 1–500 字之间。', { field: 'text' })
  }
  const state = sql.exec('SELECT * FROM matter_state WHERE matter_id=?', matterId).one()
  assertRevision(Number(state.topic_revision), expectedRevision, '主张')
  const revision = Number(state.topic_revision) + 1
  const decision = command.changeType === 'decision'
  sql.exec('UPDATE matter_state SET topic=?,topic_revision=?,topic_basis_revision=?,updated_at=? WHERE matter_id=?',
    topic, revision, decision ? revision : state.topic_basis_revision, now, matterId)
  if (decision) {
    // Carry only facts actually available in the previous scope. Withdrawn
    // entries and decision-specific routes, preferences and reasons stay there.
    sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,profile_id,
        note_status,updated_at,topic_revision,carried_from_topic_revision,background_sources_json)
      SELECT matter_id,slot,value_text,status,origin,source_message_id,profile_id,note_status,?,?,topic_revision,background_sources_json
      FROM checklist_item WHERE matter_id=? AND topic_revision=? AND status='confirmed'
        AND slot IN ('limit','deadline','experience')`, now, revision, matterId, state.topic_basis_revision)
    retireQuestions(context, '题目已改，这个问题来自旧题。')
    sql.exec("UPDATE matter_state SET is_understanding_enough=0,is_return_from_lab=0,understanding_reason='' WHERE matter_id=?", matterId)
  }
  confirmTopic(sql, matterId, topic, now)
  queueMirror(sql, matterId, userId, now)
  const patch = decision ? matterPatch(sql, matterId)
    : { topic, known: projectKnown(sql, matterId), topicRevision: revision, updated: now }
  return { revision, data: { notice: decision ? '题目已改，是否重新梳理' : '主张已更新' }, userCommit: true, events: [eventPatch(patch)] }
}

function matterPatch(sql: SqlExecutor, matterId: string) {
  const { id, seq, ...patch } = projectMatter(sql, matterId, 0)
  // A patch uses null to clear old optional state at the client.
  return { pendingChanges: null, generation: null, geoV2: null, ...patch }
}

export function reframeTopic(context: CommandContext): CommandResult {
  const { sql, matterId: scope, expectedRevision, now } = context
  const matterId = scope!
  const state = sql.exec('SELECT * FROM matter_state WHERE matter_id=?', matterId).one()
  const revision = Number(state.topic_revision)
  assertRevision(revision, expectedRevision, '主张')
  if (!topicBasis(state).needsReframe) return { data: {}, revision, events: [] }
  sql.exec(`UPDATE matter_state SET dialogue_topic_revision=topic_basis_revision,understanding=0,
    understanding_reason='',is_understanding_enough=0,turn_allowance=20,loss_note=NULL,status_text=NULL,
    is_missing_material=0,updated_at=? WHERE matter_id=?`, now, matterId)
  const userMessage = uuidv7(now)
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,created_at,updated_at)
    VALUES(?,?,'user','answer',?,'topic',?,?),(?,?,'ai','question','针对现在的问题，你想比较哪些选择？',NULL,?,?)`,
    userMessage,matterId,state.topic,now,now,uuidv7(now + 1),matterId,now + 1,now + 1)
  sql.exec(`UPDATE checklist_item SET source_message_id=? WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot='topic'`,
    userMessage,matterId)
  return { data: {}, revision, userCommit: true, events: [eventPatch(matterPatch(sql,matterId))] }
}

// Old edits updated only matter_state. Drop the unreplayable events, preserving subsequent withdrawals or answers.
export function repairOldClaim(sql: SqlExecutor, matterId: string) {
  const old = sql.exec(`SELECT user_id,topic,updated_at FROM matter_state WHERE matter_id=? AND topic_revision>1
    AND NOT EXISTS (SELECT 1 FROM cross_store_job WHERE kind='mirror_matter')`, matterId).toArray()[0]
  if (!old) return
  const item = sql.exec(`SELECT origin,status FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot='topic'`, matterId).toArray()[0]
  if (!item || (item.origin === 'start' && item.status === 'confirmed')) confirmTopic(sql, matterId, String(old.topic), Number(old.updated_at))
  resetMatterEvents(sql, matterId, projectMatter(sql, matterId, 0))
  queueMirror(sql, matterId, String(old.user_id), Date.now())
}

export async function deliverClaimTitle(sql: SqlExecutor, env: Env, matterId: string, dueOnly = false) {
  const row = sql.exec(`SELECT j.job_id,m.user_id,m.topic,m.topic_revision FROM matter_state m JOIN cross_store_job j
    ON j.target_scope_id=m.user_id WHERE m.matter_id=? AND j.kind='mirror_matter' AND j.status='pending'
    AND (?=0 OR j.next_attempt_at<=?)`, matterId, Number(dueOnly), Date.now()).toArray()[0]
  if (!row) return
  const jobId = String(row.job_id)
  try {
    const response = await env.VISITORS.getByName(String(row.user_id)).fetch(new Request('https://visitor/mirror-topic', {
      method: 'POST', body: JSON.stringify({ matterId, topic: row.topic, revision: row.topic_revision }),
    }))
    if (!response.ok && response.status !== 404 && response.status !== 401) throw Error('事项标题同步待重试。')
  } catch (error) {
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE name='cross_store_job'").toArray().length) {
      retryJob(sql, jobId, Date.now(), 'mirror_matter_failed')
    }
    if (!dueOnly) throw error
    return
  }
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE name='cross_store_job'").toArray().length) finishJob(sql, jobId)
}

export function mirrorClaimTitle(sql: SqlExecutor, kv: DurableObjectStorage['kv'], userId: string, matterId: string,
  title: string, revision: number, now: number) {
  const key = 'topic-revision:' + matterId
  if ((kv.get<number>(key) ?? 0) >= revision) return
  const changed = sql.exec(`UPDATE matter SET title=?,updated_at=MAX(updated_at,?)
    WHERE matter_id=? AND user_id=? AND deleted_at IS NULL AND (is_saved=1 OR expires_at>?) RETURNING matter_id`, title, now, matterId, userId, now).toArray()
  if (!changed.length) return
  kv.put(key, revision)
  appendWorkspaceEvent(sql, userId, ['matters'], now)
}
