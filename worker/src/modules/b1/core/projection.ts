import { CURRENT_TOPIC, LAB_TOPIC, currentTopicRevision, topicBasis } from './topic-revision'
import { projectRouteLedger, routeEntry } from '../../b5/route-ledger'
import { sampleMetrics } from '../../b5/sample-metrics'
import { projectGeo } from '../../b3/board-geo'
import type { LabValue, Matter, Version, VersionEvidence } from '@prism/shared/domain/types'
import { readActiveReferences, readFrozenSnapshots } from '../../b5/snapshots'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import type { SqlExecutor } from '../../../store/schema'

type Row = Record<string, unknown>
const rows = (sql: SqlExecutor, query: string, ...bindings: unknown[]): Row[] => sql.exec(query, ...bindings).toArray()
const row = (sql: SqlExecutor, query: string, ...bindings: unknown[]): Row | undefined => rows(sql, query, ...bindings)[0]
const bool = (value: unknown): boolean => Number(value) === 1
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const KIND: Record<string, string> = { route: '可选方向', cause: '可能原因', blind: '可能没想到', trial: '可以试做' }
const DEPTH: Record<string, string> = { surface: '表层', middle: '中层', deep: '深层' }
const STATUS: Record<string, string> = { candidate: '候选', accepted: '已认可', edited: '已改', irrelevant: '不相关' }
const CARD: Record<string, string> = { verified: '原文可核对', summary_only: '仅摘要', link_only: '仅链接', user_reported: '用户转述' }
const RELATION: Record<string, string> = { supports: '支持', limits: '限定', contradicts: '反驳', undetermined: '无法判断' }
const PLATFORM: Record<string, string> = { zhihu: '知乎', web: '网页', user: '用户' }

function options(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return undefined
  try { return JSON.parse(value) } catch { return undefined }
}

function conditionsOf(value: unknown): string[] {
  const parsed = options(value)
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []
}

