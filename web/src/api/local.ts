import { demoUnderstanding, topicQuestion } from '@prism/shared/domain/scenarios'
import { comparisonSignature, fallbackQuestion } from '@prism/shared/domain/rules'
import { labExplanationFallback, labExplanationKey, V2LabPlans, V2LabValues, V2LabVariables } from '@prism/shared/domain/lab'
import type { ChangeConfirmation, ChangeType } from '@prism/shared/domain/types'
import { admitDemoMatter } from './modelSettings'
import { ApiError } from './remote'
import { uid } from '../domain/id'
import type { PrismClient, Command, MatterEvent, Reply } from './client'
import type {
  Clue,
  Condition,
  Matter,
  Message,
  Question,
  Script,
  Slot,
  Version,
  Workspace,
} from '../domain/types'
import {
  allowed,
  changes,
  draftJudgment,
  judge,
  key,
  known,
  boardLimitText,
  canGenerateBoard,
  hasCurrentBoard,
  missingCoreSlots,
  progress,
  remapOption,
  sessionNotes,
  slots,
} from '../domain/rules'
import { scripts } from './fixtures'
import { overWire } from './wire'
import {
  carriedCondition, clone, configurationIssue, LabSnapshotError, findCondition, labFromBoard, recordSeenValues, remapReasonLinks, rememberOutsideLab, restoreLabConditions,
  rememberRemovedOptions, seedReasons, setValues, V2GeoState, V2LabConditionLimit as CONDITION_LIMIT, V2LabMakePin, V2LabPersist,
} from '../v2/labState'
import { V2ProfileForDecision, V2ProfileRetractSlot, V2ProfileState } from '../v2/profileState'

// v2：事项带 seq 与消息记录，和 v1 的本地数据不兼容，换一个键。
export const STORE = 'prismagent.demo.v2'
const INTRO = '我先问几个问题，弄清你的情况，再把线索整理成一张认知剖面。'
const week = 7 * 24 * 60 * 60 * 1000
function createMatter(topic: string, s: Script): Matter {
  const known: Matter['known'] = { topic }
  if (topic === s.prompt) {
    if (s.id === 'research') {
      known.routes = topic
      known.deadline = '八周后交初稿'
    } else known.experience = topic
  }
  const assessment = demoUnderstanding(0, topic, false)
  return {
    id: uid(),
    seq: 0,
    topicRevision: 1,
    topic,
    scenario: s.id,
    updated: Date.now(),
    draft: true,
    known,
    profiles: [],
    dialogue: [],
    messages: [
      { id: uid(), role: 'user', kind: 'answer', text: topic, done: true },
      { id: uid(), role: 'ai', kind: 'intro', text: '', done: false },
    ],
    understanding: assessment.understanding, understandingReason: assessment.understanding_reason, understandingEnough: assessment.enough,
    allowance: 20,
    loss: '',
    clues: [],
    cursor: 0,
    generating: false,
    status: '',
    routes: [],
    conditions: [],
    facts: {},
    labReady: false,
    values: {},
    metrics: Object.fromEntries(s.metrics.filter((x) => x.fixed === undefined).map((x) => [x.id, null])),
    reasons: [],
    seen: [],
    pins: [],
    corrections: [],
    audit: [],
    references: [],
    versionCount: 0,
    returnFromLab: false,
    boardCarry: [],
  }
}
export function seed(): Workspace {
  const topic = '上一次研究练习 · 资料准备'
  const v: Version = {
    id: 'sample-v1',
    number: 1,
    matter: 'sample-history',
    topic,
    time: Date.now() - 6 * 86400000,
    stance: '先用公开样本做一次小分析',
    reasons: [{ id: 'sample-reason', text: '我可以先测试字段和研究问题是否匹配' }],
    conditions: [{ id: 'prep', text: '能够取得字段说明' }],
    confidence: '中',
    next: '打开样本核对字段',
    clues: [
      { id: 'source', text: '核对样本字段' },
      { id: 'prep', text: '能够取得字段说明' },
    ],
    pins: [],
  }
  const v2: Version = {
    ...clone(v),
    id: 'sample-v2',
    number: 2,
    time: Date.now() - 3 * 86400000,
    stance: '先检查字段说明，再决定分析范围',
    conditions: [{ id: 'prep', text: '已拿到最新的字段说明' }],
    reasons: [...v.reasons, { id: 'scope', text: '不同年份需要先核对口径' }],
  }
  return { revision: 0, matters: [], profiles: [], versions: [v2, v] }
}
// Old undo notices used random IDs. Associate each surviving correction once, including
// when two conditions have the same label; discard notices whose source is already gone.
function migrateUndoNotices(m: Matter): boolean {
  const prefix = '已撤销更正 · '
  const legacy = (a: Matter['audit'][number]) => !a.id.startsWith('undo:') && a.text.startsWith(prefix)
  if (!m.audit.some(legacy)) return false
  const assigned = new Set(m.audit.map(a => a.id))
  const byLabel = new Map<string, string[]>()
  for (const edit of m.corrections) {
    if (!edit.undone || assigned.has('undo:' + edit.id)) continue
    const condition = edit.condition
    const label = m.conditions.find(c => c.id === condition)?.label ?? m.facts[condition]?.label ??
      scripts[m.scenario].conditions.find(c => c.id === condition)?.label ??
      m.references.flatMap(r => r.conditions.filter(c => r.id + '/' + c.id === condition))[0]?.text ??
      edit.previousClue?.text
    if (label === undefined) continue
    const ids = byLabel.get(label) ?? []
    ids.push(edit.id)
    byLabel.set(label, ids)
  }
  m.audit = m.audit.filter(a => {
    if (!legacy(a)) return true
    const id = byLabel.get(a.text.slice(prefix.length))?.shift()
    if (!id) return false
    a.id = 'undo:' + id
    return true
  })
  return true
}

type RevisionHighs = Record<string, number>
const revisionKey = (matter: string, condition?: string) => JSON.stringify(condition === undefined ? [matter] : [matter, condition])

function normalizeLocalState(state: Workspace, highs?: RevisionHighs): boolean {
  const saved = new Set(state.versions.map(v => v.matter))
  const now = Date.now()
  let changed = false
  const expired = new Set<string>()
  state.matters = state.matters.filter(m => {
    if (m.topicRevision === undefined) {
      m.topicRevision = 1
      m.seq++
      changed = true
    } else if (!Number.isSafeInteger(m.topicRevision) || m.topicRevision < 1) {
      throw Error('主张修订号无效。')
    }
    if (projectClueConditions(m)) { m.seq++; changed = true }
    // Capture legacy rows before expiry removes them on the first upgraded read.
    if (highs && reconcileRevisions(m, highs)) { m.seq++; changed = true }
    if (migrateUndoNotices(m)) { m.seq++; changed = true }
    const draft = !saved.has(m.id)
    if (m.draft !== draft) {
      m.draft = draft
      m.seq++
      changed = true
    }
    if (!draft || now - m.updated < week) return true
    changed = true
    expired.add(m.id)
    return false
  })
  if (expired.size && state.reflections) state.reflections = state.reflections.filter(r => !expired.has(r.matter))
  return changed
}
// Call while holding the store lock so cleanup cannot overwrite a newer commit.
function readLocalState() {
  const raw = localStorage.getItem(STORE)
  const {localRevisionHighs, ...workspace} = raw ? JSON.parse(raw) : seed()
  const highs: RevisionHighs = localRevisionHighs ?? {}
  const state: Workspace = workspace
  const changed = normalizeLocalState(state, highs)
  if (changed) state.revision++
  if (changed || !localRevisionHighs) saveLocalState(state, highs)
  return { state, highs, pending: prunePending(state) }
}
function saveLocalState(state: Workspace, highs: RevisionHighs) {
  // Keep tokens and data in one atomic write. Backups only serialize the workspace.
  localStorage.setItem(STORE, JSON.stringify({...state, localRevisionHighs:highs}))
}
export function readBackupSnapshot() {
  return withStoreLock(readLocalState)
}
export async function load(): Promise<Workspace> {
  return (await readBackupSnapshot()).state
}
function withStoreLock<T>(work: () => T): Promise<T> {
  return navigator.locks ? navigator.locks.request(STORE, async () => work()) : Promise.resolve().then(work)
}
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((f) => f())
if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key === STORE) notify()
  })
