// 理解程度（进度）模块：维度状态独立在这里，后续可整体换成信念状态 / 信息增益版本，
// 调用方只依赖 understand() 的输入输出和增益函数。
//
// P = 0.7·C + 0.3·R（R 不可用时 P = C），再做单调平滑：只有证据失效（原话改版、撤回）才会下降。
//   C = Σ W_d · c_d，c_d = 1 − exp(−λ·E_d)，E_d 为维度 d 上各条不同原话证据等级之和。
//   R = clamp(1 − V_rem / V_0, 0, 1)：V 为程序选问候选缺口的价值之和（现有 EVSI 在对话里通常不可算，
//       用 assess() 的 top-k 缺口影响值近似），V_0 取首次有两条路线时的值。
// 每条证据都要能回到本人当前版本的原话。模型给的原话核对失败降一级，杜绝凭空加分。
export type DimensionKey = 'problem' | 'constraints' | 'values' | 'lean' | 'assumptions' | 'unknowns'
/** 证据等级：1 提到（0.3）、2 具体（0.7）、3 具体且有可核对的本人原话（1.0）。 */
export type CoverageLevel = 0 | 1 | 2 | 3

export interface Dimension {
  key: DimensionKey
  /** 侧车道输出用的单字母代号，缩短输出。 */
  code: string
  label: string
  weight: number
  /** 选问时交给正文模型的提问事项，模型按语境改述。 */
  question: string
  /** 给用户看的「还可以补充」。 */
  hint: string
}

export const DIMENSIONS: readonly Dimension[] = [
  { key: 'problem', code: 'p', label: '决策问题与选项', weight: 0.20,
    question: '这件事最终要定下的是什么，眼下有哪几个选择？', hint: '这件事要定下什么、有哪几个选择' },
  { key: 'constraints', code: 'c', label: '约束与资源', weight: 0.20,
    question: '在钱、时间、家庭或身份这些方面，有哪些硬条件是必须满足的？', hint: '钱、时间、家庭等硬条件和手头资源' },
  { key: 'values', code: 'v', label: '在意与担心', weight: 0.20,
    question: '这件事里，你最在意的是什么？', hint: '你最在意什么、最担心什么' },
  { key: 'lean', code: 'l', label: '倾向及理由', weight: 0.15,
    question: '你现在更倾向哪个选择？', hint: '目前更倾向哪个选择及理由（没有倾向也可以说）' },
  { key: 'assumptions', code: 'a', label: '关键前提', weight: 0.15,
    question: '你的打算要成立，有哪件事必须先成立？', hint: '这个打算成立所依赖的前提' },
  { key: 'unknowns', code: 'u', label: '不确定与盲区', weight: 0.10,
    question: '这件事里，有哪些情况你自己也还不确定、需要先核实？', hint: '你自己也还不确定、需要核实的情况' },
]

const byCode = new Map(DIMENSIONS.map(d => [d.code, d]))
const byKey = new Map(DIMENSIONS.map(d => [d.key, d]))
export function dimensionOf(v: unknown): Dimension | undefined {
  return typeof v === 'string' ? byCode.get(v) ?? byKey.get(v as DimensionKey) : undefined
}

/** 证据等级对应的证据量 e。 */
export const EVIDENCE: Record<CoverageLevel, number> = { 0: 0, 1: 0.3, 2: 0.7, 3: 1 }
/**
 * 饱和系数 λ。来源：12/19 两组各 6 个场景、每场景 8 轮真实 DeepSeek 对话的落库证据离线重算。
 * 0.75 时第二组最新一批 6/6 在第 5–8 轮到 60%（中位第 6 轮），第一组中位第 5 轮；0.6 时前者有 1 个场景到不了。
 * 两组都参与了这次选值，不能再当独立验证集，独立验证以之后的线上新对话为准。
 */
export const LAMBDA = 0.75
/** 覆盖度与决策就绪度的混合权重（zly 12/19 定稿 B 方案）。 */
export const COVERAGE_WEIGHT = 0.7
export const READINESS_WEIGHT = 0.3
/** 选问时假设一次典型回答带来的证据量（「具体」）。 */
export const EXPECTED_ANSWER = EVIDENCE[2]
/** R 的候选缺口取价值最高的前 k 个。 */
export const READINESS_TOP_K = 8
export const READY_AT = 60

