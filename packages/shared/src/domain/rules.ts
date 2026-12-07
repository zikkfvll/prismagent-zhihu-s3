import { V2ProfileChecklist } from './profile.ts'
import type { A1 } from '../schemas/tools.ts'
import type {
  OfflineCondition as Condition,
  Judgment,
  RuleMatter as Matter,
  Note,
  Outcome,
  Pin,
  Plan,
  ScenarioGuide,
  Slot,
  Verdict,
} from './types.ts'

export const layers = ['表层', '中层', '深层'] as const

/** 追问选项只列出具体答案，自述入口由输入框提供。 */
export function filterQuestionOptions<T extends { text: string }>(items: readonly T[]): T[] {
  return items.filter(({ text }) => {
    const label = text.normalize('NFKC').replace(/\s+/gu, '').replace(/[。.!！?？…]+$/u, '')
    if (/^(?:其他|其它|别的)(?:选项|情况|答案|原因|理由|方向|方案)?(?:$|[(:,，;；、—-])/u.test(label)) return false
    if (/^(?:(?:以上|上述|这些|上面|前面)(?:选项)?(?:都|均|全)?|都|均|全)(?:不是|不符合|不适用|不合适|不选)(?:我|我的情况|我的答案)?(?:$|[(:,，;；、—-])/u.test(label)) return false
    if (/^(?:我(?:想|要|来|想来|可以|愿意|希望|更想)?|请)?(?:自己|自行|手动|自由|用自己的话)(?:来)?(?:说说?|写写?|填(?:写)?|输入|回答|作答|描述|说明|补充)(?:一下|答案|回答|(?:我)?自己的情况)?$/u.test(label)) return false
    return !/^我(?:想|愿意|可以)?来?(?:说说?|讲讲?|写写?|说明|描述|补充)(?:一下)?(?:我)?自己的情况$/u.test(label)
  })
}

export const slots: Record<Slot, string> = {
  topic: '正在决定的事',
  routes: '可选的路',
  lean: '现在的倾向',
  reason: '自己的理由',
  limit: '自身限制',
  deadline: '时间期限',
  experience: '参考的经验',
}
const coreSlots = ['topic', 'routes', 'reason', 'limit'] as const

export function missingCoreSlots(facts: Partial<Record<Slot, string>>) {
  return coreSlots.filter(slot => !facts[slot]?.trim())
}

const fallbackPrompts: Record<Slot, string> = {
  topic: '你现在最想弄清楚什么？',
  routes: '你正在比较哪些选项？',
  lean: '你目前倾向哪个选项，或者还没有倾向？',
  reason: '哪些考虑最影响你的选择？',
  limit: '有哪些现实条件会影响你的选择？',
  deadline: '你最晚什么时候需要作出决定？',
  experience: '你有哪些与这次选择有关的实际经验可供参考？',
}

export function fallbackQuestion(topic: string, facts: Partial<Record<Slot, string>>, requestedSlot?: Slot): A1['next_question'] {
  const slot = requestedSlot ?? missingCoreSlots(facts)[0] ?? 'reason'
  const subject = topic && [...topic].length <= 30 ? '关于「' + topic + '」，' : ''
  const routes = slot === 'lean' ? facts.routes?.split(' / ') ?? [] : []
  const options = [...new Set(routes.map(text => text.trim()).filter(Boolean))].slice(0, 5).map(text => ({ text, alone: false }))
  return { slot, title: subject + fallbackPrompts[slot],
    why: `还缺「${slots[slot]}」。可以直接用自己的话写。`, multi: options.length > 0, options }
}

/** 生成当前题的剖面需要至少 60 分和一条已认可的路线。 */
export const BOARD_UNDERSTANDING = 60
export function canGenerateBoard(m: Pick<Matter, 'understanding' | 'topicBasis' | 'routeLedger' | 'known' | 'knownNotes' | 'profiles'>) {
  if (!(progress(m) >= BOARD_UNDERSTANDING) || m.topicBasis?.needsReframe) return false
  if (m.routeLedger) return m.routeLedger.some(route => route.status === 'accepted' && !route.basedOnOldTopic)
  // Older local demos only record confirmed routes in the checklist.
  const status = m.knownNotes?.routes?.status
  return !!known(m).routes?.trim() && status !== 'none' && status !== 'unsure'
}
export function hasCurrentBoard(m: Pick<Matter, 'generation' | 'cursor' | 'generating' | 'routeLedger' | 'topicBasis'>) {
  return !!m.generation || (!m.topicBasis?.boardBasedOnOldTopic && !m.routeLedger && (m.cursor > 0 || m.generating))
}
export function boardLimitText(eligible: boolean) {
  return eligible ? '已到本轮问答上限。可以继续补充，也可以停止问答，先生成剖面。'
    : '已到本轮问答上限。是否继续补充？'
}
/** 已了解的信息：事项里答过的，加上本次引用的长期档案（档案的匹配规则见 profile.ts） */
export function known(m: Pick<Matter, 'known' | 'profiles'>): Partial<Record<Slot, string>> {
  return V2ProfileChecklist(m)
}
export function progress(m: Pick<Matter, 'understanding'>) {
  return m.understanding ?? 0
}

export function limitUnderstanding(previous: number, proposed: number) {
  return Math.max(0, Math.min(100, previous + 20, proposed))
}
export function options(m: Matter) {
  return Array.from({ length: 2 ** m.conditions.length }, (_, mask) =>
    Object.fromEntries(m.conditions.map((c, i) => [c.id, (mask >> i) & 1])),
  )
}
export function key(values: Matter['values']) {
  return JSON.stringify(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)))
}
export function allowed(cs: Condition[], values: Matter['values']) {
  return cs.every((c) => c.verified === null || c.verified === values[c.id])
}
/** Resolve an ordinal against its source option pair before using it with another pair. */
export function remapOption(value: unknown, from?: readonly string[], to?: Condition['values']): number | null {
  if (!from || !to || (value !== 0 && value !== 1)) return null
  const index = to.indexOf(from[value])
  return index < 0 ? null : index
}
export function sampleOption(m: Matter, s: ScenarioGuide, id: string, values: Matter['values']) {
  const c = m.conditions.find(row => row.id === id)
  return remapOption(c?.verified ?? values[id], c?.values, s.conditions.find(row => row.id === id)?.values)
}
export function conditionImpact(c: Condition, route: string, value: unknown): (Omit<Verdict,'state'> & {state:Verdict['state']|'neutral'}) | undefined {
  const matrix = c.effects?.filter(e=>e.route===route)
  if (!matrix?.length || matrix.every(e=>e.effect==='none')) return
  const chosen = matrix.find(e=>e.value===value)
  const basis = c.verified!==null ? '已核实' : '假设'
  if (!chosen) return {id:c.id,text:c.label+'尚未设置影响',state:'unknown',basis,source:'node'}
  const effect = chosen.effect==='favor' ? '有利' : chosen.effect==='against' ? '不利' : '无影响'
  const text = c.label+' · '+c.values[chosen.value]+' · '+effect+(chosen.note ? '。'+chosen.note : '')
  return {id:c.id,text,state:chosen.effect==='favor' ? 'yes' : chosen.effect==='against' ? 'no' : 'neutral',
    basis,source:chosen.origin==='user' ? 'user' : 'node'}
}