function transact(fn: (s: Workspace, highs: RevisionHighs) => string | undefined | void, restoring = false): Promise<Reply> {
  const run = () => {
    const {state:s, highs} = readLocalState()
    const before = new Map(s.matters.map((m) => [m.id, JSON.stringify(m)]))
    const live = new Map(s.matters.map(m => [m.id, projectedConditionIds(m)]))
    const message = fn(s, highs)
    // 事项内容有变化，seq 加一；订阅方据此去重与续传。
    for (const m of s.matters) {
      if (!restoring && before.get(m.id) === JSON.stringify(m)) continue
      projectClueConditions(m)
      reconcileRevisions(m, highs, live.get(m.id) ?? null, restoring)
      m.seq++
    }
    s.revision++
    saveLocalState(s, highs)
    prunePending(s)
    queueMicrotask(notify)
    return { state: s, message: message || undefined }
  }
  return withStoreLock(run)
}
/** 当前该回答的提示：最后一条提问 / 到上限 / 已补齐，且之后用户还没回答。 */
function prompt(m: Matter) {
  let i = m.messages.length - 1
  while (i >= 0 && !(m.messages[i].role === 'ai' && ['question', 'limit', 'complete'].includes(m.messages[i].kind)))
    i--
  if (i < 0 || m.messages.slice(i + 1).some((x) => x.role === 'user' && !x.via)) return undefined
  return m.messages[i]
}
// 助手解释的全文只由适配器保管，逐字吐进事项消息；刷新后从这里接着吐。
export const PENDING = STORE + '.pending'
// 旧版备份会带上整个缓存。仅保留仍在生成的解释，随正文删除或到期清除。
function prunePending(state: Workspace) {
  const raw = localStorage.getItem(PENDING)
  if (!raw) return {}
  const keep = pendingFor(state, raw)
  if (Object.keys(keep).length === 0) localStorage.removeItem(PENDING)
  else {
    const text = JSON.stringify(keep)
    if (text !== raw) localStorage.setItem(PENDING, text)
  }
  return keep
}
function pendingFor(state: Workspace, raw: string) {
  const pending = JSON.parse(raw)
  const keep: Record<string, string> = Object.create(null)
  for (const m of state.matters) for (const msg of m.messages) {
    if (msg.kind === 'explain' && !msg.done && Object.hasOwn(pending, msg.id)) keep[msg.id] = pending[msg.id]
  }
  return keep
}
function pendingText(id: string, text?: string) {
  const all: Record<string, string> = JSON.parse(localStorage.getItem(PENDING) || '{}')
  if (text === undefined) return all[id]
  all[id] = text
  localStorage.setItem(PENDING, JSON.stringify(all))
}
function explainText(m: Matter, question: string) {
  if (/上次|历史判断|保存.*判断/.test(question))
    return { text: '请打开认知时间机器，选择一条判断并确认引用。', history: true }
  const match = m.clues.find((n) => n.status !== '不相关' && question.includes(n.text))
  if (match) return { text: match.text + '。提出它的依据是「' + match.quote + '」。', history: false }
  if (m.labReady) {
    const plans = judge(m, scripts[m.scenario])
    return {
      text: plans
        .map(
          (p) =>
            p.route.text +
            '：' +
            p.reasons
              .map((r) => r.text + (r.state === 'yes' ? '，成立' : r.state === 'no' ? '，不成立' : ''))
              .join('；'),
        )
        .join('\n') + '\n这些都按你确认的条件计算，我不会替你改参数或做决定。',
      history: false,
    }
  }
  return {
    text:
      '围绕「' +
      m.topic +
      '」，原始主张是你说过的话，证据是找到的材料，隐含假设和盲点是我补充的，候选变量可以带进岔路。点开一层可以看到每条的依据。',
    history: false,
  }
}
function target(m: Matter, msg: Message, s: Script) {
  if (msg.kind === 'explain') return pendingText(msg.id) ?? msg.text
  if (msg.kind === 'intro') return INTRO
  if (msg.kind === 'question') {
    if (m.topic !== s.prompt) return fallbackQuestion(m.topic, known(m), msg.slot).title
    return msg.slot === 'topic' ? topicQuestion.title : s.questions.find((q) => q.slot === msg.slot)!.title
  }
  if (msg.kind === 'limit') return boardLimitText(canGenerateBoard(m))
  if (msg.kind === 'complete') return '已梳理完当前清单。'
  return msg.text
}
/** 保证对话末尾有一个有效的提示；已经知道的项不重复问。 */
function ensurePrompt(m: Matter, s: Script, prefer?: Slot) {
  const info = known(m)
  const questions: Question[] = m.topic === s.prompt ? [topicQuestion, ...s.questions]
    : [...new Set([...missingCoreSlots(info), 'reason' as const, ...(prefer ? [prefer] : [])])].map(slot => {
      const { title, why } = fallbackQuestion(m.topic, info, slot)
      return { slot, title, why, choices: [] }
    })
  const missing = questions.filter((q) => !info[q.slot])
  if (!missing.length && !m.understandingEnough) missing.push(questions.find(q => q.slot === 'reason')!)
  const cur = prompt(m)
  const limit = m.dialogue.length >= m.allowance
  const want = prefer && questions.find((q) => q.slot === prefer)
  if (cur && !(want && cur.slot !== prefer)) {
    if (limit ? cur.kind === 'limit' : missing.length ? cur.kind === 'question' && missing.some((q) => q.slot === cur.slot) : cur.kind === 'complete')
      return
    // 被替换的提示若还没说完，补全文字，避免留下半句话。
    if (!cur.done) {
      cur.text = target(m, cur, s)
      cur.done = true
    }
  }
  const msg: Message = { id: uid(), role: 'ai', kind: 'complete', text: '', done: false }
  if (limit) msg.kind = 'limit'
  else if (want || missing.length) {
    const q = want || [...missing].sort(
      (a, b) =>
        m.dialogue.filter((x) => x.slot === a.slot).length -
        m.dialogue.filter((x) => x.slot === b.slot).length,
    )[0]
    Object.assign(msg, {
      kind: 'question',
      slot: q.slot,
      why: q.why,
      ...(q.choices.length ? { options: {
        multi: !!q.multi,
        items: q.choices.map((text) => ({ text, alone: q.alone?.includes(text) || undefined })),
      } } : {}),
    })
  }
  m.messages.push(msg)
}
function note(m: Matter, text: string) {
  m.messages.push({ id: uid(), role: 'ai', kind: 'note', text, done: true })
}
// “刚更新”由前端比较前后结果自己标出，这里只负责改数据并重算当前情景。
function markChanges(m: Matter, _s: Script, fn: () => void) {
  fn()
  setValues(m, m.values)
}
// Old local data stored edits and undos before condition revisions were projected.
function historicalRevision(m: Matter, id: string): number {
  return m.corrections.reduce((revision, edit) =>
    edit.condition === id ? revision + (edit.undone ? 2 : 1) : revision, 1)
}

function conditionRevision(m: Matter, id: string): number {
  return m.conditions.find(c => c.id === id)?.revision ?? m.facts[id]?.revision ??
    m.clues.find(n => n.condition === id)?.conditionRevision ?? historicalRevision(m, id)
}

