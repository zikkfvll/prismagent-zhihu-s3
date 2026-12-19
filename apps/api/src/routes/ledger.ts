import { sql } from 'kysely'
import { assess, gapValue, opCoverage, sameRoute, statedSlots, understand, type ContextRow, type CoverageItem, type DimensionView, type FactRow } from '@prism/agent-core'
import { opObjectKey, type HistoryEntry } from '@prism/agent-core/run-store'
import { DataError, type Db, type Session } from '@prism/db'
import { userId } from './store.ts'
import type { ApiOptions, Context } from './types.ts'

export interface LedgerCitation {
  ref: string
  messageId: string
  version: number
  start: number
  end: number
  quote: string
}

export interface LedgerRoute {
  id: string
  label: string
  status: 'confirmed' | 'pending'
  lean: boolean
  source?: LedgerCitation
}

export interface LedgerFact {
  id: string
  slot: FactRow['slot']
  text: string
  status: 'confirmed' | 'pending' | 'none' | 'unsure'
  routeId?: string
  source?: LedgerCitation
}

export interface LedgerReason {
  id: string
  text: string
  routeId?: string
  status: 'confirmed' | 'pending'
  source?: LedgerCitation
}

export interface LedgerCondition {
  id: string
  name: string
  values: [string, string]
  routes: string[]
  status: 'confirmed' | 'pending'
  source?: LedgerCitation
}

export interface LedgerCorrection {
  id: string
  subject: string
  slot?: FactRow['slot']
  oldValues: string[]
  newValue: string
  status: 'confirmed' | 'pending'
  source: LedgerCitation
}

export interface LedgerRefusal {
  id: string
  topic: string
  quote: string
  source?: LedgerCitation
}

export interface LedgerCandidate {
  id: string
  slot: string
  text: string
  source?: LedgerCitation
}

export interface LedgerGap {
  key: string
  kind: string
  question: string
  status: string
  blocking: boolean
}

export interface LedgerProjection {
  routes: LedgerRoute[]
  facts: LedgerFact[]
  reasons: LedgerReason[]
  conditions: LedgerCondition[]
  corrections: LedgerCorrection[]
  refusals: LedgerRefusal[]
  candidates: LedgerCandidate[]
  gaps: LedgerGap[]
  messageHistory: Record<string, { version: number; text: string }[]>
}

export interface ProgressProjection {
  /** 理解程度 0–100：六个维度按权重汇总，≥60 即可生成剖面。 */
  understanding: number
  ready: boolean
  /** 真正无法生成的情况（大白话），通常为空。 */
  blockers: string[]
  /** 大白话「还可以补充：…」，按对剖面的价值排序，不作硬阻断。 */
  missing: string[]
  /** 各维度：最高证据等级 level（0–3）、累计证据 evidence、覆盖 score（c_d，0–1）与已知要点短语。 */
  dimensions: DimensionView[]
  /** 覆盖度 C（0–1）。 */
  coverage: number
  /** 决策就绪度 R（0–1）；不足两条路线时为 null。 */
  readiness: number | null
  reason?: string
}

export interface MatterDirectoryItem {
  matterId: string
  topic: number
  version: number
  title: string
  messageCount: number
  updatedAt: number
  versionCount: number
  hasLab?: boolean
}

export interface DirectoryVersion {
  matterId: string
  topic: number
  id: string
  number: number
  readOnly: boolean
  data: Record<string, unknown>
}

function isSlot(v: unknown): v is FactRow['slot'] {
  return v === 'lean' || v === 'limit' || v === 'deadline' || v === 'experience'
}