export function results(m: Matter, s: ScenarioGuide, values = m.values): Outcome[] {
  return m.routes.map((route) => {
    const lines = m.conditions.flatMap((c) => {
      if (c.effects?.length) {
        const impact = conditionImpact(c,route.id,c.verified ?? values[c.id])
        return impact ? [{id:c.id,text:impact.text}] : []
      }
      const rule = s.results.find((r) => r.route === route.id && r.condition === c.id)
      const value = c.verified ?? values[c.id]
      const sample = sampleOption(m, s, c.id, values)
      const basis = c.verified === null ? '假设' : '已核实'
      const text = rule && sample !== null
        ? sample === 0
          ? '理由成立 · ' + rule.yes
          : '理由不成立 · ' + rule.no
        : '仍未知 · 需要核实这个条件对该方向的影响。'
      return [{ id: c.id, text: basis + '「' + (value == null ? '未设置' : c.values[value]) + '」' + text }]
    })
    return { route, lines }
  })
}
// Saved scenarios display their frozen controls; older plain comparison pins have only values.
export function frozenOption(pin: Pin, condition: Condition): number | null {
  const variable = pin.variables?.find(v => v.id === condition.id)
  if (variable && pin.controlValues) {
    return remapOption(pin.controlValues[condition.id], variable.options, condition.values)
  }
  const row = pin.conditions.find(c => c.id === condition.id)
  return remapOption(pin.values[condition.id], row?.values, condition.values)
}
export function verifiedFacts(m: Pick<Matter, 'conditions' | 'facts' | 'references'>): Map<string, Condition> {
  const result = new Map<string, Condition>()
  const refs = new Set(m.references.map(ref => ref.id))
  for (const row of [...m.conditions, ...Object.values(m.facts)]) {
    if ((row.verified === 0 || row.verified === 1) && (!row.ref || refs.has(row.ref))) result.set(row.id, row)
  }
  return result
}