function correctionRevision(m: Matter, id: string, highs: RevisionHighs) {
  const current = conditionRevision(m, id)
  const high = highs[revisionKey(m.id, id)]
  // A template-only command can recreate a fact before a lab row or clue exists.
  return high !== undefined && !projectedConditionIds(m).has(id) ? Math.max(current, high + 1) : current
}

function checkConditionRevision(current: number, expected?: number): number {
  if (expected === undefined || !Number.isSafeInteger(expected) || expected < 0)
    throw new ApiError(400, {code:'INVALID_ARGUMENT', message:'缺少有效的条件修订号。'})
  if (expected !== current)
    throw new ApiError(409, {code:'REVISION_CONFLICT', message:'条件已更新', details:{currentRevision:current}})
  return current
}

function projectClueConditions(m: Matter): boolean {
  let changed = false
  // Directly configured, referenced and legacy facts can exist without a linked clue.
  for (const row of [...m.conditions, ...Object.values(m.facts)]) {
    if (row.revision === undefined) { row.revision = conditionRevision(m, row.id); changed = true }
    if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw Error('条件修订号无效。')
  }
  const projected = new Map<string, Clue>()
  for (const n of m.clues) {
    if (n.condition && n.conditionOptions && n.conditionLabel !== undefined) projected.set(n.condition, n)
  }
  for (const n of m.clues) {
    const id = n.condition
    if (!id) continue
    const lab = m.conditions.find(c => c.id === id)
    const fact = m.facts[id]
    const row = lab ?? fact
    const source = projected.get(id) ?? n
    const revision = lab?.revision ?? fact?.revision ?? source.conditionRevision ?? row?.revision ?? historicalRevision(m, id)
    if (lab && fact && (fact.label !== lab.label || fact.revision !== revision ||
        fact.values[0] !== lab.values[0] || fact.values[1] !== lab.values[1])) {
      Object.assign(fact, {label:lab.label, values:[...lab.values], revision})
      changed = true
    }
    const template = scripts[m.scenario].conditions.find(c => c.id === id)
    const original = !row && source.conditionLabel === undefined && n.status === '已改'
      ? scripts[m.scenario].clues.find(c => c.id === n.id) : undefined
    const label = row?.label ?? source.conditionLabel ?? (original && n.text !== original.text ? n.text : template?.label) ?? n.text
    const options = row?.values ?? m.labV2?.retiredOptions?.[id] ?? source.conditionOptions ?? template?.values ?? ['成立', '不成立']
    if (n.conditionRevision === revision && n.conditionLabel === label &&
        n.conditionOptions?.[0] === options[0] && n.conditionOptions?.[1] === options[1]) continue
    n.conditionRevision = revision
    n.conditionLabel = label
    n.conditionOptions = [...options]
    projected.set(id, n)
    changed = true
  }
  return changed
}

// Keep the revision on the remaining node even when undo removes the last verified fact.
function setConditionRevision(m: Matter, id: string, revision: number): number {
  const lab = m.conditions.find(c => c.id === id)
  const fact = m.facts[id]
  const nodes = m.clues.filter(n => n.condition === id)
  if (!Number.isSafeInteger(revision)) throw Error('条件修订号已达上限。')
  const setup = m.setup?.conditions.find(c => c.id === id)
  if (setup) setup.revision = revision
  if (lab) lab.revision = revision
  if (fact) fact.revision = revision
  for (const n of nodes) n.conditionRevision = revision
  return revision
}
function projectedConditionIds(m: Matter): Set<string> {
  return new Set([
    ...m.conditions.map(c => c.id),
    ...Object.keys(m.facts),
    ...m.clues.flatMap(n => n.condition ? [n.condition] : []),
  ])
}

// Missing IDs retain their last issued revision here even after deletion or import.
function reconcileRevisions(m: Matter, highs: RevisionHighs, previouslyLive?: Set<string> | null, restoring = false): boolean {
  let changed = false
  function reserve(key: string, current: number, reappeared: boolean) {
    const high = highs[key]
    let revision = current
    if (high !== undefined) {
      if (restoring) revision = Math.max(high, current) + 1
      else revision = Math.max(current, high + (reappeared ? 1 : 0))
    }
    if (!Number.isSafeInteger(revision) || revision < 1) throw Error('修订号无效或已达上限。')
    if (revision !== current) changed = true
    highs[key] = revision
    return revision
  }
  m.topicRevision = reserve(revisionKey(m.id), m.topicRevision, previouslyLive === null)
  const live = projectedConditionIds(m)
  for (const id of live) {
    const current = conditionRevision(m, id)
    const revision = reserve(revisionKey(m.id, id), current, previouslyLive !== undefined && !previouslyLive?.has(id))
    if (revision !== current) setConditionRevision(m, id, revision)
  }
  // Old clients kept some retired conditions only in correction history.
  const retired = new Map<string, number>()
  for (const edit of m.corrections) if (!live.has(edit.condition)) {
    retired.set(edit.condition, (retired.get(edit.condition) ?? 1) + (edit.undone ? 2 : 1))
  }
  for (const [id, revision] of retired) {
    const key = revisionKey(m.id, id)
    highs[key] = Math.max(highs[key] ?? 0, revision)
  }
  return changed
}