export async function listMatters(
  db: Db,
  session: Session,
  options: ApiOptions,
  env: NodeJS.ProcessEnv,
): Promise<{ matters: MatterDirectoryItem[]; versions: DirectoryVersion[] }> {
  const run = async (tx: Db) => {
    const owner = await userId(tx, session)
    const rows = await tx.selectFrom('matter')
      .select(['matter_id as matterId', 'topic', 'version'])
      .where('owner_id', '=', owner)
      .execute()

    const readable: { matterId: string; topic: number; version: number }[] = []
    for (const row of rows) {
      if (options.safety?.check) {
        try {
          await options.safety.check(tx, { userId: owner, matterId: row.matterId, topicRevision: row.topic })
        } catch (error) {
          const msg = error instanceof Error ? error.message : ''
          if (error instanceof DataError || ['not_found', 'permission', 'access_revoked'].includes(msg)) continue
          throw error
        }
      }
      readable.push(row)
    }

    if (!readable.length) return { matters: [], versions: [] }

    const allowedIds = new Set(readable.map(r => r.matterId))
    const topicByMatter = new Map(readable.map(r => [r.matterId, r.topic]))

    // 读当前题目的最新原话（仅本人），取首条原话作为标题并计数。
    const { rows: msgRows } = await sql<{ matterId: string; topic: number; messageId: string; position: number; body: string }>`
      select m.matter_id as matterId, m.topic, m.message_id as messageId, m.position, m.body
      from matter_message m
      join (
        select matter_id, topic, message_id, max(version) as last_version
        from matter_message
        where owner_id = ${owner}
        group by matter_id, topic, message_id
      ) latest
        on latest.matter_id = m.matter_id
        and latest.topic = m.topic
        and latest.message_id = m.message_id
        and latest.last_version = m.version
      where m.owner_id = ${owner}
      order by m.position asc
    `.execute(tx)

    const titles = new Map<string, string>()
    const counts = new Map<string, number>()
    for (const m of msgRows) {
      if (!allowedIds.has(m.matterId) || topicByMatter.get(m.matterId) !== m.topic) continue
      counts.set(m.matterId, (counts.get(m.matterId) ?? 0) + 1)
      if (!titles.has(m.matterId)) titles.set(m.matterId, m.body)
    }

    const updated = new Map<string, number>()
    // 先取隔离活动时刻（存在时），再补 agent_run.active_since，避免在非隔离库查询不存在的表。
    const { rows: tables } = await sql<{ name: string }>`
      select table_name as name from information_schema.tables
      where table_schema = database() and table_name in ('isolation_activity', 'decision_version', 'decision_state')
    `.execute(tx)
    const tableSet = new Set(tables.map(t => t.name))

    if (tableSet.has('isolation_activity')) {
      const { rows: actRows } = await sql<{ matterId: string; activeAt: string | number }>`
        select matter_id as matterId, active_at as activeAt
        from isolation_activity where owner_id = ${owner}
      `.execute(tx)
      for (const a of actRows) {
        if (allowedIds.has(a.matterId)) updated.set(a.matterId, Number(a.activeAt) || 0)
      }
    }
    const { rows: runRows } = await sql<{ matterId: string; activeAt: string | number }>`
      select matter_id as matterId, max(active_since) as activeAt
      from agent_run where owner_id = ${owner} and team_id = 'team'
      group by matter_id
    `.execute(tx)
    for (const r of runRows) {
      if (!allowedIds.has(r.matterId)) continue
      const ts = Number(r.activeAt) || 0
      if (ts > (updated.get(r.matterId) ?? 0)) updated.set(r.matterId, ts)
    }

    const labs = new Set<string>()
    if (env.FEATURE_DECISIONS === 'true' && tableSet.has('decision_state')) {
      const { rows } = await sql<{matterId:string; topic:number}>`
        select matter_id as matterId, topic from decision_state
        where owner_id = ${owner} and json_length(json_extract(payload, '$.config.routes')) >= 2
      `.execute(tx)
      for (const row of rows) {
        if (allowedIds.has(row.matterId) && topicByMatter.get(row.matterId) === row.topic) labs.add(row.matterId)
      }
    }
    const versionCounts = new Map<string, number>()
    const versions: DirectoryVersion[] = []
    if (env.FEATURE_DECISIONS === 'true' && tableSet.has('decision_version')) {
      const { rows: verRows } = await sql<{
        matterId: string; topic: number; versionId: string; seriesNo: number; payload: string; blocked: number
      }>`
        select matter_id as matterId, topic, version_id as versionId, series_no as seriesNo, payload, blocked
        from decision_version where owner_id = ${owner}
        order by series_no desc, version_id desc
      `.execute(tx)
      for (const v of verRows) {
        if (!allowedIds.has(v.matterId) || topicByMatter.get(v.matterId) !== v.topic) continue
        versionCounts.set(v.matterId, (versionCounts.get(v.matterId) ?? 0) + 1)
        try {
          const parsed = JSON.parse(v.payload) as Record<string, unknown>
          versions.push({
            matterId: v.matterId,
            topic: v.topic,
            id: v.versionId,
            number: Number(v.seriesNo),
            readOnly: !!v.blocked,
            data: parsed,
          })
        } catch { /* 跳过损坏记录 */ }
      }
    }

    const matters: MatterDirectoryItem[] = readable.map(r => ({
      matterId: r.matterId,
      topic: r.topic,
      version: r.version,
      title: titles.get(r.matterId) ?? '',
      messageCount: counts.get(r.matterId) ?? 0,
      updatedAt: updated.get(r.matterId) ?? 0,
      ...(labs.has(r.matterId) && { hasLab: true }),
      versionCount: versionCounts.get(r.matterId) ?? 0,
    })).sort((a, b) => b.updatedAt - a.updatedAt || b.version - a.version || b.matterId.localeCompare(a.matterId))

    return { matters, versions }
  }
  return db.isTransaction ? run(db) : db.transaction().setIsolationLevel('repeatable read').execute(run)
}

