import type { Note } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { projectConditions, projectControls } from '../b1/core/projection'

export function requestedLabReferences(sql: SqlExecutor, matterId: string, command: CommandContext['command']): string[] {
  if (command.type === 'configure' || command.type === 'setup' || command.type === 'labRoutes') {
    const conditions = command.conditionIds === undefined ? null : JSON.stringify(command.conditionIds)
    const routes = JSON.stringify(command.routeIds ?? [])
    return sql.exec(`SELECT reference_id FROM lab_condition WHERE matter_id=? AND reference_id IS NOT NULL
        AND ((? IS NULL AND in_lab=1) OR condition_id IN (SELECT value FROM json_each(?)))
      UNION SELECT reference_id FROM strata_node WHERE matter_id=? AND reference_id IS NOT NULL
        AND route_id IN (SELECT value FROM json_each(?))`,matterId,conditions,conditions,matterId,routes).toArray().map(r=>String(r.reference_id))
  }
  if (command.type === 'condition' || command.type === 'conditionEffect' || command.type === 'assist' && command.mode === 'effects') {
    return sql.exec('SELECT reference_id FROM lab_condition WHERE matter_id=? AND condition_id=? AND reference_id IS NOT NULL',
      matterId,command.type === 'condition' ? command.id : command.conditionId).toArray().map(r=>String(r.reference_id))
  }
  if (command.type !== 'labCarry') return []
  return sql.exec(`SELECT DISTINCT reference_id FROM strata_node WHERE matter_id=? AND reference_id IS NOT NULL
    AND (is_picked=1 OR route_id IS NOT NULL) AND visibility='visible' AND status<>'irrelevant'`,matterId)
    .toArray().map(r => String(r.reference_id))
}

export function referenceMissing(): never {
  throw new ApiError(404, 'NOT_FOUND', '找不到已获授权的历史条件。')
}

export function checkConditionLabel(label: string, max=200) {
  if ([...label].length > max || !label.trim() || label.includes('\0'))
    throw new ApiError(400, 'INVALID_ARGUMENT', `条件名称须为 1–${max} 字。`, { field: 'label' })
}

export function checkConditionCapacity(sql: SqlExecutor, matterId: string) {
  if (Number(sql.exec('SELECT COUNT(*) n FROM lab_condition WHERE matter_id=? AND in_lab=1', matterId).one().n) >= 8) {
    throw new ApiError(422, 'RULE_VIOLATION', '最多可同时比较八个条件。', { reason: 'condition_limit' })
  }
}

type Kv = DurableObjectStorage['kv']
export const referenceMapKey = (ref: string) => 'lab:reference-conditions:' + ref

export function referenceConditionIds(kv: Kv, ref: string): Map<string, string> {
  const previous = kv.get<{ source: string; id: string }[]>('reference-conditions:' + ref) ?? []
  const current = kv.get<[string, string][]>(referenceMapKey(ref)) ?? []
  return new Map([...previous.map(({ source, id }) => [source, id] as const), ...current])
}

export function removeLabReferenceCopies(sql: SqlExecutor, kv: Kv, matterId: string, ref: string, now: number) {
  kv.delete(referenceMapKey(ref))
  kv.delete('reference-conditions:' + ref)
  for (const row of sql.exec("SELECT message_id,lab_ask_json FROM message WHERE matter_id=? AND kind='explain'", matterId).toArray()) {
    const key = 'lab:ask-refs:' + row.message_id
    const routedRefs: string[] = row.lab_ask_json ? JSON.parse(String(row.lab_ask_json)).references : []
    if (!kv.get<string[]>(key)?.includes(ref) && !routedRefs.includes(ref)) continue
    sql.exec("UPDATE message SET text='本次解释使用的历史引用已撤销。',action=NULL,lab_ask_json=NULL,explanation_json=NULL,is_done=1,updated_at=? WHERE message_id=?", now,row.message_id)
    kv.delete(key)
  }
}

// A source note belongs to the frozen grant. Its local UUID survives renames and leaving/re-entering the lab.
export function resolveReferenceCondition(sql: SqlExecutor, kv: Kv, matterId: string, ref: string, noteId: string, now: number, initial: 0 | null = 0, reuseActiveLabel = false) {
  const source = sql.exec("SELECT scope_json FROM history_reference WHERE matter_id=? AND reference_id=? AND status='active'",
    matterId, ref).toArray()[0]
  const note: Note | undefined = source && JSON.parse(String(source.scope_json)).conditions?.find((n: Note) => n.id === noteId)
  if (!note) return referenceMissing()
  const key = referenceMapKey(ref)
  const ids = referenceConditionIds(kv, ref)
  const prior = ids.get(noteId) ?? ref + '/' + noteId
  if (sql.exec('SELECT 1 FROM lab_condition WHERE matter_id=? AND reference_id=? AND condition_id=?',
    matterId, ref, prior).toArray().length) {
    kv.put(key, [...ids.set(noteId, prior)])
    return prior
  }
  checkConditionLabel(note.text)
  if (reuseActiveLabel) {
    const same = sql.exec('SELECT condition_id FROM lab_condition WHERE matter_id=? AND in_lab=1 AND label=?', matterId,note.text.trim()).toArray()[0]
    if (same) return String(same.condition_id)
  }
  const id = uuidv7(now)
  sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,reference_id,label,value_a,value_b,current_value,baseline_value,
    origin,sort_order,created_at,updated_at) VALUES(?,?,?,?,'成立','不成立',?,?,'reference',0,?,?)`,
    id, matterId, ref, note.text.trim(), initial, initial, now, now)
  kv.put(key, [...ids.set(noteId, id)])
  return id
}

export function useReference(context: CommandContext, kv: Kv): CommandResult {
  const { sql, now, command } = context, matterId = context.matterId!
  const id = resolveReferenceCondition(sql, kv, matterId, String(command.id), String(command.condition), now, 0, true)
  const row = sql.exec('SELECT label,in_lab FROM lab_condition WHERE matter_id=? AND condition_id=?', matterId, id).one()
  if (row.in_lab) return { data: { id } }
  const existing = sql.exec('SELECT condition_id FROM lab_condition WHERE matter_id=? AND label=? AND in_lab=1', matterId, row.label).toArray()[0]
  if (existing) return { data: { id: String(existing.condition_id) } }
  checkConditionCapacity(sql, matterId)
  sql.exec(`UPDATE lab_condition SET in_lab=1,sort_order=(SELECT COALESCE(MAX(sort_order)+1,0) FROM lab_condition
    WHERE matter_id=? AND in_lab=1),updated_at=? WHERE condition_id=?`, matterId,now,id)
  return { data: { id }, userCommit: true, events: [eventPatch({ conditions: projectConditions(sql, matterId), ...projectControls(sql, matterId) })] }
}