function materials(sql: SqlExecutor, nodeId: string): unknown[] {
  const links = rows(sql, `WITH current_node AS (
      SELECT node_id,matter_id,layer,reference_id,origin,visibility,status,revision FROM strata_node WHERE node_id=?
    ), claims AS (
      SELECT node_id,revision FROM current_node WHERE layer='claim' AND reference_id IS NULL
        AND origin<>'reference' AND visibility='visible' AND status<>'irrelevant'
      UNION
      SELECT c.node_id,c.revision FROM current_node n JOIN node_basis b ON b.node_id=n.node_id
      JOIN strata_node c ON c.node_id=b.target_node_id AND c.matter_id=n.matter_id
      WHERE COALESCE(n.layer,'')<>'claim' AND b.role IN ('basis','reason') AND c.layer='claim'
        AND c.reference_id IS NULL AND c.origin<>'reference' AND c.visibility='visible' AND c.status<>'irrelevant'
    ), relations AS (
      SELECT r.*, r.claim_revision IS NOT claims.revision AND r.review_status<>'invalid' AS stale
      FROM evidence_relation r JOIN claims ON claims.node_id=r.claim_node_id
    )
    SELECT e.evidence_id,e.card_status,e.quote_text,e.user_text,e.quote_note,e.is_sample,
      s.source_id,s.title,s.url,s.author,s.published_at,s.platform,
      r.relation,r.headline_text,r.supports_text,r.does_not_support_text,r.missing_conditions_json,r.object_scope,r.review_status,
      EXISTS(SELECT 1 FROM relations c WHERE c.matter_id=e.matter_id AND c.evidence_id=e.evidence_id AND c.stale) AS stale,
      EXISTS(SELECT 1 FROM evidence_relation p LEFT JOIN gen_task t ON t.task_id=p.task_id
        WHERE n.status<>'irrelevant' AND p.matter_id=e.matter_id AND p.evidence_id=e.evidence_id AND p.review_status='needs_review'
          AND (p.task_id IS NULL OR t.status IN ('pending','running','uncertain'))) AS checking
    FROM current_node n JOIN node_material nm ON nm.node_id=n.node_id
    JOIN evidence e ON e.evidence_id=nm.evidence_id AND e.matter_id=n.matter_id
    JOIN material_source s ON s.source_id=e.source_id AND s.matter_id=e.matter_id
    LEFT JOIN relations r ON r.relation_id=(
      SELECT MIN(c.relation_id) FROM relations c
      WHERE c.matter_id=e.matter_id AND c.evidence_id=e.evidence_id AND NOT c.stale HAVING COUNT(*)=1
    )
    ORDER BY e.created_at,e.evidence_id`, nodeId)
  const statuses: Record<string, string> = { ...CARD, verified: '原文可核对', user_reported: '用户转述' }
  return links.map(item => {
    const valid = item.review_status === 'valid'
    const relation = valid ? RELATION[text(item.relation)] : bool(item.stale) ? '待复核'
      : item.review_status !== 'invalid' && bool(item.checking) ? undefined : '无法判断'
    const quote = text(item.quote_text)
    return {
      id: text(item.evidence_id),
      source: text(item.title) || text(item.url) || (item.card_status === 'user_reported' ? '用户粘贴的材料' : text(item.source_id)),
      status: statuses[text(item.card_status)],
      supports: valid ? text(item.supports_text) : '',
      limit: valid ? text(item.does_not_support_text) : '',
      ...(valid && text(item.headline_text) ? { headline: text(item.headline_text) } : {}),
      ...(valid ? { missing: conditionsOf(item.missing_conditions_json) } : {}),
      ...(valid && text(item.object_scope) ? { scope: text(item.object_scope) } : {}),
      excerpt: quote || (item.card_status === 'user_reported' ? text(item.user_text) : ''),
      quote,
      quoteNote: text(item.quote_note),
      url: text(item.url) || undefined,
      author: text(item.author) || undefined,
      published: item.published_at == null ? undefined : Number(item.published_at),
      platform: PLATFORM[text(item.platform)] ?? text(item.platform),
      sample: bool(item.is_sample),
      ...(relation ? { relation } : {}),
    }
  })
}

export function projectClues(sql: SqlExecutor, matterId: string, nodeId?: string): Record<string, unknown>[] {
  return rows(sql, `SELECT n.*, c.label AS condition_label, c.value_a, c.value_b, c.revision AS condition_revision, r.label AS route_label, r.is_lean AS route_lean, COALESCE(r.topic_revision,n.topic_revision)<${CURRENT_TOPIC} AS old_topic
    FROM strata_node n LEFT JOIN lab_condition c ON c.condition_id = n.condition_id
    LEFT JOIN matter_route r ON r.route_id=n.route_id
    WHERE n.matter_id = ? AND n.visibility = 'visible' ${nodeId ? 'AND n.node_id = ?' : ''}
    ORDER BY n.created_at, n.rowid`, matterId, ...(nodeId ? [nodeId] : [])).map((node) => {
    const id = text(node.node_id)
    const links = rows(sql, "SELECT target_node_id FROM node_basis WHERE node_id = ? AND role = 'reason'", id).map((item) => text(item.target_node_id))
    const conditionId = text(node.condition_id)
    return {
      id,
      kind: KIND[text(node.kind)] ?? '可选方向',
      depth: DEPTH[text(node.depth)] ?? '表层',
      status: STATUS[text(node.status)] ?? '候选',
      text: text(node.route_label ?? node.text),
      ...(node.route_id ? { routeId: text(node.route_id) } : {}),
      ...(node.old_topic ? { basedOnOldTopic: true } : {}),
      quote: text(node.quote),
      links,
      materials: materials(sql, id),
      picked: bool(node.is_picked),
      explicit: bool(node.is_explicit),
      source: text(node.origin) === 'user' ? 'user' : 'ai',
      said: node.said ? (text(node.said) === 'reason' ? '理由' : text(node.said) === 'route' ? '方向' : '限制') : undefined,
      lean: bool(node.route_lean ?? node.is_lean),
      layer: text(node.layer) || undefined,
      howToVerify: text(node.how_to_verify) || undefined,
      revision: Number(node.revision ?? 1),
      originalText: text(node.original_text) || undefined,
      missingSlot: text(node.missing_slot) || undefined,
      ref: text(node.reference_id) || undefined,
      condition: conditionId || undefined,
      ...(conditionId
        ? {
            conditionRevision: Number(node.condition_revision ?? 1),
            conditionLabel: text(node.condition_label),
            conditionOptions: [text(node.value_a), text(node.value_b)],
          }
        : {}),
    }
  })
}