export function pinStatus(m: Matter, p: Pin) {
  if (p.refs.some((id) => !m.references.some((r) => r.id === id))) return '引用已撤销'
  if ([...verifiedFacts(m).values()].some(c => frozenOption(p, c) !== c.verified)) return '基于旧条件'
  for (const saved of m.routeLedger ? p.conditions : []) {
    const live = m.conditions.find(c=>c.id===saved.id)
    if (live && live.revision!==saved.revision && (live.effects?.length || saved.effects?.length ||
      live.label!==saved.label || live.values.some((v,i)=>v!==saved.values[i]))) return '基于旧条件'
  }
  return ''
}
/** 周数可行性检查（V9），由程序计算、可复算。没填时返回 unknown。 */
export function weeks(
  m: Matter,
  s: ScenarioGuide,
  route: string,
  values = m.values,
  metrics = m.metrics,
): { state: Verdict['state']; text: string; facts: string[] } {
  const f = s.feasible,
    get = (id: string) => s.metrics.find((x) => x.id === id)?.fixed ?? metrics[id] ?? null
  if (f.kind === 'cover') {
    const have = get(f.have),
      need = get(f.need)
    const facts = [
      have === null ? '带教能持续几周：未填' : '带教能持续 ' + have + ' 周',
      '预计上手约 ' + need + ' 周（固定）',
    ]
    if (have === null || need === null)
      return { state: 'unknown', text: '带教能持续几周还没填，无法判断能否覆盖上手期', facts }
    return have >= need
      ? { state: 'yes', text: '带教 ' + have + ' 周，能覆盖约 ' + need + ' 周的上手期', facts }
      : {
          state: 'no',
          text: '带教 ' + have + ' 周，上手约 ' + need + ' 周，缺口 ' + (need - have) + ' 周',
          facts,
        }
  }
  const parts = f.parts.map((id) => ({ id, label: s.metrics.find((x) => x.id === id)!.label, n: get(id) }))
  const limit = get(f.limit) ?? 0
  const applicable = f.extra.filter(e => e.route === route && m.conditions.some(c => c.id === e.condition))
  const add = applicable.filter(e => sampleOption(m, s, e.condition, values) === e.value)
  const facts = [
    parts.map((p) => p.label + (p.n === null ? '未填' : ' ' + p.n + ' 周')).join('、'),
    ...add.map((e) => {
      const c = s.conditions.find((c) => c.id === e.condition)
      return (c ? c.values[e.value] : '') + '，' + s.metrics.find((x) => x.id === e.metric)!.label + '多 ' + e.weeks + ' 周'
    }),
    '交初稿期限 ' + limit + ' 周（固定）',
  ]
  if (parts.some((p) => p.n === null))
    return { state: 'unknown', text: '各阶段需要几周还没填全，无法判断八周内能否完成', facts }
  if (applicable.some(e => sampleOption(m, s, e.condition, values) === null))
    return {state:'unknown', text:'额外周数的前提尚待核实，无法判断工期', facts}
  const total = parts.reduce((n, p) => n + (p.n ?? 0), 0) + add.reduce((n, e) => n + e.weeks, 0)
  return total <= limit
    ? { state: 'yes', text: '合计 ' + total + ' 周，在 ' + limit + ' 周期限内', facts }
    : { state: 'no', text: '合计 ' + total + ' 周，超出 ' + limit + ' 周期限 ' + (total - limit) + ' 周', facts }
}
/**
 * 当前情景下每条路的结果（V1）：条件取值 + 用户理由逐条是否成立 + 还要核实什么。
 * 只按用户确认的条件计算，不给预测、分数或概率。
 */
