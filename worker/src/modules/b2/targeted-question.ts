import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { V2ProfileRetractSlot } from '@prism/shared/domain/profile'
import { slots } from '@prism/shared/domain/rules'
import type { Slot } from '@prism/shared/domain/types'
import { enqueueQuestion } from '../../ai/matter-runs'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { CommandContext, CommandResult } from '../b1/core/command'
import { resetMatterEvents } from '../b1/core/events'
import { projectDialogue, projectMatter } from '../b1/core/projection'
import { pendingQuestion } from './answers'

export function askSlot(context: CommandContext): CommandResult {
  const { sql, command, userId, requestId, now } = context, matterId = context.matterId!
  const slot = String(command.slot)
  const state = sql.exec('SELECT turn_allowance,topic_basis_revision,dialogue_topic_revision FROM matter_state WHERE matter_id=?', matterId).one()
  if (state.topic_basis_revision !== state.dialogue_topic_revision) throw new ApiError(422, 'RULE_VIOLATION', '请先重新梳理新题。')
  if (!Object.hasOwn(slots, slot)) {
    throw new ApiError(404, 'NOT_FOUND', '找不到这项待补充问题。')
  }
  const turns = projectDialogue(sql, matterId).length
  const allowance = turns >= Number(state.turn_allowance) ? turns + 1 : Number(state.turn_allowance)
  sql.exec('UPDATE matter_state SET turn_allowance=?,updated_at=? WHERE matter_id=?', allowance, now, matterId)
  const taskId = enqueueQuestion(sql, matterId, userId, 'ask_next', requestId, now)
  // The target is durable before wake/dispatch and survives retries and eviction.
  sql.exec('UPDATE message SET slot=? WHERE task_id=?', slot, taskId)
  const target = sql.exec('SELECT message_id FROM message WHERE task_id=?', taskId).one()
  return { userCommit: true, data: { taskId }, events: [
    { type: 'message', payload: { message: { id: target.message_id, role: 'ai', kind: 'question', slot,
      text: '', place: 'chat', done: false } } },
    { type: 'patch', payload: { set: { allowance, generating: true } } },
  ] }
}

export function retractAnswer(context: CommandContext): CommandResult {
  const { sql, command, now } = context, matterId = context.matterId!
  const slot = command.slot as Slot
  const item = sql.exec(`SELECT status FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot=?`, matterId, slot).toArray()[0]
  const profiles = sql.exec('SELECT profile_id AS id,slot,category FROM profile_snapshot WHERE matter_id=?', matterId).toArray()
  const keep = new Set(V2ProfileRetractSlot({ profiles }, slot).map((p: { id: string }) => p.id))
  const remove = profiles.filter(p => !keep.has(p.id))
  if (!item && !remove.length) throw new ApiError(404, 'NOT_FOUND', '找不到这项已了解信息。')
  sql.exec(`INSERT INTO checklist_item(matter_id,slot,status,origin,updated_at,topic_revision) VALUES(?,?,'retracted','profile',?,${CURRENT_TOPIC})
    ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET carried_from_topic_revision=NULL, status='retracted',value_text=NULL,profile_id=NULL,note_status=NULL,
    source_message_id=NULL,background_sources_json=NULL,updated_at=excluded.updated_at`, matterId, slot, now)
  for (const profile of remove) sql.exec('DELETE FROM profile_snapshot WHERE matter_id=? AND profile_id=?', matterId, profile.id)
  retireQuestions(context, '已撤回，问题已更新。')
  const loss = '已撤回「' + slots[slot] + '」，了解清单已重新计算。'
  sql.exec("UPDATE matter_state SET loss_note=?,understanding_reason='',is_understanding_enough=0,updated_at=? WHERE matter_id=?", loss, now, matterId)
  const scope = sql.exec('SELECT topic_basis_revision,dialogue_topic_revision FROM matter_state WHERE matter_id=?', matterId).one()
  const needsReframe = scope.topic_basis_revision !== scope.dialogue_topic_revision
  const taskId = needsReframe ? undefined : requeueQuestion(context)
  // Clear pre-withdrawal snapshots/patches atomically, preserving the sequence high-water mark.
  const snapshot = projectMatter(sql, matterId, 0)
  resetMatterEvents(sql, matterId, snapshot, now)
  return { userCommit: true, data: { taskId }, events: [
    { type: 'patch', payload: { set: { known: snapshot.known, knownNotes: snapshot.knownNotes, loss, profiles: snapshot.profiles,
      understandingReason: '', understandingEnough: false, generating: Boolean(taskId) } } },
    ...(taskId ? [pendingQuestion(sql, taskId)] : []),
  ] }
}

export function retireQuestions(context: CommandContext, note: string) {
  const { sql, now } = context, matterId = context.matterId!
  // Candidates and classifications can carry an assessment of the old checklist too.
  sql.exec(`UPDATE gen_task SET target_id=NULL WHERE matter_id=? AND call_kind='A1'
    AND purpose IN ('classify_fact','start_candidates') AND status IN ('pending','running','uncertain')`, matterId)
  // Retire any unanswered A1 prompt computed against the old checklist. Its already-sent
  // run still settles normally, but neither deltas nor a late completion may restore it.
  const changed = sql.exec(`UPDATE message SET kind='note',text=?,slot=NULL,why=NULL,options_json=NULL,
    is_done=1,updated_at=? WHERE matter_id=? AND is_done=0 AND task_id IN
    (SELECT task_id FROM gen_task WHERE matter_id=? AND call_kind='A1' AND purpose='ask_next'
      AND status IN ('pending','running','uncertain')) RETURNING message_id`, note, now, matterId, matterId).toArray()
  return changed.map(row => ({ id: row.message_id, kind: 'note', role: 'ai', text: note, place: 'chat', done: true }))
}

/**
 * 清单变化后重新提问：交给 A1.chat 按新清单生成下一问，不再插入程序模板问题（C5）。
 * 已到问答上限时这一条显示上限提示。返回任务编号，由命令层唤醒。
 */
export function requeueQuestion(context: CommandContext, replyTo: string | null = null) {
  const { sql, now, userId, requestId } = context, matterId = context.matterId!
  const state = sql.exec('SELECT turn_allowance FROM matter_state WHERE matter_id=?', matterId).one()
  const atLimit = projectDialogue(sql, matterId).length >= Number(state.turn_allowance)
  const taskId = enqueueQuestion(sql, matterId, userId, 'ask_next', requestId, now, replyTo)
  if (atLimit) sql.exec("UPDATE message SET kind='limit' WHERE task_id=?", taskId)
  return taskId
}