/** 最近一轮提问失败、还没有重试时，这条说明带重试入口（C5）。 */
function failedTurn(sql: SqlExecutor, matterId: string) {
  return row(sql, `SELECT m.message_id FROM message m JOIN gen_task t ON t.task_id=m.task_id
    WHERE m.matter_id=? AND m.role='ai' AND m.kind='note' AND m.text<>'' AND m.via IS NULL AND t.purpose='ask_next' AND t.status='failed'
      AND NOT EXISTS(SELECT 1 FROM message n WHERE n.matter_id=m.matter_id AND n.via IS NULL AND n.rowid>m.rowid
        AND NOT (n.kind='note' AND n.text='' AND n.is_done=1))
    ORDER BY m.rowid DESC LIMIT 1`, matterId)?.message_id
}

function labAskProjection(value: unknown) {
  const { routeId, signature } = JSON.parse(String(value))
  return { routeId, signature }
}

function messages(sql: SqlExecutor, matterId: string): unknown[] {
  const failed = failedTurn(sql, matterId)
  return rows(sql, `SELECT * FROM message WHERE matter_id = ? AND NOT (kind = 'note' AND text = '' AND is_done = 1) ORDER BY created_at, message_id`, matterId).map((item) => ({
    id: text(item.message_id),
    role: text(item.role),
    kind: text(item.kind),
    text: text(item.text),
    done: bool(item.is_done),
    ...(item.via ? { via: text(item.via) } : {}),
    place: text(item.place) || 'chat',
    ...(item.assist_mode ? { assistMode: text(item.assist_mode) } : {}),
    ...(item.lab_ask_json ? { labAsk: labAskProjection(item.lab_ask_json) } : {}),
    ...(item.explanation_json ? { explanation: JSON.parse(text(item.explanation_json)) } : {}),
    ...(item.action ? { action: text(item.action) } : {}),
    ...(item.slot ? { slot: text(item.slot) } : {}),
    ...(item.why ? { why: text(item.why) } : {}),
    ...(options(item.options_json) ? { options: options(item.options_json) } : {}),
    ...(item.reflection_text ? { reflection: text(item.reflection_text) } : {}),
    ...(failed && item.message_id === failed ? { retry: true } : {}),
  }))
}

/** 每条回答在第几轮：只数回答问题的用户消息（开场主张与勘探助手的话不算轮次）。 */
export function answerTurns(sql: SqlExecutor, matterId: string): Map<string, number> {
  const answers = rows(sql, `SELECT message_id FROM message WHERE matter_id=? AND role='user' AND kind IN ('answer','skip')
    AND reply_to_message_id IS NOT NULL AND via IS NULL ORDER BY rowid`, matterId)
  return new Map(answers.map((item, i) => [text(item.message_id), i + 1]))
}