export async function projectLedger(
  ctx: Context,
  matter: { matterId: string; topic: number; version: number; messages: { id: string; version: number; text: string }[] },
  dialogue: ContextRow[],
) {
  const { db, scope } = ctx
  const messagesById = new Map(matter.messages.map(m => [m.id, m]))

  // 读取同题改答前的历史版本，供前端核对已更正的原话，不依赖浏览器本地存储。
  const { rows: historyRows } = await sql<{ id: string; version: number; text: string }>`
    select message_id as id, version, body as text
    from matter_message
    where owner_id = ${scope.userId} and matter_id = ${scope.matterId} and topic = ${scope.topicRevision}
    order by position asc, version asc
  `.execute(db)

  const messageHistory: Record<string, { version: number; text: string }[]> = {}
  for (const row of historyRows) {
    const cur = messagesById.get(row.id)
    if (!cur || row.version >= cur.version) continue
    const list = messageHistory[row.id] ?? (messageHistory[row.id] = [])
    list.push({ version: row.version, text: row.text })
  }

  // 按预期事项版本顺序读取本题已提交的旁路账本与撤销步骤。
  const { rows: stepRows } = await sql<{ runId: string; stepNo: number; result: string }>`
    select r.run_id as runId, s.step_no as stepNo, s.result
    from agent_run r
    join run_step s on r.run_id = s.run_id
    where r.owner_id = ${scope.userId}
      and r.matter_id = ${scope.matterId}
      and r.topic = ${scope.topicRevision}
      and r.team_id = 'team'
      and r.status = 'done'
      and r.mode = 'chat'
      and s.logical_key in ('chat-side', 'revoke-1')
      and s.winner is not null
    order by r.expected_matter_version asc, r.run_id asc, s.step_no asc
  `.execute(db)

  const fold = (steps: typeof stepRows) => foldLedger(scope, matter.messages, dialogue, messageHistory, steps)
  return { ...fold(stepRows), preview: (runId: string, entry: HistoryEntry) =>
    fold([...stepRows, { runId, stepNo: 101, result: JSON.stringify(entry) }]) }
}