export function judge(
  m: Matter,
  s: ScenarioGuide,
  values = m.values,
  metrics = m.metrics,
): Plan[] {
  const facts = verifiedFacts(m)
  const active = new Map(m.conditions.filter(c => !c.ref || m.references.some(r => r.id === c.ref)).map(c => [c.id, c]))
  return m.routes.map((route) => {
    const own = m.reasons.filter((r) => r.route === route.id)
    const time = own.some((r) => r.check === 'weeks') ? weeks(m, s, route.id, values, metrics) : null
    const verify: string[] = []
    const reasons: Verdict[] = own.map((r) => {
      if (r.check === 'weeks' && time)
        return { id: r.id, text: time.text, state: time.state, basis: '', source: r.source }
      const linkedConditions = r.links.filter(link=>!active.get(link.condition)?.effects?.length)
      if (!linkedConditions.length) {
        // AI 给出的待核实理由写“还要核实”；用户自己的理由没挂条件时写“还没有对应的条件”（V1）。
        if (r.source === 'user')
          return { id: r.id, text: r.text + '（还没有对应的条件）', state: 'unknown', basis: '', source: r.source }
        verify.push(r.text)
        return { id: r.id, text: r.text + '，还要核实', state: 'unknown', basis: '', source: r.source }
      }
      const linked = linkedConditions.map(link => {
        const row = active.get(link.condition)
        const fact = facts.get(link.condition)
        const value = fact ? remapOption(fact.verified, fact.values, (row ?? fact).values) : row && values[row.id]
        if (row && !fact) {
          const question = '「' + row.label + '」是否属实'
          if (!verify.includes(question)) verify.push(question)
        }
        return { value, target: link.value, verified: !!fact }
      })
      const missing = linked.some(link => link.value == null)
      const ok = linked.every(link => link.value === link.target)
      const sure = linked.every(link => link.verified)
      return {
        id: r.id,
        text: r.text,
        state: missing ? 'unknown' : ok ? 'yes' : 'no',
        basis: missing ? '缺少取值' : sure ? '已核实' : '假设',
        source: r.source,
      }
    })
    for (const c of active.values()) {
      const value = c.verified ?? values[c.id]
      const impact = conditionImpact(c,route.id,value)
      if (impact && impact.state!=='neutral') reasons.push({...impact,state:impact.state})
    }
    const conditions = [
      ...m.conditions.map(
        (c) =>
          c.label + '：' + (c.values[c.verified ?? values[c.id] ?? -1] ?? '未设置') + (c.verified !== null ? '（已核实）' : ''),
      ),
      ...(time?.facts ?? []),
    ]
    return { route, hint: s.routeHints[route.id], conditions, reasons, verify }
  })
}
export function draftJudgment(m: Matter, s?: ScenarioGuide): Judgment {
  const accepted = m.clues.filter((n) => n.status === '已认可' || n.status === '已改')
  // C3 第 2 条：保存时带上逐条理由及其对应条件、成立条件的取值。
  const plans = s && m.labReady ? judge(m, s) : []
  const reasons: Note[] = plans.length
    ? plans.flatMap((p) =>
        p.reasons.map((r) => {
          const src = m.reasons.find((x) => x.id === r.id)
          const on = (src?.links ?? [])
            .map((l) => m.conditions.find((c) => c.id === l.condition))
            .filter(Boolean)
            .map((c) => c!.label)
          const mark = r.state === 'yes' ? '成立' : r.state === 'no' ? '不成立' : '未知'
          return {
            id: p.route.id + '/' + r.id,
            text: p.route.text + '：' + r.text + '（' + mark + (on.length ? '，取决于' + on.join('、') : '') + '）',
          }
        }),
      )
    : accepted.filter((n) => n.kind !== '可以试做').map(({ id, text }) => ({ id, text }))
  if (!plans.length && m.known.reason) reasons.unshift({ id: 'user-reason', text: m.known.reason })
  const conditions = m.labReady
    ? m.conditions.map((c) => ({
        id: c.id,
        text:
          c.label + ' · ' + (c.values[c.verified ?? m.values[c.id] ?? -1] ?? '未设置') + (c.verified !== null ? '（已核实）' : '（假设）'),
      }))
    : Object.values(m.facts)
        .filter((c) => c.verified !== null)
        .map((c) => ({ id: c.id, text: c.label + ' · ' + c.values[c.verified!] }))
  return {
    stance: m.known.lean || '暂不判断',
    reasons,
    conditions,
    next: accepted.find((n) => n.kind === '可以试做')?.text || '',
    confidence: '',
  }
}
export function changes(a: Judgment, b: Judgment) {
  return (['reasons', 'conditions'] as const).flatMap((field) => {
    const name = field === 'reasons' ? '理由' : '条件'
    const ids = new Set([...a[field], ...b[field]].map((n) => n.id))
    return [...ids].flatMap((id) => {
      const left = a[field].find((n) => n.id === id)?.text
      const right = b[field].find((n) => n.id === id)?.text
      return left === right
        ? []
        : [{ id: field + id, name, kind: !left ? '新增' : !right ? '消失' : '变化', left, right }]
    })
  })
}
export type JudgmentDiff = ReturnType<typeof changes>[number]

/**
 * 用户确认的变化类型绑定到这一组差异的实际内容：差异增删或文字变化即失效。
 * 只按差异本身计算，浏览器与服务端才能算出同一个值——引用授权编号只有服务端知道。
 */
export function comparisonSignature(diffs: JudgmentDiff[]) {
  return JSON.stringify(diffs.map(({ id, left, right }) => [id, left ?? null, right ?? null]).sort())
}

export function sessionNotes(m: Matter) {
  // This is the only history-backed input available to the scripted explanation.
  return {
    topic: m.topic,
    known: known(m),
    references: m.references.map((r) => ({
      label: r.label,
      conditions: r.conditions,
      reasons: r.reasons,
    })),
  }
}