function revoke(m: Matter, id: string, s: Script) {
  const linked = [...m.conditions, ...Object.values(m.facts), ...m.setup?.conditions ?? []]
  const removedIds = new Set(linked.filter(c => c.ref === id).map(c => c.id))
  for (const clue of m.clues) if (clue.ref === id && clue.condition) removedIds.add(clue.condition)
  if (m.setup) m.setup.conditions = m.setup.conditions.filter((c) => c.ref !== id)
  m.references = m.references.filter((r) => r.id !== id)
  m.clues = m.clues.filter((n) => n.ref !== id)
  for (const [key, fact] of Object.entries(m.facts)) if (fact.ref === id) delete m.facts[key]
  markChanges(m, s, () => {
    const removed = m.conditions.filter(c => c.ref === id)
    const removedLabels = removed.map(c => c.label)
    const removedAudits = new Set(m.corrections
      .filter(c => removedIds.has(c.condition) || c.condition.startsWith(id + '/'))
      .map(c => 'undo:' + c.id))
    m.audit = m.audit.filter(a => !removedAudits.has(a.id))
    m.corrections = m.corrections.filter(c => !removedAudits.has('undo:' + c.id))
    for (const reason of m.reasons) {
      remapReasonLinks(reason, link => removedIds.has(link.condition) || link.condition.startsWith(id + '/') ? null : link.value)
    }
    for (const record of [m.labV2?.baseline, m.labV2?.retiredOptions, m.labV2?.retiredValues, m.labV2?.retiredRevisions]) {
      if (!record) continue
      for (const key of Object.keys(record)) if (removedIds.has(key) || key.startsWith(id + '/')) delete record[key]
    }
    m.conditions = m.conditions.filter((c) => c.ref !== id)
    if (removedLabels.some((label) => m.known.limit?.includes(label))) {
      if (m.conditions.length) m.known.limit = m.conditions.map((c) => c.label).join(' / ')
      else delete m.known.limit
    }
    m.routes = m.routes.filter((r) => r.id !== id)
    if (!m.conditions.length) m.labReady = false
  })
}
function validConfig(m: Matter, routes: Matter['routes'], conditions: Condition[]) {
  if (conditions.some(c => !Array.isArray(c?.values) || c.values.length !== 2 ||
      typeof c.values[0] !== 'string' || typeof c.values[1] !== 'string')) {
    throw new ApiError(400, {code:'INVALID_ARGUMENT', message:'请为条件提供两个选项。', details:{field:'conditions'}})
  }
  const issue = configurationIssue(routes, conditions)
  if (issue?.reason) throw new ApiError(422, {code:'RULE_VIOLATION', message:'请确认两至三条路和一至八个条件。', details:issue})
  if (issue?.field) throw new ApiError(400, {code:'INVALID_ARGUMENT', message:'请填写不同的名称及两种有效情况，来源编号也须互异。', details:issue})
  m.routes = clone(routes)
  const lab = m.labV2 ??= {custom:[], values:{}, baseline:{}}
  rememberRemovedOptions(m, conditions)
  const before = m.conditions
  const currentValues: Matter['values'] = {}
  m.conditions = conditions.map(c => {
    const fact = m.facts[c.id]
    const node = m.clues.find(n => n.condition === c.id)
    const previous = m.conditions.find(row => row.id === c.id) ?? fact ?? (node && findCondition(node, scripts[m.scenario]))
    const oldOptions = previous?.values ?? lab.retiredOptions?.[c.id]
    const optionsChanged = oldOptions && (oldOptions[0] !== c.values[0] || oldOptions[1] !== c.values[1])
    const changed = optionsChanged || previous && previous.label !== c.label
    const revision = Math.max(conditionRevision(m, c.id), lab.retiredRevisions?.[c.id] ?? 0) + (changed ? 1 : 0)
    if (lab.retiredOptions) delete lab.retiredOptions[c.id]
    if (lab.retiredRevisions) delete lab.retiredRevisions[c.id]
    if (optionsChanged || !oldOptions) {
      const linkOptions = oldOptions ?? scripts[m.scenario].conditions.find(row => row.id === c.id)?.values
      for (const reason of m.reasons) {
        remapReasonLinks(reason, link => link.condition === c.id ? remapOption(link.value, linkOptions, c.values) : link.value)
      }
      for (const edit of m.corrections) {
        if (edit.condition !== c.id) continue
        for (const field of ['value', 'previous', 'previousValue'] as const) {
          const old = edit[field]
          // NULL was already unset; -1 remains unavailable across later configurations.
          if (old !== null) edit[field] = remapOption(old, oldOptions, c.values) ?? -1
        }
      }
    }
    const verified = remapOption(fact?.verified ?? null, oldOptions, c.values)
    const stored = Object.hasOwn(m.values, c.id) ? m.values : lab.retiredValues ?? {}
    const hadCurrent = Object.hasOwn(stored, c.id)
    const oldCurrent = hadCurrent ? stored[c.id] : fact?.verified ?? null
    if (lab.retiredValues) delete lab.retiredValues[c.id]
    const current = hadCurrent || fact ? remapOption(oldCurrent, oldOptions, c.values) : 0
    // Older workspaces may not have captured the initial lab value yet.
    const baseline = oldOptions && Object.hasOwn(lab.baseline, c.id)
      ? remapOption(lab.baseline[c.id], oldOptions, c.values) : current
    lab.baseline[c.id] = baseline
    currentValues[c.id] = current
    if (fact && verified === null) delete m.facts[c.id]
    else if (fact) Object.assign(fact, {label:c.label, values:[...c.values], verified, revision})
    return {...clone(c), verified, revision}
  })
  m.known.routes = m.routes.map((r) => r.text).join(' / ')
  m.known.limit = m.conditions.map((c) => c.label).join(' / ')
  m.labReady = true
  m.values = currentValues
  if (before.length !== m.conditions.length || before.some(old => !m.conditions.some(c => c.id === old.id &&
      c.values[0] === old.values[0] && c.values[1] === old.values[1]))) {
    m.seen = m.seen.flatMap(entry => {
      // Legacy cache keys are sorted arrays of [condition ID, ordinal].
      let values: Matter['values']
      try { values = Object.fromEntries(JSON.parse(entry)) } catch { return [] }
      if (Object.keys(values).length !== m.conditions.length) return []
      for (const c of m.conditions) {
        const source = before.find(old => old.id === c.id)
        if (!source || !Object.hasOwn(values, c.id)) return []
        if (values[c.id] === null) continue
        const mapped = remapOption(values[c.id], source.values, c.values)
        if (mapped === null) return []
        values[c.id] = mapped
      }
      return [key(values)]
    })
  }
  recordSeenValues(m)
  seedReasons(m, scripts[m.scenario])
}
/** 岔路最多同时比较的两值条件个数（队友 v2：由 2 放宽到 8；演示场景默认仍是 2 个） */
export { CONDITION_LIMIT }
function labSnapshotReply<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if (!(error instanceof LabSnapshotError)) throw error
    if (error.reason === 'not_found') {
      throw new ApiError(404, {code:'NOT_FOUND', message:error.message})
    }
    throw new ApiError(422, {code:'RULE_VIOLATION', message:error.message, details:{reason:error.reason}})
  }
}

