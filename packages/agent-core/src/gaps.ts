import { statesLean, statesNoLean } from './stance.ts'
import { locateQuote } from '@prism/tools/registry'
import { planDecision, plausibleOutcomes, sensitivity, type Criterion, type Problem } from './decision.ts'
import type { ContextRow, FactRow, RowBase } from './context.ts'
import { COVERAGE_WEIGHT, DIMENSIONS, coverageGain, readinessGain, type DimensionKey, type DimensionView } from './understanding.ts'

export type GapStatus = 'open' | 'resolved' | 'declined' | 'dismissed' | 'pending' | 'unsure'
export interface GapRecord extends RowBase {
  kind: 'gap'
  key: string
  gapKind: 'missing' | 'vague' | 'conflict' | 'assumption' | 'crux'
  about: readonly string[]
  basis?: { id: string, version: number, quote: string }
  status: GapStatus
}
export interface Gap {
  key: string
  question: string
  about: readonly string[]
  kind: GapRecord['gapKind']
  source: 'rule' | 'agent'
  status: GapStatus
  action: 'ask' | 'search' | 'local' | 'assume'
  impact: number
  blocking: boolean
  /** 有可计算的决策模型时优先使用其信息价值，否则取 impact。 */
  evsi?: number
  /** 提供理解状态时：回答该问题对进度 P 的预期增益，选问按它排序。 */
  gain?: number
}
export interface ReviewOptions {
  continueRequested?: boolean
  remaining?: number
  previousImpact?: number
  counters?: { fallbacks: number }
  joint?: Problem['joint']
  suppressed?: readonly string[] // 仅暂停本轮重复提问，不把原话推断当作已确认事实。
  /** 对话理解状态。提供时把维度缺口加入候选，按预期进度增益选问，并跳过已讲清楚的规则问题。 */
  understanding?: { dimensions: readonly DimensionView[], initialValue: number | null }
}

// 规则问题所属的理解维度，维度已讲具体时不再追问同一件事。
function coveredBy(key: string): { dim: DimensionKey, evidence: number } | undefined {
  if (key === 'lean') return { dim: 'lean', evidence: 0.7 }
  if (key === 'limit' || key === 'deadline' || key === 'experience') return { dim: 'constraints', evidence: 1 }
}
// 规则问题回答后主要补充的维度，用于估计覆盖增益。
function targetDim(key: string): DimensionKey | undefined {
  if (key === 'routes') return 'problem'
  if (key === 'lean') return 'lean'
  if (key.startsWith('reason:') || key.startsWith('evidence:')) return 'values'
  if (key === 'limit' || key === 'deadline' || key === 'experience') return 'constraints'
  if (key.startsWith('condition:')) return 'unknowns'
}

// 在尚未生成候选的第一句话也要拦住 E07 / E08。只识别明确陈述，保留疑问原状态。
export function statedSlots(rows: readonly ContextRow[]) {
  const slots = new Set<string>()
  for (const r of rows) {
    if (r.kind !== 'message' || r.role !== 'user' || r.material) continue
    if (/[^，。！？、\s]+还是[^，。！？、\s]+/.test(r.text)) slots.add('routes')
    // 这里只做提问前的预筛，不提前消费需要 mark 操作核对的状态，也不改变提问代号。
    const named = /倾向|偏好|宁可|宁愿|更愿意|(?<!不)偏向/.test(r.text)
    if (/(?:我|本人)(?:不想说|不愿说)(?:倾向|偏好|偏向)/.test(r.text) ||
      named && (statesLean(r.text,0,r.text.length) || statesNoLean(r.text,0,r.text.length))) slots.add('lean')
  }
  return [...slots]
}

export function conditionImpact(changesLeader: boolean, flipsLean: boolean, share: number) {
  return changesLeader ? 1 : flipsLean ? 0.7 : 0.3 * share
}