/** 了解清单中由 AI 整理的条目：状态、依据的消息与轮次（T-CHAT）。原话由前端按消息编号查看。 */
export function projectKnownNotes(sql: SqlExecutor, matterId: string) {
  const turns = answerTurns(sql, matterId)
  const notes: Record<string, { status: string; source?: string; turn?: number; carriedFromTopicRevision?: number }> = {}
  for (const item of rows(sql, `SELECT slot,note_status,source_message_id,carried_from_topic_revision FROM checklist_item
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status='confirmed' AND (origin='note' OR carried_from_topic_revision IS NOT NULL) AND (slot<>'routes' OR note_status IN ('none','unsure'))`, matterId)) {
    const source = text(item.source_message_id)
    notes[text(item.slot)] = { status: text(item.note_status) || 'answered', ...(source ? { source } : {}),
      ...(turns.has(source) ? { turn: turns.get(source) } : {}),
      ...(item.carried_from_topic_revision ? { carriedFromTopicRevision: Number(item.carried_from_topic_revision) } : {}) }
  }
  const reason = row(sql, `SELECT source_message_id FROM lab_reason WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND status='active' AND origin='user' AND source_message_id IS NOT NULL ORDER BY sort_order,reason_id LIMIT 1`, matterId)
  if (reason) {
    const source = text(reason.source_message_id)
    notes.reason = { status: 'answered', source, ...(turns.has(source) ? { turn: turns.get(source) } : {}) }
  }
  return notes
}

function profiles(sql: SqlExecutor, matterId: string): unknown[] {
  return rows(sql, 'SELECT * FROM profile_snapshot WHERE matter_id = ? ORDER BY selected_at, profile_id', matterId).map((item) => ({
    id: text(item.profile_id),
    text: text(item.text),
    category: text(item.category),
    ...(item.slot ? { slot: text(item.slot) } : {}),
    revision: Number(item.profile_revision_number ?? 1),
    created: Number(item.selected_at ?? 0),
    updated: Number(item.selected_at ?? 0),
  }))
}

function storedValue(json: unknown): LabValue {
  const value = options(json)
  return typeof value === 'string' || typeof value === 'number' ? value : null
}

export function projectControls(sql: SqlExecutor, matterId: string) {
  const conditions = rows(sql, `SELECT condition_id, in_lab, current_value, baseline_value FROM lab_condition WHERE matter_id=? AND topic_revision=${LAB_TOPIC}`, matterId)
  const values: Record<string, number | null> = {}
  const baseline: Record<string, LabValue> = {}
  for (const item of conditions) {
    if (item.current_value !== null || item.in_lab) values[text(item.condition_id)] = item.current_value === null ? null : Number(item.current_value)
    if (item.baseline_value !== null || item.in_lab) baseline[text(item.condition_id)] = item.baseline_value === null ? null : Number(item.baseline_value)
  }
  const metricKeys = new Set(sampleMetrics(sql, matterId).map(metric => metric.id))
  const variables = rows(sql, `SELECT * FROM lab_variable WHERE matter_id=? AND topic_revision=${LAB_TOPIC} ORDER BY sort_order,variable_id`, matterId)
    .filter(variable => variable.origin !== 'metric' || metricKeys.has(text(variable.metric_key)))
  const controls: Record<string, LabValue> = { ...values }
  const metrics: Record<string, number | null> = {}
  const custom: Record<string, unknown>[] = []
  for (const variable of variables) {
    const value = storedValue(variable.current_value_json)
    const initial = storedValue(variable.baseline_value_json)
    if (variable.origin === 'metric') {
      const key = text(variable.metric_key)
      metrics[key] = typeof value === 'number' ? value : null
      baseline['metric/' + key] = initial
      continue
    }
    const id = text(variable.variable_id)
    const spec = options(variable.spec_json)
    custom.push({ ...(spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {}),
      id, label: text(variable.label), kind: text(variable.kind), hint: text(variable.hint), initial, custom: true })
    controls[id] = value
    baseline[id] = initial
  }
  return { values, metrics, ...(conditions.length || variables.length ? { labV2: { custom, values: controls, baseline } } : {}) }
}

export function projectFacts(sql: SqlExecutor, matterId: string) {
  return Object.fromEntries(projectConditions(sql, matterId, "verified").map(item => [item.id, item]))
}