export function apply(s: Workspace, cmd: Command, id: string | null, expectedRevision?: number, highs: RevisionHighs = {}): string | void {
  const m = s.matters.find((x) => x.id === id)
  // 队友 v2 新增的三组命令：剖面进度、个人中心、实验室
  if (cmd.type === 'geoBegin' || cmd.type === 'geoVisit' || cmd.type === 'geoAnnotate') {
    if (!m) throw Error('事项已过期或删除，请返回首屏。')
    return V2GeoState(m, cmd)
  }
  if (cmd.type.startsWith('profile') && cmd.type !== 'profile') {
    const message = V2ProfileState(s, cmd)
    if (cmd.type === 'profileImport') normalizeLocalState(s)
    return message
  }
  if (cmd.type.startsWith('lab') && cmd.type !== 'labFromBoard') return labSnapshotReply(() => V2LabPersist(s, m, cmd, m && scripts[m.scenario]))
  switch (cmd.type) {
    case 'start': {
      const scenario = cmd.scenario
      const next = createMatter(cmd.topic.trim(), scripts[scenario])
      if (!next.topic) throw Error('请先写下正在考虑的问题。')
      next.profiles = V2ProfileForDecision(s.profiles, next.topic, cmd.selectedProfileIds)
      ensurePrompt(next, scripts[scenario])
      admitDemoMatter(s)
      s.matters.unshift(next)
      return
    }
    case 'profile': {
      if (!cmd.text.trim()) throw Error('请填写个人资料。')
      const entry = { id: cmd.id ?? uid(), text: cmd.text.trim(), slot: cmd.slot }
      s.profiles = [...s.profiles.filter((p) => p.id !== entry.id), entry]
      return '已存为我的个人资料'
    }
    case 'removeProfile':
      s.profiles = s.profiles.filter((p) => p.id !== cmd.id)
      return
    case 'deleteDraft': {
      const draft = s.matters.find(x => x.id === cmd.id)
      if (!draft) throw Error('事项已过期或删除。')
      if (!draft.draft) throw Error('请先删除此事项的已保存版本。')
      s.matters = s.matters.filter(x => x.id !== cmd.id)
      s.reflections = s.reflections?.filter(r => r.matter !== cmd.id)
      return
    }
    case 'reset': {
      const fresh = seed()
      s.matters = fresh.matters
      s.versions = fresh.versions
      s.profiles = fresh.profiles
      s.experiments = []
      localStorage.removeItem(PENDING)
      return '本地数据已重置'
    }
    case 'deleteVersion':
    case 'deleteSeries': {
      const deleted = s.versions
        .filter((v) => (cmd.type === 'deleteVersion' ? v.id === cmd.id : v.matter === cmd.id))
      const removed = new Set(deleted.map(v => v.id))
      const affected = new Set(deleted.map(v => v.matter))
      for (const matter of s.matters)
        for (const r of [...matter.references])
          if (removed.has(r.version)) revoke(matter, r.id, scripts[matter.scenario])
      s.versions = s.versions.filter(v => !removed.has(v.id))
      s.reflections = s.reflections?.filter(r => !r.version || !removed.has(r.version))
      for (const v of s.versions) affected.delete(v.matter)
      for (const matter of s.matters) if (affected.has(matter.id)) {
        matter.draft = true
        matter.updated = Date.now()
      }
      return
    }
  }
  if (!m) throw Error('事项已过期或删除，请返回首屏。')
  const script = scripts[m.scenario]
  m.updated = Date.now()
  switch (cmd.type) {
    case 'carryToExplore': {
      // 从岔路回到勘探：已填的路和条件作为已了解项带回，不重复问。
      m.returnFromLab = true
      m.understandingEnough = false
      if (m.setup) {
        const roads = m.setup.routes.map((r) => r.text.trim()).filter(Boolean)
        const conditions = m.setup.conditions.map((c) => c.label.trim()).filter(Boolean)
        if (roads.length) m.known.routes = roads.join(' / ')
        if (conditions.length) m.known.limit = conditions.join(' / ')
      }
      if (m.known.routes || m.known.limit)
        note(m, '你在认知岔路里填的路和条件已经带回来了，不会重复问。')
      ensurePrompt(m, script)
      return
    }
    case 'assist': {
      if (cmd.mode==='effects') throw Error('AI 补全需要联网。')
      const said = cmd.text.trim()
      if (!said) throw Error('请先写点什么。')
      const log = (role: Message['role'], text: string, extra: Partial<Message> = {}) =>
        m.messages.push({
          id: uid(),
          role,
          kind: role === 'user' ? 'answer' : 'note',
          text,
          done: true,
          via: 'assistant',
          place: cmd.place,
          ...extra,
        })
      const routeId = 'routeId' in cmd ? cmd.routeId : undefined
      const variables = routeId && V2LabVariables(m, script)
      const plan = variables && m.labReady
        ? V2LabPlans(m, script, variables, V2LabValues(m, variables)).find(plan => plan.route.id === routeId)
        : undefined
      if (routeId && !plan) throw Error('路线结果已变化，请查看最新的实验结果。')
      log('user', said, { assistMode: cmd.mode })
      if (cmd.mode === 'ask' || /上次.*判断|用.*历史判断/.test(said)) {
        const answer = plan ? { text: '程序结果：' + plan.feasibility + '。', history: false } : explainText(m, said)
        const id = uid()
        const explanation = labExplanationFallback(plan)
        delete (explanation as Partial<typeof explanation>).fallback
        pendingText(id, answer.text)
        log('ai', '', { id, kind: 'explain', done: false, assistMode: 'ask', explanation,
          labAsk: plan ? { routeId: plan.route.id, signature: labExplanationKey(plan) } : undefined,
          action: answer.history ? 'history' : undefined })
        return
      }
      const reply =
        cmd.mode === 'fact'
          ? apply(s, { type: 'factText', text: said }, id, undefined, highs)
          : cmd.place === 'lab'
            ? apply(s, { type: 'addCondition', text: said }, id)
            : apply(s, { type: 'addClue', text: said, kind: 'kind' in cmd ? cmd.kind ?? '可能原因' : '可能原因' }, id)
      log('ai', reply || '已记录。')
      return reply || undefined
    }
    case 'askSlot':
      if (m.dialogue.length >= m.allowance) m.allowance = m.dialogue.length + 1
      ensurePrompt(m, script, cmd.slot)
      return
    case 'answer':
      if (m.dialogue.length >= m.allowance) throw Error('本轮问答已到上限，请先选择继续或停止。')
      m.dialogue.push({ question: cmd.question, answer: cmd.text, slot: cmd.slot })
      m.messages.push({
        id: uid(),
        role: 'user',
        kind: cmd.skip ? 'skip' : 'answer',
        text: cmd.text,
        done: true,
      })
      if (!cmd.skip && cmd.slot) m.known[cmd.slot] = cmd.text
      const assessment = demoUnderstanding(progress(m), cmd.skip ? '' : cmd.text, missingCoreSlots(known(m)).length === 0)
      m.understanding = assessment.understanding
      m.understandingReason = assessment.understanding_reason
      m.understandingEnough = canGenerateBoard(m)
      m.loss = ''
      ensurePrompt(m, script)
      return
    case 'editClaim': {
      const text = cmd.text.trim()
      if (!text) throw Error('请填写正在决定的事。')
      if (expectedRevision !== undefined && expectedRevision !== m.topicRevision) {
        throw new ApiError(409, {code:'REVISION_CONFLICT', message:'主张已更新', details:{currentRevision:m.topicRevision}})
      }
      if (!Number.isSafeInteger(m.topicRevision + 1)) throw Error('主张修订号已达上限。')
      m.topicRevision++
      if (cmd.changeType === 'decision') {
        const before = m.topicBasis
        m.topicBasis = {revision:m.topicRevision,needsReframe:true,
          boardBasedOnOldTopic:!!(before?.boardBasedOnOldTopic || m.clues.length),
          labBasedOnOldTopic:m.labReady}
        m.known = { limit:m.known.limit, deadline:m.known.deadline, experience:m.known.experience }
      }
      m.topic = text
      m.known.topic = text
      m.understandingReason = ''
      m.understandingEnough = false
      return '已更新当前事项的主张'
    }
    case 'reframeTopic':
      if (m.topicBasis?.needsReframe) {
        m.topicBasis = {...m.topicBasis, needsReframe:false}
        m.understanding = 0
        m.messages.push({ id:uid(), role:'ai', kind:'question', text:'针对现在的问题，你想比较哪些选择？', done:true })
      }
      return
    case 'undoAnswer': {
      // 回到最近一次回答之前：去掉回答和它引出的下一题，原问题重新等待回答。
      const last = m.dialogue.at(-1)
      if (!last) throw Error('还没有可以撤回的回答。')
      let at = m.messages.length - 1
      while (at >= 0 && !(m.messages[at].role === 'user' && !m.messages[at].via && (m.messages[at].kind === 'answer' || m.messages[at].kind === 'skip'))) at--
      if (!last || at < 0) throw Error('还没有可以撤回的回答。')
      if (m.messages.slice(at + 1).some((x) => x.role === 'user')) throw Error('只能撤回最近一次回答。')
      const answered = m.messages[at]
      m.messages.splice(at)
      m.dialogue.pop()
      if (answered.kind === 'answer' && last.slot) delete m.known[last.slot]
      m.understandingEnough = false
      m.understandingReason = ''
      m.loss = ''
      ensurePrompt(m, script)
      return
    }
    case 'retractAnswer':
      delete m.known[cmd.slot]
      m.profiles = V2ProfileRetractSlot(m, cmd.slot)
      m.understandingEnough = false
      m.understandingReason = ''
      m.loss = '已撤回「' + slots[cmd.slot] + '」，了解清单已重新计算。'
      note(m, m.loss)
      ensurePrompt(m, script)
      return
    case 'continueChat':
      if (m.dialogue.length < m.allowance) throw Error('当前问答尚未到达上限。')
      m.allowance += 20
      ensurePrompt(m, script)
      return
    case 'detachProfile':
      m.profiles = m.profiles.filter((p) => p.id !== cmd.id)
      m.understandingEnough = false
      m.understandingReason = ''
      ensurePrompt(m, script)
      return
    case 'board':
      if (!hasCurrentBoard(m) && !canGenerateBoard(m))
        throw Error('请先补充对话，再生成认知剖面。')
      m.generating = m.cursor < script.clues.length
      if (!m.status) m.status = '正在整理你的原话…'
      return
    case 'addClue':
      m.clues.push({
        id: uid(),
        text: cmd.text,
        depth: cmd.kind === '可能没想到' ? '深层' : '中层',
        kind: cmd.kind,
        explicit: true,
        source: 'user',
        quote: cmd.text,
        links: [],
        materials: [],
        status: '已认可',
        picked: false,
      })
      return '已添加线索'
    case 'material': {
      const n =
        m.clues.find((x) => x.status !== '不相关' && x.kind === '可能没想到') ??
        m.clues.find((x) => x.status !== '不相关')
      if (n)
        n.materials.push({
          id: uid(),
          source: cmd.text,
          status: /^https?:/.test(cmd.text) ? '仅链接' : '用户转述',
          supports: '你在本事项提供的补充线索',
          limit: '仍需核对原文与适用范围',
        })
      return '已附到「' + (n?.text ?? '') + '」'
    }
    case 'clue': {
      const n = m.clues.find((x) => x.id === cmd.id)
      if (!n) return
      if (cmd.op === 'remove') {
        if (n.ref) {
          revoke(m, n.ref, script)
          return
        }
        n.status = '不相关'
        n.picked = false
        m.routes = m.routes.filter((r) => r.id !== n.id)
        const remaining = m.conditions.filter((c) => c.id !== (n.condition || n.id))
        rememberRemovedOptions(m, remaining)
        m.conditions = remaining
        if (m.routes.length < 2 || !m.conditions.length) m.labReady = false
        setValues(m, m.values)
      }
      if (cmd.op === 'edit' && cmd.text?.trim()) {
        n.text = cmd.text.trim()
        n.status = '已改'
        const r = m.routes.find((r) => r.id === n.id)
        if (r) r.text = n.text
        const c = m.conditions.find((c) => c.id === (n.condition || n.id))
        if (c) c.label = n.text
        if (n.condition) {
          const fact = m.facts[n.condition]
          const setup = m.setup?.conditions.find(c => c.id === n.condition)
          if (fact) fact.label = n.text
          if (setup) setup.label = n.text
          for (const linked of m.clues) if (linked.condition === n.condition) linked.conditionLabel = n.text
        }
      }
      if (cmd.op === 'accept') {
        n.explicit = true
        if (n.status === '候选') n.status = '已认可'
      }
      if (cmd.op === 'pick') {
        n.picked = !n.picked
        if (n.picked && n.status === '候选') n.status = '已认可'
        else if (!n.picked && !n.explicit && n.status === '已认可' && !n.ref) n.status = '候选'
      }
      return
    }
    case 'labFromBoard':
      return labFromBoard(m, script)
    case 'addCondition':
      if (!cmd.text.trim() || m.conditions.length >= CONDITION_LIMIT)
        throw Error('最多可同时比较八个两值条件。')
      if (m.conditions.some((c) => c.label === cmd.text.trim())) throw Error('该条件已经存在。')
      markChanges(m, script, () => {
        m.conditions.push({
          id: uid(),
          label: cmd.text.trim(),
          values: ['成立', '不成立'],
          verified: null,
        })
      })
      return '已添加条件'
    case 'setup':
      if (!('routes' in cmd)) throw Error('路线台账需要联网。')
      m.setup = { routes: clone(cmd.routes), conditions: clone(cmd.conditions) }
      return
    case 'configure':
      if (!('routes' in cmd)) throw Error('路线台账需要联网。')
      delete m.setup
      validConfig(m, cmd.routes, cmd.conditions)
      return
    case 'switch':
      // 「运行实验」与情景地图都走这里：由程序按确认的条件重算，不调用模型。
      if (cmd.metrics) m.metrics = { ...m.metrics, ...cmd.metrics }
      if (allowed(m.conditions, cmd.values)) setValues(m, cmd.values)
      return
    case 'linkReason': {
      if (!m.routes.some(route => route.id === cmd.routeId))
        throw new ApiError(400, {code:'INVALID_ARGUMENT', message:'请选择本事项已确认的路线。', details:{field:'routeId'}})
      const reason = m.reasons.find(row => row.id === cmd.reasonId)
      const preview = m.setup?.unassociatedReasons?.find(row => row.id === cmd.reasonId)
      if (!reason && !preview) throw new ApiError(404, {code:'NOT_FOUND', message:'找不到这条理由。'})
      const revision = reason?.revision ?? preview?.revision ?? 1
      if (expectedRevision !== revision)
        throw new ApiError(409, {code:'REVISION_CONFLICT', message:'理由已被修改，请刷新后重试。', details:{currentRevision:revision}})
      markChanges(m,script,() => {
        if (reason) {
          reason.route = cmd.routeId
          reason.revision = revision + 1
          delete reason.associationStatus
        } else if (preview) {
          const node = m.clues.find(clue => clue.id === preview.id)
          m.reasons.push({id: preview.id, text: preview.text, source: node?.source === 'ai' ? 'node' : 'user',
            route: cmd.routeId, links: [], revision: revision + 1})
        }
        if (preview && m.setup?.unassociatedReasons) {
          m.setup.unassociatedReasons = m.setup.unassociatedReasons.filter(row => row.id !== preview.id)
        }
      })
      return '已归到路线'
    }
    case 'reason': {
      const r = m.reasons.find((x) => x.id === cmd.id)
      if (!r) return
      if (cmd.op === 'remove') {
        m.reasons = m.reasons.filter((x) => x.id !== cmd.id)
        m.audit.push({ id: 'reason-removed:' + cmd.id, text: '已取消理由 · ' + r.text })
        return '已取消这条理由'
      }
      if (cmd.value !== undefined && cmd.value !== 0 && cmd.value !== 1)
        throw new ApiError(400, {code:'INVALID_ARGUMENT', message:'请选择有效的理由成立值。', details:{field:'value'}})
      r.check = undefined
      r.revision = (r.revision ?? 1) + 1
      r.links = cmd.condition ? [{ condition: cmd.condition, value: cmd.value ?? 0 }] : []
      return '已改挂'
    }
    case 'pin':
      labSnapshotReply(() => V2LabMakePin(m, script, undefined, cmd.base))
      return
    case 'factText': {
      const content = cmd.text.trim()
      if (!content) throw Error('请填写要补充的事实。')
      const proposed = script.conditions.find((c) =>
        m.scenario === 'career'
          ? c.id === 'access'
            ? /带教|人带|导师带|带我/.test(content)
            : /跨岗|参与项目/.test(content)
          : c.id === 'access'
            ? /样本渠道|招募|受访者/.test(content)
            : /字段/.test(content),
      )
      if (proposed && !/[？?]|不确定|可能|还要问|听说/.test(content)) {
        const negative = /没|无人|尚无|尚未|不能|无法|缺失|缺少|不齐|不足|不带|不允许/
        const positive = /已有|可以|已安排|确认有|有.{0,4}带|齐全|齐备|拿到|找到了/
        if (negative.test(content) || positive.test(content)) {
          const node = m.clues.find(n => n.condition === proposed.id)
          const options = m.conditions.find(c => c.id === proposed.id)?.values ?? m.facts[proposed.id]?.values ??
            node?.conditionOptions ?? m.labV2?.retiredOptions?.[proposed.id] ?? proposed.values
          const value = remapOption(negative.test(content) ? 1 : 0, proposed.values, options)
          if (value !== null) return apply(s, {type:'correct', condition:proposed.id, value},
            id, correctionRevision(m, proposed.id, highs), highs)
        }
      }
      apply(s, { type: 'addClue', text: content, kind: '可能原因' }, id)
      return '已记录补充事实，可以在认知剖面上核对'
    }
    case 'correct': {
      if (cmd.value !== 0 && cmd.value !== 1)
        throw new ApiError(400, {code:'INVALID_ARGUMENT', message:'请选择有效的更正值。', details:{field:'value'}})
      const current = m.conditions.find((c) => c.id === cmd.condition)
      const n = m.clues.find((n) => n.id === cmd.condition || n.condition === cmd.condition)
      const candidate = n ? findCondition(n, script) : script.conditions.find(c => c.id === cmd.condition)
      const retired = m.labV2?.retiredOptions?.[cmd.condition]
      const c = current ?? m.facts[cmd.condition] ?? (candidate && retired ? {...candidate, values:retired} : candidate)
      if (!c) throw Error('找不到要更正的条件。')
      const observed = checkConditionRevision(correctionRevision(m, c.id, highs), expectedRevision)
      const previous = m.facts[c.id]?.verified ?? null
      if (previous === cmd.value) throw Error('这项事实已经核实为相同取值。')
      const stored = current ? m.values : m.labV2?.retiredValues ?? {}
      const previousClue = n && clone(n)
      const revision = setConditionRevision(m, c.id, observed + 1)
      m.corrections.push({
        id: uid(),
        condition: c.id,
        previous,
        previousValue: Object.hasOwn(stored, c.id) ? stored[c.id] : previous,
        value: cmd.value,
        previousClue,
        undone: false,
      })
      markChanges(m, script, () => {
        m.facts[c.id] = { ...clone(c), verified:cmd.value, revision }
        if (current) {
          current.verified = cmd.value
          m.values[c.id] = cmd.value
        } else rememberOutsideLab(m, c, cmd.value)
        if (n) n.status = '已改'
      })
      return '事实已更正，可撤销'
    }
    case 'undo': {
      const edit = m.corrections.find((e) => e.id === cmd.id)
      if (!edit) return
      const observed = checkConditionRevision(Math.max(conditionRevision(m, edit.condition), highs[revisionKey(m.id, edit.condition)] ?? 0), expectedRevision)
      if ([edit.value, edit.previous, edit.previousValue].includes(-1))
        throw new ApiError(422, {code:'RULE_VIOLATION', message:'原选项已移除，无法撤销这次更正。', details:{reason:'undo_unavailable'}})
      if (edit.undone) return
      const fact = m.facts[edit.condition]
      if (!fact) return
      if (
        m.corrections
          .slice(m.corrections.indexOf(edit) + 1)
          .some((e) => e.condition === fact.id && !e.undone)
      )
        throw Error('请先撤销这项条件的最近一次更正。')
      highs[revisionKey(m.id, fact.id)] = setConditionRevision(m, fact.id, observed + 1)
      if (edit.previous === null) delete m.facts[fact.id]
      else fact.verified = edit.previous
      const c = m.conditions.find((c) => c.id === fact.id)
      if (c) {
        c.verified = edit.previous
        m.values[c.id] = edit.previousValue
        recordSeenValues(m)
      } else rememberOutsideLab(m, fact, edit.previousValue)
      const n = m.clues.find((n) => n.id === fact.id || n.condition === fact.id)
      if (n) n.status = edit.previousClue?.status ?? (n.picked || n.explicit ? '已认可' : '候选')
      edit.undone = true
      m.audit.push({ id: 'undo:' + edit.id, text: '已撤销更正 · ' + fact.label })
      return '已恢复更正前的条件'
    }
    case 'save': {
      if (!cmd.judgment.stance.trim() || !cmd.judgment.reasons.some((r) => r.text.trim()))
        throw Error('请写下你的判断和至少一条理由。')
      const approved = m.clues.filter((n) => n.status === '已认可' || n.status === '已改')
      s.versions.unshift({
        ...clone(cmd.judgment),
        id: uid(),
        number: ++m.versionCount,
        matter: m.id,
        topic: m.topic,
        time: Date.now(),
        clues: approved.map(({ id, text }) => ({ id, text })),
        pins: clone(m.pins),
        // 保存时引用的长期档案与已了解的信息，留作日后回看（队友 v2）
        profiles: clone(m.profiles),
        known: clone(m.known),
      })
      m.draft = false
      return '已存入认知时间机器'
    }
    case 'decline':
      return m.draft ? '未保存为判断，事项可在七天内继续' : '本次未新增判断版本'
    case 'reference': {
      const v = s.versions.find((v) => v.id === cmd.version)
      if (!v) throw Error('判断已删除。')
      if (m.references.some((r) => r.version === v.id)) return '本事项已引用这一版本'
      const id = uid(),
        label = '来自时间机器 · ' + new Date(v.time).toLocaleDateString('zh-CN') + ' · V' + v.number
      m.references.push({
        id,
        version: v.id,
        label,
        conditions: clone(v.conditions),
        reasons: clone(v.reasons),
      })
      m.clues.push({
        id,
        ref: id,
        text: label + ' · ' + v.stance,
        kind: '可能原因',
        depth: '表层',
        materials: [],
        links: [],
        quote: v.reasons.map((n) => n.text).join('；'),
        status: '已认可',
        picked: false,
      })
      return '已引用，认知剖面已添加「来自时间机器」节点'
    }
    case 'useReference': {
      const r = m.references.find((r) => r.id === cmd.id),
        n = r?.conditions.find((n) => n.id === cmd.condition)
      if (!r || !n) return
      if (m.conditions.length >= CONDITION_LIMIT)
        throw Error('已达到八个两值条件，请先调整现有条件。')
      const id = r.id + '/' + n.id
      if (m.conditions.some((c) => c.id === id)) return
      const condition = carriedCondition(m, {id,label:n.text,values:['成立','不成立'],verified:null,ref:r.id})
      restoreLabConditions(m, [...m.conditions,condition], 0)
      return '已加入当前条件'
    }
    case 'revoke':
      revoke(m, cmd.id, script)
      return '已撤销引用，当前事项已移除相关内容'
  }
}
/** 下一步生成要等多久；没有待生成的内容时返回 null。 */
function pending(m: Matter): number | null {
  const msg = m.messages.find((x) => x.role === 'ai' && !x.done)
  if (msg) return msg.text ? (/[，。？！、：]$/.test(msg.text) ? 110 : 30) : 480
  if (m.generating) return m.cursor === 12 ? 850 : m.cursor < 12 ? 190 : 125
  return null
}
/** 推进一步：AI 消息吐出一两个字，或认知剖面多出一个节点。seq 不符说明别处已推进，跳过。 */
function advance(s: Workspace, id: string, seq: number) {
  const m = s.matters.find((m) => m.id === id)
  if (!m || m.seq !== seq) return
  const script = scripts[m.scenario]
  const msg = m.messages.find((x) => x.role === 'ai' && !x.done)
  if (msg) {
    const full = target(m, msg, script)
    msg.text = full.slice(0, msg.text.length + 1 + (msg.text.length % 3 === 0 ? 1 : 0))
    if (msg.text.length >= full.length) {
      msg.text = full
      msg.done = true
    }
    return
  }
  if (!m.generating) return
  const n = clone(script.clues[m.cursor++])
  n.quote = m.topic
  // C3 第 6 条：倾向不单独成节点，作为对应方向节点上的“当前倾向”标记。
  if (n.id === 'n3' && m.known.reason) {
    n.text = m.known.reason
    n.said = '理由'
    n.quote = m.known.reason
  }
  if (n.kind === '可选方向' && m.known.lean && m.known.lean.includes(n.text)) n.lean = true
  const correction = [...m.corrections]
    .reverse()
    .find((e) => e.condition === n.condition && !e.undone)
  if (correction) n.status = '已改'
  if (!m.clues.some((existing) => existing.id === n.id)) m.clues.push(n)
  if (m.cursor === 1) m.status = '正在演示检索 · 正在查找相关材料…'
  if (m.cursor === 5) m.status = '演示检索 · 已读 3 篇，1 篇仅摘要'
  if (m.cursor === 12) m.status = '核心 12 条线索已生成，正在继续挖掘…'
  if (m.cursor === script.clues.length) {
    m.generating = false
    m.missingMaterial = m.scenario === 'career'
    m.status =
      m.scenario === 'career'
        ? '带教安排：没找到目标团队的可核对材料，你可以贴一段或一个链接'
        : '勘探完成 · 已整理材料与待核实的线索'
    const knownSlots = new Set([...Object.keys(m.known), ...m.profiles.map((p) => p.slot)])
    for (const [k, label] of Object.entries(slots))
      if (!knownSlots.has(k))
        m.clues.push({
          id: 'missing-' + k,
          text: '待补充 · ' + label,
          kind: '可能没想到',
          depth: '深层',
          source: 'ai',
          quote: m.topic,
          links: ['n0'],
          materials: [],
          status: '候选',
          picked: false,
        })
  }
}
/** 等到下一步时间到（timer）、事项有变化（change）或取消订阅（abort）。 */
function wake(ms: number | null, signal: AbortSignal) {
  return new Promise<'timer' | 'change' | 'abort'>((resolve) => {
    const done = (why: 'timer' | 'change' | 'abort') => {
      clearTimeout(timer)
      listeners.delete(change)
      signal.removeEventListener('abort', abort)
      resolve(why)
    }
    const change = () => done('change')
    const abort = () => done('abort')
    const timer = ms === null ? undefined : setTimeout(() => done('timer'), ms)
    listeners.add(change)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}
/** 把两次事项状态的差异拆成增量事件：逐字、逐个节点，其余字段整体替换。 */
function* diff(a: Matter, b: Matter): Generator<MatterEvent> {
  const seq = b.seq
  const set: Record<string, unknown> = {}
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Matter>
  for (const k of keys) {
    if (k === 'seq' || k === 'messages' || k === 'clues') continue
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k]))
      set[k] = b[k] === undefined ? null : b[k]
  }
  const old = new Map(a.messages.map((x) => [x.id, x]))
  const ordered = a.messages.every((x, i) => b.messages[i]?.id === x.id)
  if (!ordered) set.messages = b.messages
  else
    for (const x of b.messages) {
      const p = old.get(x.id)
      if (!p) yield { type: 'message', seq, message: clone(x) }
      else if (x.text !== p.text && x.text.startsWith(p.text) && x.done === p.done)
        yield { type: 'text', seq, message: x.id, offset: p.text.length, chunk: x.text.slice(p.text.length) }
      else if (JSON.stringify(x) !== JSON.stringify(p)) yield { type: 'message', seq, message: clone(x) }
    }
  const grown =
    a.clues.length <= b.clues.length &&
    a.clues.every((x, i) => JSON.stringify(x) === JSON.stringify(b.clues[i]))
  if (grown) for (const n of b.clues.slice(a.clues.length)) yield { type: 'node', seq, node: clone(n) }
  else set.clues = b.clues
  // Reconfiguration changes a row's label or option order and its revision together.
  // Send both full projections even when the changed row had no fact or linked clue.
  const reconfigured = b.conditions.some(row => {
    const prior = a.conditions.find(c => c.id === row.id) ?? a.facts[row.id]
    const clue = prior ? undefined : a.clues.find(n => n.condition === row.id)
    const retired = a.labV2?.retiredOptions?.[row.id]
    const revision = prior?.revision ?? clue?.conditionRevision ??
      (retired && (a.labV2?.retiredRevisions?.[row.id] ?? historicalRevision(a, row.id)))
    if (revision === undefined || revision === row.revision) return false
    const options = prior?.values ?? clue?.conditionOptions ?? retired
    const label = prior?.label ?? clue?.conditionLabel
    return !!retired || (label !== undefined && label !== row.label) ||
      options?.[0] !== row.values[0] || options?.[1] !== row.values[1]
  })
  if (reconfigured) Object.assign(set, { clues:b.clues, facts:b.facts })
  if (a.topicRevision !== b.topicRevision) Object.assign(set, {topic:b.topic, known:b.known, topicRevision:b.topicRevision})
  yield { type: 'patch', seq, set: clone(set) as Extract<MatterEvent, {type:'patch'}>['set'] }
}
export const localClient: PrismClient = {
  async read() {
    const state = await load()
    function guide({ clues: _nodes, materials: _materials, ...info }: Script) {
      return clone(info)
    }
    return {
      state,
      demo: true,
      scenarios: { research: guide(scripts.research), career: guide(scripts.career) },
    }
  },
  subscribe(listener) {
    const updated = (event: StorageEvent) => {
      if (event.key === STORE) listener()
    }
    window.addEventListener('storage', updated)
    return () => window.removeEventListener('storage', updated)
  },
  async execute(command, id, expectedRevision) {
    // 和接后端时一样，命令先做一次 JSON 往返，只用往返后的数据
    const wire = overWire(command)
    const reply = await transact((s, highs) => apply(s, wire, id, expectedRevision, highs), wire.type === 'profileImport')
    return command.type === 'start' ? { ...reply, created: reply.state.matters[0]?.id } : reply
  },
  async *watch(id, since, signal) {
    const find = async () => (await load()).matters.find((m) => m.id === id)
    let prev = await find()
    if (signal.aborted) return
    if (!prev) {
      yield { type: 'gone', seq: since ?? 0 }
      return
    }
    // 没有事件日志可补发：除非订阅方已是最新，否则重发完整状态。
    if (since !== prev.seq) yield { type: 'snapshot', seq: prev.seq, matter: clone(prev) }
    while (!signal.aborted) {
      const woke = await wake(pending(prev), signal)
      if (signal.aborted) return
      if (woke === 'timer') {
        const seq = prev.seq
        await transact((s) => advance(s, id, seq))
      }
      const cur = await find()
      if (signal.aborted) return
      if (!cur) {
        yield { type: 'gone', seq: prev.seq }
        return
      }
      if (cur.seq !== prev.seq) {
        yield* diff(prev, cur)
        prev = cur
      }
    }
  },
  async changeExplanation(source, target, id, signature, action) {
    const current = target === 'current'
    const pairTarget = current ? id : target
    if (!pairTarget || source === target) throw Error('对照记录不存在。')
    function readPair(s: Workspace) {
      const a = s.versions.find(v => v.id === source)
      const m = current ? s.matters.find(m => m.id === id) : undefined
      const b = m ? draftJudgment(m, scripts[m.scenario]) : s.versions.find(v => v.id === target)
      if (!a || !b) throw Error('对照记录不存在。')
      const diffs = changes(a, b)
      const refs = m?.references.map(ref => ref.id)
      if (comparisonSignature(diffs, refs) !== signature) throw Error('对照内容已变化，请查看最新差异。')
      return { diffs, refs }
    }
    if (action.type === 'explainChanges') {
      if (!action.authorized) throw Error('需要对此记录单独授权。')
      const { diffs } = readPair(await load())
      return { suggestions: diffs.flatMap(diff => {
        if (diff.name !== '条件') return []
        const type: ChangeType = 'condition_changed'
        return [{ id: diff.id, type, basis: '这项记录的成立条件在两次对照间发生了变化。' }]
      }), notice: '离线演示可以按差异标出条件变化。可逐条确认其余变化类型。' }
    }
    const samePair = (row: NonNullable<Workspace['changeConfirmations']>[number]) =>
      row.source === source && row.current === current && row.target === pairTarget
    let confirmations: ChangeConfirmation[] = []
    function readConfirmations(s: Workspace) {
      const { diffs, refs } = readPair(s)
      confirmations = (s.changeConfirmations ?? []).filter(row => samePair(row) && diffs.some(diff =>
        diff.id === row.id && comparisonSignature([diff], refs) === row.signature))
        .map(({ id, type }) => ({ id, type }))
    }
    if (action.type === 'confirmChange') {
      await transact(s => {
        const { diffs, refs } = readPair(s)
        const diff = diffs.find(item => item.id === action.diffId)
        if (!diff) throw Error('对照内容已变化，请查看最新差异。')
        s.changeConfirmations = [
          ...(s.changeConfirmations ?? []).filter(row => !(samePair(row) && row.id === diff.id)),
          { source, target: pairTarget, current, id: diff.id, type: action.classification, signature: comparisonSignature([diff], refs) },
        ]
        readConfirmations(s)
      })
    } else readConfirmations(await load())
    return { confirmations }
  },

}