// 预判本轮是否跨线和快照用同一折叠逻辑，预判只用内存，不写账本、不授予权限。
export function foldLedger(scope: Context['scope'], messages: { id: string; version: number; text: string }[], dialogue: ContextRow[],
  messageHistory: LedgerProjection['messageHistory'], stepRows: { runId: string; stepNo: number; result: string }[]) {
  const messagesById = new Map(messages.map(m => [m.id, m]))
  const citeOf = (ref: string, src?: { id: string; version: number; start: number; end: number; quote: string }): LedgerCitation | undefined => {
    if (!src) return undefined
    const msg = messagesById.get(src.id)
    if (!msg || msg.version !== src.version) return undefined
    if (src.start < 0 || src.end <= src.start || src.end > msg.text.length) return undefined
    if (msg.text.slice(src.start, src.end) !== src.quote) return undefined
    return { ref, messageId: src.id, version: src.version, start: src.start, end: src.end, quote: src.quote }
  }

  const routes = new Map<string, LedgerRoute>()
  const facts = new Map<FactRow['slot'], LedgerFact>()
  const reasons = new Map<string, LedgerReason>()
  const notes = new Set<string>()
  const conditions = new Map<string, LedgerCondition>()
  const corrections = new Map<string, LedgerCorrection>()
  const refusals = new Map<string, { item: LedgerRefusal; original: string }>()
  const candidates = new Map<string, LedgerCandidate>()
  const gaps = new Map<string, { key: string; kind: string; question: string; status: string; about: string[]; source?: LedgerCitation }>()

  // 每轮的理解覆盖，带账本对象键，撤回时一并剔除。
  const turns: { runId: string, items: CoverageItem[], value?: number, invalidated?: boolean }[] = []
  // 撤回或改口同时使同一原话的旁路评分失效；只处理之前的修订，不屏蔽将来重填同槽。
  function invalidate(key: string, messageId?: string, oldValue?: string) {
    const current = turns.at(-1)!
    current.invalidated = true
    for (const t of turns.slice(0, -1)) {
      const removed = t.items.filter(x => x.key === key)
      t.items = t.items.filter(x => {
        if (x.key === key) return false
        const s = x.source
        if (messageId && (s?.id ?? x.origin?.id) === messageId && (!s || !oldValue || s.quote.includes(oldValue))) return false
        return !removed.some(y => y.dim === x.dim && y.source && (s ? y.source.id === s.id &&
          y.source.start < s.end && s.start < y.source.end : y.source.id === x.origin?.id))
      })
    }
  }
  // 每轮结束时按当时的账本算一次决策缺口价值（≥2 条路线才有），用于决策就绪度 R。
  // 已经讲清的倾向按当时的维度证据算作已答，与对话选问口径一致。
  const settle = () => {
    const last = turns.at(-1)
    if (!last || routes.size < 2) return
    const lean = turns.some(t => t.items.some(x => x.dim === 'lean' && x.level >= 2 && x.source && citeOf('', x.source)))
    const review = assess(ledgerRows([], true), { suppressed: lean ? ['lean'] : [] })
    last.value = gapValue(review.open.map(g => g.evsi ?? g.impact))
  }
  for (const row of stepRows) {
    if (!row.result?.startsWith('{')) continue
    let entry: HistoryEntry
    try { entry = JSON.parse(row.result) as HistoryEntry } catch { continue }
    const ops = Array.isArray(entry.ops) ? entry.ops : []
    let turn = turns.at(-1)
    if (turn?.runId !== row.runId) { settle(); turn = { runId: row.runId, items: [] }; turns.push(turn) }
    if (Array.isArray(entry.coverage)) turn.items.push(...entry.coverage)
    for (let index = 0; index < ops.length; index++) {
      const op = ops[index]
      const objectKey = opObjectKey(row.runId, row.stepNo, index, op)
      const direct = op.effects?.[0]?.mode === 'direct'
      const cite = citeOf(objectKey, op.source)
      const a = op.args ?? {}
      if (op.op !== 'revoke_ledger') {
        // 同义的重复路线不计入，避免同一个选择算两次。
        const dup = op.op === 'add_route' && [...routes.values()].some(r => sameRoute(r.label, String(a.label ?? '')))
        if (!dup) turn.items.push(...opCoverage(op).map(item => ({ ...item, key: objectKey })))
      }

      if (op.op === 'revoke_ledger') {
        const targetKey = String(a.target_object_key ?? objectKey)
        if (a.action !== 'relock') invalidate(targetKey)
        if (a.action === 'relock') {
          const existing = refusals.get(targetKey)
          if (existing) existing.item = { ...existing.item, topic: existing.original }
        } else {
          routes.delete(targetKey)
          for (const [slot, f] of facts) if (f.id === targetKey) facts.delete(slot)
          reasons.delete(targetKey)
          conditions.delete(targetKey)
          corrections.delete(targetKey)
          refusals.delete(targetKey)
          candidates.delete(targetKey)
          gaps.delete(targetKey)
        }
        continue
      }

      // 依赖被改版原话的条目不再有效，防止旧版本内容回流。
      if (op.source && !cite) {
        routes.delete(objectKey)
        if (op.op === 'set_lean' && facts.get('lean')?.id === objectKey) facts.delete('lean')
        if ((op.op === 'set_fact' || op.op === 'mark') && isSlot(a.slot) && facts.get(a.slot)?.id === objectKey) facts.delete(a.slot)
        reasons.delete(objectKey)
        conditions.delete(objectKey)
        corrections.delete(objectKey)
        refusals.delete(objectKey)
        candidates.delete(objectKey)
        continue
      }

      switch (op.op) {
        case 'add_route': {
          const label = String(a.label ?? '')
          if (!label) break
          // 同义重复的路线（如「现在就辞」与「现在辞」）只保留先入账的一条。
          if ([...routes.values()].some(r => r.id !== objectKey && sameRoute(r.label, label))) break
          routes.set(objectKey, { id: objectKey, label, status: direct ? 'confirmed' : 'pending', lean: false, source: cite })
          if (!direct) candidates.set(objectKey, { id: objectKey, slot: 'routes', text: label, source: cite })
          break
        }
        case 'rename_route': {
          const id = String(a.route ?? '')
          const prev = routes.get(id)
          if (prev && typeof a.label === 'string' && a.label.trim()) {
            routes.set(id, { ...prev, label: a.label, status: direct ? 'confirmed' : 'pending', source: cite ?? prev.source })
          }
          break
        }
        case 'withdraw_route': {
          const id = String(a.route ?? '')
          if (direct) { routes.delete(id); invalidate(id) }
          break
        }
        case 'set_lean': {
          const routeId = typeof a.route === 'string' ? a.route : undefined
          const route = routeId ? routes.get(routeId) : undefined
          const text = route?.label ?? cite?.quote ?? String(a.value ?? '')
          if (!text) break
          facts.set('lean', { id: objectKey, slot: 'lean', text, status: direct ? 'confirmed' : 'pending', routeId, source: cite })
          if (!direct) candidates.set(objectKey, { id: objectKey, slot: 'lean', text, source: cite })
          else candidates.delete(objectKey)
          break
        }
        case 'set_fact': {
          if (!isSlot(a.slot)) break
          const value = String(a.value ?? '')
          if (!value) break
          facts.set(a.slot, { id: objectKey, slot: a.slot, text: value, status: direct ? 'confirmed' : 'pending', source: cite })
          if (!direct) candidates.set(objectKey, { id: objectKey, slot: a.slot, text: value, source: cite })
          else candidates.delete(objectKey)
          break
        }
        case 'mark': {
          if (!isSlot(a.slot)) break
          const st = a.status === 'none' || a.status === 'unsure' ? a.status : 'confirmed'
          const text = cite?.quote ?? (st === 'none' ? '没有' : '还不确定')
          facts.set(a.slot, { id: objectKey, slot: a.slot, text, status: direct ? st : 'pending', source: cite })
          if (!direct) candidates.set(objectKey, { id: objectKey, slot: a.slot, text, source: cite })
          else candidates.delete(objectKey)
          break
        }
        case 'add_reason':
        case 'add_note': {
          const text = String(a.text ?? '')
          if (!text) break
          const routeId = typeof a.route === 'string' ? a.route : undefined
          if (op.op === 'add_note') notes.add(objectKey)
          // 内容可逐字直录，不代表路线归属已确认。快照只有一个状态，取更保守的一项。
          const pending = !direct || op.effects?.some(e => e.part === 'assignment' && e.mode === 'confirm')
          reasons.set(objectKey, { id: objectKey, text, routeId, status: pending ? 'pending' : 'confirmed', source: cite })
          if (pending) candidates.set(objectKey, { id: objectKey, slot: routeId ? 'reason:' + routeId : 'reason', text, source: cite })
          break
        }
        case 'add_condition': {
          const name = String(a.name ?? '')
          const vals = Array.isArray(a.values) && a.values.length === 2 ? [String(a.values[0]), String(a.values[1])] as [string, string] : undefined
          if (!name || !vals) break
          const routeList = Array.isArray(a.routes) ? a.routes.map(String) : []
          conditions.set(objectKey, { id: objectKey, name, values: vals, routes: routeList, status: direct ? 'confirmed' : 'pending', source: cite })
          if (!direct) candidates.set(objectKey, { id: objectKey, slot: 'condition', text: name, source: cite })
          break
        }
        case 'add_gap': {
          const question = String(a.question ?? '')
          if (!question) break
          const about = Array.isArray(a.about) ? a.about.map(String) : []
          gaps.set(objectKey, { key: objectKey, kind: String(a.kind ?? 'vague'), question, status: 'open', about, source: cite })
          break
        }
        case 'resolve_gap': {
          const key = String(a.gap ?? '')
          const prev = gaps.get(key)
          if (prev) gaps.set(key, { ...prev, status: String(a.status ?? 'resolved') })
          break
        }
        case 'record_correction': {
          if (!cite) break
          const prev = corrections.get(objectKey)
          const prior = isSlot(a.slot) ? facts.get(a.slot)?.id : undefined
          invalidate(prior ?? objectKey, typeof a.target_id === 'string' ? a.target_id : undefined,
            typeof a.old_value === 'string' ? a.old_value : undefined)
          const oldSet = new Set([...(prev?.oldValues ?? []), String(a.old_value ?? '')].filter(Boolean))
          const newValue = String(a.new_value ?? '')
          oldSet.delete(newValue)
          const slot = isSlot(a.slot) ? a.slot : undefined
          corrections.set(objectKey, {
            id: objectKey,
            subject: String(a.subject ?? slot ?? ''),
            slot,
            oldValues: [...oldSet],
            newValue,
            status: direct ? 'confirmed' : 'pending',
            source: cite,
          })
          if (slot && newValue) {
            facts.set(slot, { id: objectKey, slot, text: newValue, status: direct ? 'confirmed' : 'pending', source: cite })
          }
          break
        }
        case 'record_refusal': {
          const topic = String(a.topic ?? '')
          if (!topic) break
          refusals.set(objectKey, {
            original: topic,
            item: { id: objectKey, topic, quote: cite?.quote ?? '', source: cite },
          })
          break
        }
        case 'reopen_refusal': {
          const targetKey = String(a.refusal_id ?? objectKey)
          const prev = refusals.get(targetKey)
          if (prev) {
            const remaining = String(a.remaining_topic ?? '')
            if (!remaining) refusals.delete(targetKey)
            else prev.item = { ...prev.item, topic: remaining, quote: cite?.quote ?? prev.item.quote, source: cite ?? prev.item.source }
          }
          break
        }
      }
    }
  }

  settle()

  // 把有效账本行还原为 ContextRow[]，调用已导出的 assess() 计算缺口。
  // infer：仅用于估计就绪度。未绑定路线的理由，若其原话所在消息只提到一条路线，就按那条路线计。
  function ledgerRows(base: ContextRow[], infer = false) {
    const rows: ContextRow[] = [...base]
    for (const r of routes.values()) {
      rows.push({ scope, id: r.id, version: 1, kind: 'route', text: r.label })
    }
    const mentioned = (r: LedgerReason) => {
      // 普通笔记提到某路线，不等于已经交代该路线的理由。
      if (notes.has(r.id)) return
      const text = r.source ? messagesById.get(r.source.messageId)?.text ?? '' : ''
      const hits = [...routes.values()].filter(x => text.includes(x.label))
      return hits.length === 1 ? hits[0].id : undefined
    }
    for (const r of reasons.values()) {
      const routeId = r.routeId && routes.has(r.routeId) ? r.routeId : infer ? mentioned(r) : undefined
      rows.push({ scope, id: r.id, version: 1, kind: 'reason', text: r.text, routeId, specific: r.text.length >= 6 })
    }
    for (const c of conditions.values()) {
      rows.push({ scope, id: c.id, version: 1, kind: 'condition', text: c.name, reasonIds: [] })
    }
    let factVer = 1
    for (const f of facts.values()) {
      const state: FactRow['state'] = f.status === 'confirmed' ? 'known' : f.status
      rows.push({ scope, id: f.id, version: factVer++, kind: 'fact', slot: f.slot, text: f.text, state, routeId: f.routeId && routes.has(f.routeId) ? f.routeId : undefined })
    }
    for (const c of candidates.values()) {
      rows.push({ scope, id: c.id + ':cand', version: 1, kind: 'candidate', slot: c.slot, text: c.text })
    }
    return rows
  }
  for (const route of routes.values()) route.lean = facts.get('lean')?.routeId === route.id
  const rows = ledgerRows(dialogue)
  const userMessages = dialogue.filter(r => r.kind === 'message' && r.role === 'user')
  const known = understand(turns, messages)
  const suppressed = statedSlots(userMessages)
  if (known.dimensions.some(d => d.key === 'lean' && d.level >= 2)) suppressed.push('lean')
  const review = assess(rows, { suppressed })

  const activeRefusals = [...refusals.values()].map(v => v.item).filter(r => !!r.topic)
  const ledger: LedgerProjection = {
    routes: [...routes.values()],
    facts: [...facts.values()],
    reasons: [...reasons.values()],
    conditions: [...conditions.values()],
    corrections: [...corrections.values()],
    refusals: activeRefusals,
    candidates: [...candidates.values()],
    gaps: review.open.map(g => ({ key: g.key, kind: g.kind, question: g.question, status: g.status, blocking: g.blocking })),
    messageHistory,
  }
  const progress: ProgressProjection = {
    understanding: Math.max(0, Math.min(100, known.progress)),
    ready: known.ready,
    blockers: known.blockers,
    missing: known.missing,
    dimensions: known.dimensions,
    coverage: known.coverage,
    readiness: known.readiness,
    ...(review.reason && { reason: review.reason }),
  }
  // 账本里已有答案的规则问题，供对话选问时跳过，不再重问。
  const answered: string[] = []
  if (facts.has('lean')) answered.push('lean')
  for (const slot of ['limit', 'deadline', 'experience'] as const) if (facts.has(slot)) answered.push(slot)
  for (const r of reasons.values()) if (r.routeId && routes.has(r.routeId)) answered.push('reason:' + r.routeId)
  return { ledger, progress, known: answered, initialValue: known.initialValue }
}