interface Reason { id: string, routeId?: string, important?: boolean }
export function reasonImpact(reasons: readonly Reason[], about: readonly string[], lean?: string) {
  let sum = 0, affected = 0
  const counts = new Map<string, number>()
  for (const r of reasons) if (r.routeId) counts.set(r.routeId, (counts.get(r.routeId) ?? 0) + 1)
  for (const r of reasons) {
    const weight = (lean && r.routeId === lean ? 2 : 1) * (r.routeId && counts.get(r.routeId) === 1 ? 2 : 1)
      * (r.important ? 1.5 : 1)
    sum += weight
    if (about.includes(r.id) || (r.routeId && about.includes(r.routeId))) affected += weight
  }
  return sum ? affected / sum : 0
}

// 条件试算也供评测中的 §7.11 基线复用；不读取隐藏真值或模型自报的重要性。
export function trialImpact(problem: Problem, index: number, lean: number | undefined, share: number) {
  const scores = plausibleOutcomes(problem, index)
  if (!scores) return 0
  const leader = (s: number[]) => s.indexOf(Math.max(...s))
  const [low, high] = problem.criteria[index].effects
  return conditionImpact(leader(scores[0]) !== leader(scores[1]),
    lean !== undefined && low[lean] !== high[lean], low.some((x, i) => x !== high[i]) ? share : 0)
}

// 只替换用户已确认的当前版本，旧值不再参与计算。历史留给上游的账本。
export function changeFact(rows: readonly ContextRow[], next: FactRow): ContextRow[] {
  if (rows.some(r => r.kind === 'fact' && r.slot === next.slot && r.version >= next.version)) throw new Error('stale_fact')
  return [...rows.filter(r => r.kind !== 'fact' || r.slot !== next.slot), next]
}

export function addGaps(rows: readonly ContextRow[], additions: readonly GapRecord[]): ContextRow[] {
  if (additions.length > 2 || assess(rows).open.length + additions.length > 8) throw new Error('gap_limit')
  const keys = new Set(rows.flatMap(r => r.kind === 'gap' ? [r.key] : []))
  for (const gap of additions) {
    const b = gap.basis
    const origin = rows.find(r => r.kind === 'message' && r.role === 'user' && r.id === b?.id && r.version === b.version)
    if (!b || !origin || gap.gapKind === 'missing' || keys.has(gap.key) || gap.status !== 'open'
      || gap.about.some(id => !rows.some(r => r.id === id))) throw new Error('invalid_gap')
    locateQuote(origin.text, b.quote)
    keys.add(gap.key)
  }
  return [...rows, ...additions]
}