export function projectCorrections(sql: SqlExecutor, matterId: string) {
  const edits = rows(sql, `SELECT f.*,c.label FROM fact_correction f JOIN lab_condition c USING(condition_id)
    WHERE f.matter_id=? ORDER BY f.created_at,f.rowid`, matterId)
  const removed = rows(sql, "SELECT reason_id,text FROM lab_reason WHERE matter_id=? AND status='removed' ORDER BY removed_at,reason_id", matterId)
  return { corrections: edits.map(row => ({ id: row.correction_id, condition: row.condition_id, previous: row.previous_verified,
    previousValue: row.previous_current, value: row.new_value, undone: row.undone_at !== null })),
    audit: [...edits.filter(row => row.undone_at !== null).map(row => ({ id: 'undo:' + row.correction_id, text: '已撤销更正 · ' + row.label })),
      ...removed.map(row => ({ id: 'reason-removed:' + row.reason_id, text: '已取消理由 · ' + row.text }))] }
}

export interface SnapshotOptions {
  seq: number
  createdAt?: number
}

export function projectBoardCarry(sql: SqlExecutor, matterId: string): string[] {
  return rows(sql, `SELECT route_id AS id FROM (SELECT route_id FROM lab_route WHERE matter_id=? AND is_carried=1 ORDER BY sort_order,route_id)
    UNION ALL SELECT condition_id FROM (SELECT condition_id FROM lab_condition WHERE matter_id=? AND in_lab=1 AND is_carried=1 ORDER BY sort_order,condition_id)`,
    matterId, matterId).map(row => String(row.id))
}

export function projectConditions(sql: SqlExecutor, matterId: string, scope: 'ledger' | 'active' | 'verified' = 'ledger') {
  const basis = currentTopicRevision(sql, matterId)
  const filters = {
    ledger: `(in_lab = 1 OR status = 'candidate' AND reference_id IS NULL AND topic_revision=${CURRENT_TOPIC})`,
    active: 'in_lab = 1',
    verified: 'verified_value IS NOT NULL',
  }
  const effects = new Map<string, Record<string, unknown>[]>()
  for (const item of rows(sql, `SELECT e.* FROM condition_effect e JOIN lab_condition c USING(condition_id)
    WHERE c.matter_id=? ORDER BY e.condition_id,e.route_id,e.value`, matterId)) {
    const id = text(item.condition_id)
    const entries = effects.get(id) ?? []
    entries.push({ route: text(item.route_id), value: Number(item.value), effect: text(item.effect),
      note: text(item.note), origin: text(item.origin) })
    effects.set(id, entries)
  }
  return rows(sql, "SELECT * FROM lab_condition WHERE matter_id=? AND status<>'withdrawn' AND " + filters[scope] +
    ' ORDER BY sort_order,condition_id', matterId).map((item) => ({
    ...(Number(item.topic_revision) < basis ? { basedOnOldTopic: true } : {}),
    id: text(item.condition_id), label: text(item.label), values: [text(item.value_a), text(item.value_b)],
    ...(item.detail ? { detail: text(item.detail) } : {}), status: text(item.status), effects: effects.get(text(item.condition_id)) ?? [],
    ...(item.reference_id ? { ref: text(item.reference_id) } : {}),
    verified: item.verified_value === null ? null : Number(item.verified_value), revision: Number(item.revision ?? 1),
  }))
}

/** Snapshot and incremental progress describe the same board chain. */
export function projectGeneration(sql: SqlExecutor, matterId: string) {
  const steps = rows(sql, `SELECT chain_step,status FROM gen_task WHERE matter_id=? AND chain_id=(
    SELECT chain_id FROM gen_task WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND chain_id IS NOT NULL ORDER BY created_at DESC,task_id DESC LIMIT 1)
    ORDER BY created_at,task_id`, matterId, matterId)
  const active = row(sql, `SELECT 1 FROM gen_task WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND status IN ('pending','running','uncertain') LIMIT 1`, matterId)
  // A2 可有两批：同一步骤按“进行中 > 失败 > 完成”合并成一个状态。
  const weight = (status: string) => ['pending', 'running', 'uncertain'].includes(status) ? 3 : status === 'failed' ? 2 : status === 'completed' ? 1 : 0
  const generation: Record<string, string> = {}
  for (const step of steps) {
    const key = text(step.chain_step), status = text(step.status)
    if (!(key in generation) || weight(status) > weight(generation[key])) generation[key] = status
  }
  return { generating: Boolean(active), ...(steps.length ? { generation } : {}) }
}