export interface CoverageSource { id: string, version: number, start: number, end: number, quote: string }
export interface CoverageItem {
  dim: DimensionKey
  level: CoverageLevel
  point?: string
  source?: CoverageSource
  /** 降级后虽无可核对引文，也不能越过原消息改版。 */
  origin?: { id: string, version: number }
  /** 账本对象键，撤回后由调用方剔除。 */
  key?: string
}
export interface TurnEvidence {
  items: readonly CoverageItem[]
  /** 本轮结束时的决策缺口价值（≥2 条路线才有）。 */
  value?: number
  invalidated?: boolean
}
export interface DimensionView {
  key: DimensionKey
  label: string
  /** 该维度见过的最高证据等级。 */
  level: CoverageLevel
  /** 累计证据 E_d。 */
  evidence: number
  /** 覆盖 c_d = 1 − exp(−λ·E_d)，0–1。 */
  score: number
  points: string[]
  /** 已核对的本人原话，最近的在后，供剖面直接带入前提和待核实项。 */
  quotes: string[]
}
export interface Understanding {
  /** 0–100 */
  progress: number
  ready: boolean
  /** 覆盖度 C，0–1。 */
  coverage: number
  /** 决策就绪度 R，0–1；不足两条路线时为 null。 */
  readiness: number | null
  /** 首次可计算时的缺口价值 V_0，供选问估计 R 的增益。 */
  initialValue: number | null
  dimensions: DimensionView[]
  /** 大白话的「还可以补充」，按对剖面的价值排序，不作硬阻断。 */
  missing: string[]
  /** 真正无法生成剖面的情况，目前只有「还没说要决定什么」。 */
  blockers: string[]
  /** 每轮结束后的进度（平滑后），便于回放核对。 */
  curve: number[]
}

type Message = { id: string, version: number, text: string }

/** 维度覆盖的饱和函数。 */
export const saturate = (evidence: number) => 1 - Math.exp(-LAMBDA * Math.max(0, evidence))