export function assess(rows: readonly ContextRow[], options: ReviewOptions = {}) {
  const routes = rows.filter(r => r.kind === 'route')
  const reasons = rows.filter(r => r.kind === 'reason')
  const conditions = rows.filter(r => r.kind === 'condition')
  const facts = rows.filter(r => r.kind === 'fact')
  const stored = rows.filter(r => r.kind === 'gap')
  const pending = rows.filter(r => r.kind === 'candidate').map(c => c.slot)
  const lean = facts.find(f => f.slot === 'lean')
  const leanId = lean?.state === 'known' ? lean.routeId : undefined
  const leanIndex = routes.findIndex(r => r.id === leanId)
  const leanKnown = lean?.state === 'none' || leanIndex >= 0
  const blockers: string[] = []
  const all: Gap[] = []
  const statusOf = (key: string): GapStatus => {
    const fact = facts.find(f => f.slot === key)
    if (pending.includes(key)) return 'pending'
    if (fact) return fact.state === 'known' || fact.state === 'none' ? 'resolved' : fact.state
    return stored.find(g => g.key === key)?.status ?? (options.suppressed?.includes(key) ? 'pending' : 'open')
  }
  const u = options.understanding
  const dims = new Map(u?.dimensions.map(d => [d.key, d]))
  const rule = (key: string, question: string, blocking = false, about: string[] = []) => {
    if (blocking) blockers.push(key)
    const covered = coveredBy(key), dim = covered && dims.get(covered.dim)
    const original = statusOf(key)
    const status = dim && dim.evidence >= covered.evidence && original === 'open' ? 'resolved' : original
    all.push({ key, question, about, source: 'rule', kind: 'missing', status,
      blocking, impact: blocking ? 1 : 0, action: 'ask' })
  }
  if (routes.length < 2) rule('routes', '你正在比较哪些选择？', true)
  if (!leanKnown) rule('lean', '你目前更倾向哪条路线，还是没有倾向？', true)
  for (const r of routes) {
    const attached = reasons.filter(reason => reason.routeId === r.id)
    if (!attached.length) rule('reason:' + r.id, '你考虑「' + r.text + '」的理由是什么？', true, [r.id])
    else if (!attached.some(a => a.specific)) rule('evidence:' + r.id, '能具体说说「' + r.text + '」的依据吗？', false, [r.id])
  }
  rule('limit', '有哪些不能突破的限制？')
  rule('deadline', '最迟什么时候要做决定？')
  rule('experience', '你有过哪些相关经历？')

  // 维度缺口只影响选问，不进入 blockers / missing，也不改变决策门槛。
  if (u) for (const d of DIMENSIONS) {
    const view = dims.get(d.key)
    // 增益不足 0.5 个百分点的维度已接近饱和，不再专门追问。
    // 已有两条路线时决策问题已经清楚，不再回头问「要定什么」。
    if (!view || view.level >= 2 || coverageGain(view) < 0.005) continue
    if (d.key === 'problem' && routes.length >= 2) continue
    if (d.key === 'lean' && (lean || options.suppressed?.includes('lean'))) continue
    const key = 'dim:' + d.key
    all.push({ key, question: d.question, about: [], source: 'rule', kind: 'missing', status: statusOf(key),
      blocking: false, impact: 0, action: 'ask' })
  }

  for (const g of stored) {
    if (g.gapKind === 'missing') continue
    const dependencies = conditions.filter(c => g.about.includes(c.id)).flatMap(c => c.reasonIds)
    all.push({ key: g.key, kind: g.gapKind, question: g.text, about: g.about, status: g.status, source: 'agent',
      blocking: false, impact: reasonImpact(reasons, [...g.about, ...dependencies], leanId),
      action: g.gapKind === 'assumption' ? 'assume' : 'ask' })
  }

  const missing: string[] = []
  if (routes.length < 2 || !leanKnown) missing.push('claims')
  if (!routes.length || routes.some(r => !reasons.some(x => x.routeId === r.id && x.specific))) missing.push('evidence')
  if (!rows.some(r => r.kind === 'assumption') && !all.some(g => g.action === 'assume' && g.status === 'open')) missing.push('assumptions')
  if (!conditions.some(c => c.reasonIds.some(id => reasons.some(r => r.id === id && r.routeId)))) missing.push('variables')
  // 盲点由后续审查生成，不作为前置条件。
  const ready = !blockers.length && !missing.length
  const complete = routes.length >= 2 && !!conditions.length && conditions.every(c =>
    c.criterion && routes.every(r => Object.hasOwn(c.criterion!.effects, r.id)))
  const criteria: Criterion[] = []
  for (const c of conditions) {
    const info = c.criterion
    const field = 'condition:' + c.id
    const status = statusOf(field)
    if (complete && info) {
      const impacts = routes.map(r => info.effects[r.id])
      criteria.push({ ...info, id: field, effects: [impacts.map(e => e[0]), impacts.map(e => e[1])],
        supportsLean: info.supportsLean ?? reasons.some(r => !!leanId && r.routeId === leanId && c.reasonIds.includes(r.id)),
        ...(status !== 'open' && { state: status === 'resolved' ? 'dismissed' as const : status }) })
    }
    const state = info?.state
    all.push({ key: field, kind: 'missing', question: '「' + c.text + '」的实际情况如何？', about: [c.id], source: 'rule',
      status: typeof state === 'number' || info?.observed !== undefined ? 'resolved' : state ?? status,
      action: info?.channel === 'external' ? (info.authorized ? 'search' : 'assume')
        : info?.channel === 'experiment' ? 'local' : info?.channel === 'assume' ? 'assume' : 'ask',
      blocking: false, impact: reasonImpact(reasons, c.reasonIds, leanId) * 0.3 })
  }
  const problem: Problem = { criteria, base: routes.map(r => r.base ?? 0), joint: options.joint }
  const decision = complete ? planDecision(problem, { ready, remaining: options.remaining, counters: options.counters }) : null
  const unstable = complete && sensitivity(problem).unstable
  if (complete) for (const [i, c] of conditions.entries()) {
    const gap = all.find(g => g.key === criteria[i].id)!
    if (gap.status !== 'open') continue
    const impact = trialImpact(problem, i, leanIndex < 0 ? undefined : leanIndex, reasonImpact(reasons, c.reasonIds, leanId))
    gap.impact = impact
    if (impact === 1) gap.kind = 'crux'
  }
  const net = (g: Gap) => decision?.ranked.find(a => a.id === g.key)?.forwardNet ?? 0
  // 各维度都提过、但证据仍薄时，换一个具体角度。每个细问只用一次，不重问原题。
  if (u && !all.some(g => g.action === 'ask' && g.status === 'open')) {
    const details = {
      values: '如果只能优先保住一件事，你最不愿牺牲什么？',
      constraints: '万一事情不顺，你手头还有什么可以缓冲的资源？',
      assumptions: '哪个前提一旦不成立，会让你重新考虑这个选择？',
      unknowns: '哪条还没核实的信息最可能改变你的判断？',
    }
    for (const [dim, question] of Object.entries(details)) {
      const view = dims.get(dim as DimensionKey), key = 'detail:' + dim
      if (!view || view.level < 2 || view.evidence >= 1.7 || options.suppressed?.includes('dim:' + dim)) continue
      all.push({key, question, about: [], source: 'rule', kind: 'missing', status: statusOf(key), blocking: false, impact: 0, action: 'ask'})
    }
  }
  for (const g of all) {
    const evsi = decision?.ranked.find(a => a.id === g.key)?.evsi
    if (evsi !== undefined) g.evsi = evsi
    if (!u) continue
    const dimension = /^(?:dim|detail):/.test(g.key)
    const key = dimension ? g.key.split(':')[1] as DimensionKey : targetDim(g.key)
    const dim = key && dims.get(key)
    // 维度缺口只算覆盖增益；决策缺口另加对 R 的贡献，与原有影响值同源。
    g.gain = (dim ? coverageGain(dim) / (u.initialValue === null ? COVERAGE_WEIGHT : 1) : 0) +
      (dimension ? 0 : readinessGain(evsi ?? g.impact, u.initialValue))
  }
  const sorted = all.filter(g => g.status === 'open').sort((a, b) => u ? (b.gain ?? 0) - (a.gain ?? 0) || b.impact - a.impact :
    Number(b.blocking) - Number(a.blocking) || net(b) - net(a) || b.impact - a.impact)
  const open = sorted.slice(0, 8)
  const askable = open.filter(g => g.action === 'ask').slice(0, 3)
  const maxImpact = Math.max(0, ...sorted.filter(g => g.action !== 'assume' && !g.key.startsWith('dim:')).map(g => g.impact))
  const stop = ready && !options.continueRequested && (decision ? decision.stop : maxImpact < 0.3)
  const progress = Math.round(40 * (1 - Math.min(1, blockers.length / (routes.length + 2)))
    + 40 * (1 - missing.length / 4) + 20 * (1 - maxImpact))
  const reason = options.previousImpact !== undefined && maxImpact > options.previousImpact
    ? '发现了一个可能改变结论的问题' : undefined
  const risks = all.filter(g => g.status !== 'resolved' && (g.status !== 'open' || g.action === 'assume'))
  return { blockers, missing, ready, open, askable, risks, maxImpact, progress, reason,
    strategy: decision?.strategy ?? (u ? 'coverage' : 'heuristic'), next: u ? sorted.find(g => g.action === 'ask') ?? sorted[0] : sorted.find(g => g.blocking) ??
      (stop ? undefined : sorted.find(g => g.key === decision?.next?.id) ?? open[0]),
    stop, unstable, fallbacks: decision?.fallbacks ?? 0 }
}