export function projectReasons(sql: SqlExecutor, matterId: string) {
  const hasSampleMetrics = sampleMetrics(sql, matterId).length > 0
  const links = new Map<string, { condition: string; value: number }[]>()
  for (const item of rows(sql, `SELECT rc.* FROM reason_condition rc JOIN lab_reason r USING(reason_id)
    WHERE r.matter_id=? AND r.status='active' ORDER BY rc.condition_id`, matterId)) {
    const id = text(item.reason_id)
    if (!links.has(id)) links.set(id, [])
    links.get(id)!.push({ condition: text(item.condition_id), value: Number(item.holds_when_value) })
  }
  return rows(sql, `SELECT r.*,l.route_id AS active_route_id,rt.status='withdrawn' AS withdrawn_route,r.topic_revision<${CURRENT_TOPIC} AS old_topic
    FROM lab_reason r LEFT JOIN strata_node n ON n.node_id=r.node_id
    LEFT JOIN matter_route rt ON rt.route_id=r.route_id LEFT JOIN lab_route l ON l.route_id=r.route_id
    WHERE r.matter_id=? AND r.status='active' AND (n.node_id IS NULL OR n.visibility='visible' AND n.status<>'irrelevant')
    ORDER BY r.sort_order,r.reason_id`, matterId)
    .map(item => ({ id: text(item.reason_id), text: text(item.text), route: text(item.route_id), source: text(item.origin),
      ...(item.suggested_route_id ? { suggestedRouteId: text(item.suggested_route_id) } : {}),
      ...(item.old_topic ? { basedOnOldTopic: true } : {}),
      ...(!item.route_id || item.withdrawn_route ? { associationStatus: bool(item.withdrawn_route) ? '所属路线已撤回' as const : '待关联' as const } : {}),
      revision: Number(item.revision), links: links.get(text(item.reason_id)) ?? [], check: hasSampleMetrics ? text(item.check_kind) || undefined : undefined }))
}

export function projectPendingChanges(sql: SqlExecutor, matterId: string) {
  return rows(sql, `SELECT * FROM pending_change WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND status='pending' ORDER BY created_at,change_id`, matterId).map((item) => ({
    id: text(item.change_id), fromText: text(item.from_text), toText: text(item.to_text), quote: text(item.quote),
    ...(item.from_node_id ? { fromNodeId: text(item.from_node_id) } : {}),
    ...(item.from_reason_id ? { fromReasonId: text(item.from_reason_id) } : {}),
    sourceMessageId: text(item.source_message_id), status: text(item.status), revision: Number(item.revision ?? 1),
  }))
}

export function projectKnown(sql: SqlExecutor, matterId: string) {
  const checklist = rows(sql, `SELECT slot, value_text FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status = 'confirmed'`, matterId)
  const known: Record<string, string> = {}
  for (const item of checklist) if (text(item.slot) && item.slot !== 'routes') known[text(item.slot)] = text(item.value_text)
  const routes = projectRouteLedger(sql,matterId).filter(r => r.status === 'accepted' && !r.basedOnOldTopic)
  if (routes.length) known.routes = routes.map(r => r.label).join(' / ')
  const lean = routes.find(r => r.lean)
  if (lean) known.lean = lean.label
  const registeredReasons = rows(sql, `SELECT text FROM lab_reason WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND origin='user' AND status='active' AND source_message_id IS NOT NULL ORDER BY sort_order,reason_id`, matterId)
  if (registeredReasons.length) known.reason = [...new Set(registeredReasons.map(reason => text(reason.text)))].join(' / ')
  return known
}