// 要点只留短语，不放原句。
export function shortPoint(v: unknown, max = 14) {
  if (typeof v !== 'string') return undefined
  const t = v.replace(/\s+/g, '').replace(/^[，。、；：,.;:]+|[，。、；：,.;:]+$/g, '')
  if (!t) return undefined
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

function validSource(s: CoverageSource | undefined, messages: ReadonlyMap<string, Message>) {
  if (!s) return false
  const m = messages.get(s.id)
  return !!m && m.version === s.version && s.start >= 0 && s.end > s.start && s.end <= m.text.length &&
    m.text.slice(s.start, s.end) === s.quote
}

type Span = CoverageSource & { e: number }

/**
 * 按轮折叠证据。引文指向已改版或删除的原话时整项作废，因此更正、撤回会让进度下降；
 * 其他情况下进度只升不降。同一段原话（含重叠片段）在同一维度只计一次，取最高等级。
 */
export function understand(turns: readonly TurnEvidence[], messages: readonly Message[]): Understanding {
  const current = new Map(messages.map(m => [m.id, m]))
  const spans = new Map<DimensionKey, Span[]>()
  const loose = new Map<DimensionKey, number>()
  const levels = new Map<DimensionKey, CoverageLevel>()
  const points = new Map<DimensionKey, string[]>()
  const curve: number[] = []
  let initialValue: number | null = null, readiness: number | null = null, progress = 0
  const evidenceOf = (k: DimensionKey) =>
    (spans.get(k) ?? []).reduce((s, x) => s + x.e, 0) + (loose.get(k) ?? 0)
  const coverage = () => DIMENSIONS.reduce((sum, d) => sum + d.weight * saturate(evidenceOf(d.key)), 0)
  for (const turn of turns) {
    for (const item of turn.items) {
      if (!byKey.has(item.dim) || !Number.isInteger(item.level) || item.level < 1 || item.level > 3) continue
      if (item.source && !validSource(item.source, current)) continue
      if (item.origin && current.get(item.origin.id)?.version !== item.origin.version) continue
      const level = item.level as CoverageLevel
      if (level > (levels.get(item.dim) ?? 0)) levels.set(item.dim, level)
      const e = EVIDENCE[level]
      if (item.source) {
        const list = spans.get(item.dim) ?? []
        const s = item.source
        const hit = list.find(x => x.quote === s.quote || x.id === s.id && x.start < s.end && s.start < x.end)
        if (hit) hit.e = Math.max(hit.e, e)
        else list.push({ ...s, e })
        spans.set(item.dim, list)
      } else {
        // 无引文的降级证据每维最多一条，不将未核实短语展示给用户。
        loose.set(item.dim, Math.max(loose.get(item.dim) ?? 0, e))
        continue
      }
      const p = shortPoint(item.point)
      if (p) {
        const list = points.get(item.dim) ?? []
        if (!list.includes(p) && list.length < 4) list.push(p)
        points.set(item.dim, list)
      }
    }
    if (turn.invalidated) progress = 0
    if (turn.value === undefined) {
      readiness = initialValue = null
    } else if (Number.isFinite(turn.value)) {
      initialValue ??= Math.max(0, turn.value)
      readiness = initialValue > 0 ? Math.min(1, Math.max(0, 1 - turn.value / initialValue)) : 1
    }
    const c = coverage()
    const raw = readiness === null ? c : COVERAGE_WEIGHT * c + READINESS_WEIGHT * readiness
    progress = Math.max(progress, Math.round(raw * 100))
    curve.push(progress)
  }
  if (!turns.length) progress = Math.round(coverage() * 100)
  const dimensions = DIMENSIONS.map(d => {
    const evidence = Math.round(evidenceOf(d.key) * 100) / 100
    return { key: d.key, label: d.label, level: levels.get(d.key) ?? 0, evidence,
      score: Math.round(saturate(evidence) * 1000) / 1000, points: points.get(d.key) ?? [],
      quotes: (spans.get(d.key) ?? []).filter(s => s.e >= EVIDENCE[2] && s.quote.trim().length >= 4 && s.quote.length <= 90).map(s => s.quote.trim()).slice(-4) }
  })
  const hasProblem = (levels.get('problem') ?? 0) > 0
  const missing = dimensions.filter(d => d.level < 2)
    .sort((a, b) => coverageGain(b) - coverageGain(a))
    .map(d => '还可以补充：' + byKey.get(d.key)!.hint)
  return {
    progress, ready: hasProblem && progress >= READY_AT, coverage: Math.round(coverage() * 1000) / 1000,
    readiness: readiness === null ? null : Math.round(readiness * 1000) / 1000, initialValue,
    dimensions, missing, blockers: hasProblem ? [] : ['还没说要决定什么'], curve,
  }
}

/** 再得到一次典型回答时，该维度对 P 的预期增益。 */
export function coverageGain(d: Pick<DimensionView, 'key' | 'evidence'>, extra = EXPECTED_ANSWER) {
  const w = byKey.get(d.key)?.weight ?? 0
  return COVERAGE_WEIGHT * w * (saturate(d.evidence + extra) - saturate(d.evidence))
}
/** 决策缺口被回答后对 P 的预期增益：0.3 × 影响值 / V_0。 */
export function readinessGain(impact: number, initialValue: number | null | undefined) {
  if (!initialValue || initialValue <= 0) return 0
  return READINESS_WEIGHT * Math.max(0, impact) / initialValue
}
/** R 的缺口价值：取影响最高的前 k 个缺口之和。 */
export function gapValue(impacts: readonly number[]) {
  return [...impacts].sort((a, b) => b - a).slice(0, READINESS_TOP_K).reduce((s, x) => s + Math.max(0, x), 0)
}

type OpLike = { op: string, args?: Record<string, unknown>, source?: CoverageSource }

/** 账本操作按含义计入对应维度；显式偏好和具体事实记 3，选项或理由等记 2。 */
export function opCoverage(op: OpLike): CoverageItem[] {
  const a = op.args ?? {}, source = op.source
  const item = (dim: DimensionKey, level: CoverageLevel, point?: unknown): CoverageItem[] =>
    source ? [{ dim, level, ...(shortPoint(point) && { point: shortPoint(point) }), source }] : []
  switch (op.op) {
    case 'add_route': return item('problem', 2, a.label)
    case 'rename_route': return item('problem', 2, a.label)
    case 'set_lean': return item('lean', 3, source?.quote)
    case 'set_fact': return a.slot === 'lean' ? item('lean', 2, a.value) : item('constraints', 3, a.value)
    case 'mark':
      if (a.slot === 'lean') return item('lean', 2, a.status === 'none' ? '暂无倾向' : '倾向未定')
      return a.status === 'unsure' ? item('unknowns', 2, source?.quote) : item('constraints', 1, source?.quote)
    case 'add_reason': return item('values', 2, a.text)
    case 'add_condition': return item('unknowns', 2, a.name)
    case 'record_correction':
      return a.slot === 'lean' ? item('lean', 2, a.new_value) : a.slot ? item('constraints', 3, a.new_value) : []
    default: return []
  }
}

type RawCoverage = [unknown, unknown, unknown, unknown, unknown?]
/**
 * 校验侧车道的 cov 输出：[维度代号, 等级, 消息代号, 原话, 要点]。
 * 只认本轮本人消息；给了原话却核对失败、或 2 级以上没给原话，都降一级。
 */
export function parseCoverage(value: unknown, refs: { has(ref: string): boolean, origin?(ref: string): CoverageItem['origin'], locate(ref: string, quote: string): CoverageSource }): CoverageItem[] {
  if (!Array.isArray(value)) return []
  const out: CoverageItem[] = []
  for (const entry of value.slice(0, 12)) {
    if (!Array.isArray(entry) || entry.length < 2) continue
    const [code, lv, ref, quote, point] = entry as RawCoverage
    const dim = dimensionOf(code)
    const level = Number(lv)
    if (!dim || !Number.isInteger(level) || level < 1 || level > 3 || typeof ref !== 'string' || !refs.has(ref)) continue
    let source: CoverageSource | undefined, failed = false
    if (typeof quote === 'string' && quote.trim()) {
      try { source = refs.locate(ref, quote) } catch { failed = true }
    }
    const capped = (failed || (!source && level >= 2) ? level - 1 : level) as CoverageLevel
    if (capped < 1) continue
    const p = source && shortPoint(point)
    out.push({ dim: dim.key, level: capped, ...(p && { point: p }), ...(source ? { source } : { origin: refs.origin?.(ref) }) })
  }
  return out
}
