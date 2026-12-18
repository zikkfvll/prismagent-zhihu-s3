import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { uuidv7 } from '../../lib/ids'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectKnown } from '../b1/core/projection'
import { V2ProfileChecklist } from '@prism/shared/domain/profile'
import type { Slot } from '@prism/shared/domain/types'
import { BOARD_UNDERSTANDING, boardLimitText, filterQuestionOptions } from '@prism/shared/domain/rules'
import type { A1, A1Chat } from '@prism/shared'
import type { SqlExecutor } from '../../store/schema'
import { A1_NOTE_VALUE_MAX } from '../../ai/validate'

export function saveAnswerSlot(sql: SqlExecutor, matterId: string, slot: string, value: string, messageId: string, now: number) {
  sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,updated_at,topic_revision)
    VALUES(?,?,?,'confirmed','answer',?,?,${CURRENT_TOPIC}) ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET carried_from_topic_revision=NULL, value_text=excluded.value_text,
    status='confirmed',origin='answer',source_message_id=excluded.source_message_id,profile_id=NULL,note_status=NULL,
    updated_at=excluded.updated_at`,
    matterId, slot, value, messageId, now)
  const removed = sql.exec(`DELETE FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='pending' AND missing_slot=? RETURNING node_id`,
    matterId, slot).toArray()
  if (removed.length) appendMatterEvent(sql, matterId, 'patch', { set: { clues: projectClues(sql, matterId) } }, now)
}

export function understoodChecklist(sql: SqlExecutor, matterId: string): Partial<Record<Slot, string>> {
  const profiles = sql.exec('SELECT slot,text,category FROM profile_snapshot WHERE matter_id=?', matterId).toArray()
  return V2ProfileChecklist({ profiles, known: projectKnown(sql, matterId) })
}

export function boardEligible(sql: SqlExecutor, matterId: string, understanding: number) {
  return understanding >= BOARD_UNDERSTANDING && sql.exec(`SELECT 1 FROM matter_state m
    JOIN matter_route r ON r.matter_id=m.matter_id AND r.topic_revision=m.topic_basis_revision
    WHERE m.matter_id=? AND m.dialogue_topic_revision=m.topic_basis_revision AND r.status='accepted' LIMIT 1`,
    matterId).toArray().length > 0
}

const backgroundSlots = new Set(['limit', 'deadline', 'experience'])
const noteParts = (text: string) => text.split('；').map(part => part.trim()).filter(Boolean)

function mergeBackground(sql: SqlExecutor, matterId: string, note: A1Chat['notes'][number], value: string) {
  const prior = sql.exec(`SELECT current.value_text,current.carried_from_topic_revision,old.value_text AS carried_value
    FROM checklist_item current LEFT JOIN checklist_item old
      ON old.matter_id=current.matter_id AND old.slot=current.slot AND old.topic_revision=current.carried_from_topic_revision
    WHERE current.matter_id=? AND current.topic_revision=${CURRENT_TOPIC} AND current.slot=?
      AND current.status='confirmed' AND COALESCE(current.note_status,'answered')='answered'
      AND (current.origin<>'answer' OR current.source_message_id IS NOT ?)`, matterId, note.slot, note.source_message_id).toArray()[0]
  const latest = new Set(noteParts(value))
  const previous = new Set(noteParts(String(prior?.value_text ?? '')).filter(part => !latest.has(part)))
  const merged = [...[...previous, ...latest].join('；')].slice(-A1_NOTE_VALUE_MAX).join('').replace(/^；/u, '').trimStart()
  const carried = noteParts(String(prior?.carried_value ?? ''))
  // 只可能截断第一段；后面的段要与旧题原值完全相同才算仍带有旧题内容。
  const hasCarried = noteParts(merged).some((part, index) => carried.includes(part)
    || index === 0 && !latest.has(part) && carried.some(old => old.endsWith(part)))
  return { value: merged || value, carriedFrom: hasCarried ? Number(prior.carried_from_topic_revision) : null }
}

// 比较时忽略空白与标点；短片段只认整段相同，避免「没有」之类误删别的回答。
const plain = (text: string) => text.replace(/[\s\p{P}]/gu, '')
function fromAnswer(part: string, answer: string) {
  const a = plain(part), b = plain(answer)
  return a === b || a.length >= 4 && b.includes(a) || b.length >= 4 && a.includes(b)
}

/**
 * 改答前撤掉这条回答对三项背景的贡献（清单只存合并后的文字，不存每段来源）：
 * 与原话相同或互相包含的段落删掉；这一项最近一次由这条回答写入时，末尾那段也删掉（合并时新段总在最后）。
 * A1 改写过措辞、又不是最近一次写入的段落认不出来，会保留，等 A1 结合新回答再记。删空就整项撤掉。
 */
export function dropAnswerFromBackground(sql: SqlExecutor, matterId: string, messageId: string, before: string, now: number) {
  const rows = sql.exec(`SELECT slot,value_text,source_message_id,note_status FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND slot IN ('limit','deadline','experience') AND status='confirmed' AND origin IN ('answer','note')`, matterId).toArray()
  const where = `WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot=?`
  for (const row of rows) {
    const mine = row.source_message_id === messageId
    // 「没有」「不确定」是整项标记，来自这条回答就整项撤掉。
    const parts = (row.note_status ?? 'answered') === 'answered' ? noteParts(String(row.value_text)) : []
    const keep = parts.filter(part => !fromAnswer(part, before))
    if (mine && keep.length === parts.length) keep.pop()
    if (parts.length && keep.length === parts.length || !parts.length && !mine) continue
    if (keep.length) sql.exec(`UPDATE checklist_item SET value_text=?,updated_at=? ${where}`, keep.join('；'), now, matterId, row.slot)
    else sql.exec(`DELETE FROM checklist_item ${where}`, matterId, row.slot)
  }
}

/** 仅累积 A1 补充的三项背景；明确标记没有或不确定时仍整体更新。 */
export function saveNote(sql: SqlExecutor, matterId: string, note: A1Chat['notes'][number], now: number) {
  const value = note.value || (note.status === 'none' ? '没有' : '还不确定')
  const background = note.status === 'answered' && backgroundSlots.has(note.slot)
    ? mergeBackground(sql, matterId, note, value) : { value, carriedFrom: null }
  sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,note_status,updated_at,topic_revision,carried_from_topic_revision)
    VALUES(?,?,?,'confirmed','note',?,?,?,${CURRENT_TOPIC},?) ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET
    carried_from_topic_revision=excluded.carried_from_topic_revision,value_text=excluded.value_text,
    status='confirmed',origin='note',source_message_id=excluded.source_message_id,note_status=excluded.note_status,
    profile_id=NULL,updated_at=excluded.updated_at`,
    matterId, note.slot, background.value, note.source_message_id, note.status, now, background.carriedFrom)
  if (note.slot==='reason' && note.status==='answered') {
    const source=sql.exec(`SELECT text FROM message WHERE matter_id=? AND message_id=? AND topic_revision=${CURRENT_TOPIC} AND role='user'`,matterId,note.source_message_id).toArray()[0]
    if (source && !sql.exec(`SELECT 1 FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND said='reason' AND status<>'irrelevant'`,matterId).toArray().length) {
      const id=uuidv7(now)
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,layer,depth,origin,said,text,quote,status,source_message_id,created_at,updated_at)
        VALUES(?,?,'cause','claim','surface','user','reason',?,?,'accepted',?,?,?)`,id,matterId,note.value,source.text,note.source_message_id,now,now)
      appendMatterEvent(sql,matterId,'node',{node:projectClues(sql,matterId,id)[0]},now)
    }
  }
  const removed = sql.exec(`DELETE FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='pending' AND missing_slot=? RETURNING node_id`,
    matterId, note.slot).toArray()
  if (removed.length) appendMatterEvent(sql, matterId, 'patch', { set: { clues: projectClues(sql, matterId) } }, now)
}

/** 本轮提问失败（两次尝试都没有有效的 ask_user）时显示的文字；不插入模板问题（C5）。 */
export const FAILED_TURN_TEXT = '这一轮没想好，请重试。'

export function finishedQuestion(atLimit: boolean, eligible = false): A1['next_question'] {
  return { slot: 'none', title: atLimit ? boardLimitText(eligible) : '已梳理完当前清单。',
    why: '', options: [], multi: false }
}

export function questionOptions(q: Pick<A1['next_question'], 'options' | 'multi'>) {
  const items = filterQuestionOptions(q.options)
  return items.length ? { multi: q.multi, items } : null
}