export function projectDialogue(sql: SqlExecutor, matterId: string) {
  // A1.chat questions carry no slot; omit it rather than sending null.
  return rows(sql, `SELECT q.text AS question,a.text AS answer,q.slot FROM message a
    JOIN message q ON q.message_id=a.reply_to_message_id AND q.matter_id=a.matter_id
    WHERE a.matter_id=? AND a.topic_revision=${CURRENT_TOPIC} AND a.role='user' AND a.kind IN ('answer','skip') ORDER BY a.created_at,a.message_id`, matterId)
    .map(({ slot, ...entry }) => slot ? { ...entry, slot } : entry)
}

type LabInputs = Pick<Matter, 'clues' | 'routes' | 'conditions' | 'facts' | 'routeLedger' | 'labEntry' | 'labReady' | 'values' | 'metrics'
  | 'labV2' | 'reasons' | 'references' | 'boardCarry' | 'scenario'>

/** Current comparison inputs. Carry and ask don't read saved pins or replay the conversation. */
export function projectLabInputs(sql: SqlExecutor, matterId: string, state = row(sql, 'SELECT scenario,lab_ready FROM matter_state WHERE matter_id=?', matterId)!,
  conditionScope: 'ledger' | 'active' = 'ledger') {
  const routeLedger = projectRouteLedger(sql,matterId)
  return { scenario: state.scenario, clues: projectClues(sql,matterId), routeLedger, labEntry: routeEntry(routeLedger),
    routes: rows(sql, `SELECT l.route_id,r.label FROM lab_route l JOIN matter_route r USING(route_id)
      WHERE l.matter_id=? ORDER BY l.sort_order,l.route_id`,matterId).map(r => ({ id: text(r.route_id), text: text(r.label) })),
    conditions: projectConditions(sql,matterId,conditionScope), facts: projectFacts(sql,matterId), labReady: bool(state.lab_ready),
    ...projectControls(sql,matterId), reasons: projectReasons(sql,matterId), references: readActiveReferences(sql,matterId),
    boardCarry: projectBoardCarry(sql,matterId) } as unknown as LabInputs
}

export function projectLabCandidates(sql: SqlExecutor,matterId:string) {
  return rows(sql,`SELECT condition_id,label,value_a,value_b FROM lab_condition
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status<>'withdrawn' AND in_lab=0 AND reference_id IS NULL
    ORDER BY sort_order,condition_id`,matterId).map(c=>({id:text(c.condition_id),kind:'condition',text:text(c.label),
      valueA:text(c.value_a),valueB:text(c.value_b)}))
}

/** 03 §12 / 04 §3.2 的事项快照投影。T04a 提供基础字段与有条件的 clue 投影。 */
export function projectMatter(sql: SqlExecutor, matterId: string, seq: number, conditionScope: 'ledger' | 'active' = 'ledger'): Record<string, unknown> {
  const state = row(sql, 'SELECT * FROM matter_state WHERE matter_id = ?', matterId)
  if (!state) throw new Error('matter state missing')
  const geoV2 = projectGeo(sql, matterId)
  const pending = projectPendingChanges(sql, matterId)
  const candidates = projectLabCandidates(sql,matterId)
  return {
    id: matterId,
    seq,
    topicRevision: Number(state.topic_revision ?? 1),
    topicBasis: topicBasis(state),
    topic: text(state.topic),
    updated: Number(state.updated_at ?? 0),
    draft: !bool(state.is_saved),
    modelMode: text(state.model_mode) || 'live',
    known: projectKnown(sql, matterId),
    knownNotes: projectKnownNotes(sql, matterId),
    understanding: Number(state.understanding),
    understandingReason: text(state.understanding_reason),
    understandingEnough: bool(state.is_understanding_enough),
    profiles: profiles(sql, matterId),
    dialogue: projectDialogue(sql, matterId),
    messages: messages(sql, matterId),
    allowance: Number(state.turn_allowance ?? 20),
    loss: text(state.loss_note),
    cursor: 0,
    ...projectGeneration(sql, matterId),
    status: text(state.status_text),
    missingMaterial: bool(state.is_missing_material),
    ...projectLabInputs(sql, matterId, state, conditionScope),
    pins: readFrozenSnapshots(sql, matterId).map(snapshot => snapshot.pin),
    ...projectCorrections(sql, matterId),
    returnFromLab: bool(state.is_return_from_lab),
    ...(geoV2 ? { geoV2 } : {}),
    ...(pending.length ? { pendingChanges: pending } : {}),
    labCandidates: candidates,
  }
}

