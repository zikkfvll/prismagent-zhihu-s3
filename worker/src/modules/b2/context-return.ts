import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { missingCoreSlots } from '@prism/shared/domain/rules'
import { enqueueQuestion } from '../../ai/matter-runs'
import { ApiError } from '../../lib/errors'
import { eventMessage, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { resetMatterEvents } from '../b1/core/events'
import { projectDialogue, projectKnown, projectKnownNotes, projectMatter } from '../b1/core/projection'
import { pendingQuestion } from './answers'
import { understoodChecklist } from './checklist'
import { requeueQuestion, retireQuestions } from './targeted-question'

export function detachProfile(context: CommandContext): CommandResult {
  const { sql, command, now } = context, matterId = context.matterId!
  const removed = sql.exec('DELETE FROM profile_snapshot WHERE matter_id=? AND profile_id=? RETURNING profile_id',
    matterId, command.id).toArray()
  if (!removed.length) throw new ApiError(404, 'NOT_FOUND', '找不到这项档案引用。')
  sql.exec(`UPDATE checklist_item SET status='retracted',value_text=NULL,profile_id=NULL,source_message_id=NULL,updated_at=?
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='profile' AND profile_id=?`, now, matterId, command.id)
  const retired = retireQuestions(context, '档案引用已解除，问题已更新。')
  const lastPrompt = sql.exec("SELECT kind FROM message WHERE matter_id=? AND kind IN ('question','complete','limit') ORDER BY created_at DESC,message_id DESC LIMIT 1", matterId).toArray()[0]
  const previous = retired.at(-1)
  const reply = previous ? sql.exec('SELECT reply_to_message_id FROM message WHERE message_id=?', previous.id).one().reply_to_message_id : null
  const taskId = previous || lastPrompt?.kind === 'complete' ? requeueQuestion(context, reply ? String(reply) : null) : undefined
  sql.exec("UPDATE matter_state SET understanding_reason='',is_understanding_enough=0,updated_at=? WHERE matter_id=?", now, matterId)
  const seq = resetMatterEvents(sql, matterId, projectMatter(sql, matterId, 0), now)
  return { userCommit: true, data: { seq, ...(taskId ? { taskId } : {}) } }
}

export function carryToExplore(context: CommandContext): CommandResult {
  const { sql, requestId, userId, now } = context, matterId = context.matterId!
  const state = sql.exec('SELECT turn_allowance FROM matter_state WHERE matter_id=?', matterId).one()
  const limits = sql.exec(`SELECT c.label FROM lab_condition c LEFT JOIN strata_node n ON n.node_id=c.node_id
    WHERE c.matter_id=? AND c.in_lab=1 AND c.reference_id IS NULL AND n.reference_id IS NULL
    ORDER BY c.sort_order,c.condition_id`,matterId).toArray().map(c=>String(c.label))
  const value = [...new Set(limits)].join(' / ')
  if (value) sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at,topic_revision)
    VALUES(?,'limit',?,'confirmed','lab',?,${CURRENT_TOPIC}) ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET carried_from_topic_revision=NULL, value_text=excluded.value_text,
    status='confirmed',origin='lab',profile_id=NULL,source_message_id=NULL,note_status=NULL,background_sources_json=NULL,updated_at=excluded.updated_at`,matterId,value,now)
  else sql.exec(`UPDATE checklist_item SET status='retracted',value_text=NULL,updated_at=? WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot='limit' AND origin='lab'`,now,matterId)
  sql.exec('UPDATE matter_state SET is_return_from_lab=1,is_understanding_enough=0,updated_at=? WHERE matter_id=?', now, matterId)
  const retired = retireQuestions(context, '岔路信息已带回，问题已更新。')
  const known = projectKnown(sql, matterId)
  const taskId = enqueueQuestion(sql, matterId, userId, 'ask_next', requestId, now)
  const slot = missingCoreSlots(understoodChecklist(sql, matterId))[0]
  const atLimit = projectDialogue(sql, matterId).length >= Number(state.turn_allowance)
  if (atLimit) sql.exec("UPDATE message SET kind='limit' WHERE task_id=?", taskId)
  else if (slot) sql.exec('UPDATE message SET slot=? WHERE task_id=?', slot, taskId)
  return { userCommit: true, data: { taskId }, events: [eventPatch({ known, knownNotes: projectKnownNotes(sql, matterId), returnFromLab: true, understandingEnough: false, generating: true }),
    ...retired.map(eventMessage), pendingQuestion(sql, taskId)] }
}