export function projectWorkspace(sql: SqlExecutor, userId: string, revision: number): Record<string, unknown> {
  const matters = rows(sql, `SELECT matter_id, title, scenario, entry, is_saved, updated_at, expires_at
    FROM matter WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, matter_id`, userId).map((item) => ({
    id: text(item.matter_id), topic: text(item.title), scenario: text(item.scenario), entry: text(item.entry),
    draft: !bool(item.is_saved), updated: Number(item.updated_at ?? 0),
    ...(item.expires_at === null ? {} : { expiresAt: Number(item.expires_at) }),
  }))
  const profiles = rows(sql, 'SELECT * FROM profile WHERE user_id = ? ORDER BY updated_at DESC, profile_id', userId).map((item) => ({
    id: text(item.profile_id), text: text(item.text), category: text(item.category), slot: text(item.slot) || undefined,
    created: Number(item.created_at), updated: Number(item.updated_at), revision: Number(item.revision ?? 1),
  }))
  const reflections = rows(sql, 'SELECT * FROM reflection WHERE user_id = ? ORDER BY updated_at DESC, reflection_id', userId).map((item) => ({
    id: text(item.reflection_id), matter: text(item.matter_id), version: text(item.version_id), topic: text(item.topic),
    text: text(item.text), created: Number(item.created_at), updated: Number(item.updated_at), revision: Number(item.revision ?? 1),
  }))
  const confidence: Record<string, string> = { high: '高', medium: '中', low: '低' }
  const versions = rows(sql, 'SELECT * FROM judgment_version WHERE user_id = ? ORDER BY saved_at DESC, version_id', userId).map((item): Version => {
    const frozen: Partial<Version> = JSON.parse(String(item.snapshot_json))
    return {
      id: text(item.version_id), number: Number(item.version_number), matter: text(item.matter_id), topic: text(item.title),
      time: Number(item.saved_at), stance: text(item.stance_text), confidence: confidence[text(item.confidence_level)] ?? '',
      uncertainty: frozen.uncertainty ?? '', experiment: frozen.experiment ?? null,
      next: text(item.next_step_text), reasons: frozen.reasons ?? [], conditions: frozen.conditions ?? [],
      clues: frozen.clues ?? [], pins: frozen.pins ?? [], profiles: frozen.profiles ?? [], known: frozen.known ?? {},
      references: frozen.references ?? [], evidence: (frozen.evidence ?? []).map((entry): VersionEvidence => ({
        evidenceId: entry.evidenceId, sourceId: entry.sourceId, cardStatus: entry.cardStatus, quote: entry.quote,
        title: entry.title, url: entry.url, publishedAt: entry.publishedAt, retrievedAt: entry.retrievedAt,
      })),
    }
  })
  const experiments = rows(sql, 'SELECT * FROM experiment_archive WHERE user_id = ? ORDER BY archived_at DESC, archive_id', userId).map((item) => ({
    conditions: [], values: {}, results: [], refs: [], ...JSON.parse(String(item.scenario_snapshot_json)),
    profiles: JSON.parse(String(item.profile_snapshots_json)), known: JSON.parse(String(item.known_conditions_json)),
    id: text(item.archive_id), matter: text(item.matter_id), name: text(item.name), topic: text(item.topic), time: Number(item.archived_at),
  }))
  return { demo: false, state: { revision, matters, versions, profiles, reflections, experiments }, scenarios: scenarioGuides }
}
