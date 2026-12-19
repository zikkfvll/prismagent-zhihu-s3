import type { Operation } from '@prism/contracts/actions'
import type { Context, ContextRow, FactRow, RowBase } from './context.ts'
import { addGaps, assess, type GapRecord } from './gaps.ts'

type Source = { id: string, version: number, start: number, end: number, quote: string }
type Effect = { part: 'content' | 'assignment' | 'gap', mode: 'direct' | 'confirm' }
type Slot = FactRow['slot']
function slot(v: string): Slot {
  if (v === 'lean' || v === 'limit' || v === 'deadline' || v === 'experience') return v
  throw new Error('invalid_slot')
}

// 引文匹配仅证明“说过”。低风险直录还要求信息逐字可见，且没有否定、推断或覆盖冲突。
function literal(excerpt: string, value: string) {
  return excerpt.includes(value) && !/[?？]|不一定|不想|不再|不是|并非|没说|没有说|未必|也许|可能|假如|如果|不(?:太|怎么|更)?(?:倾向|偏向|喜欢|能)|不要/.test(excerpt)
}

// 只记录失败类型，不将引用字符串带入异常或公开追踪。
export class UnboundReference extends Error {
  issue: 'missing' | 'invalidated' | 'wrong_kind'
  constructor(issue: UnboundReference['issue']) {
    super('unknown_reference')
    this.issue = issue
  }
}

export function projection(ctx: Context) {
  const refs = new Map(ctx.refs.map(b => [b.ref, b.row]))
  let rows = ctx.refs.map(b => b.row)
  const invalid = new Set<string>()
  const additions: GapRecord[] = []
  const seen = new Set<string>()
  let serial = 0
  const local = (): RowBase => {
    let id: string
    do { id = '@pending-' + ++serial } while (rows.some(r => r.id === id))
    return { scope: ctx.scope, id, version: 1, text: '' }
  }
  function resolve(ref: string, kind?: ContextRow['kind']) {
    const r = refs.get(ref)
    if (!r) throw new UnboundReference('missing')
    if (invalid.has(r.id)) throw new UnboundReference('invalidated')
    if (kind && r.kind !== kind) throw new UnboundReference('wrong_kind')
    return r
  }
  function cite(ref: string) {
    const r = resolve(ref)
    if (r.kind === 'candidate' || r.kind === 'gap' || (r.kind === 'message' && r.role !== 'user')
      || r.kind === 'fact' && r.state === 'pending') throw new Error('invalid_citation')
    return r.id
  }
  function pending(key: string) {
    rows.push({ ...local(), kind: 'candidate', slot: key })
  }
  function apply(value: Operation, source: Source | null) {
    const original = 'basis' in value ? value.basis : value.from
    if (original && (!source || resolve(original.ref, 'message').id !== source.id)) throw new Error('source_unavailable')
    const msg = original ? resolve(original.ref) : undefined
    const q = source?.quote ?? ''
    const key = JSON.stringify(value, Object.keys(value).sort()) + JSON.stringify(source)
    if (seen.has(key)) throw new Error('duplicate_operation')
    seen.add(key)

    function wrap(args: object, direct: boolean, part: Effect['part'] = 'content', assignment = false) {
      const effects: Effect[] = [{ part, mode: direct ? 'direct' : 'confirm' }]
      if (assignment) effects.push({ part: 'assignment', mode: 'confirm' })
      return { op: value.op, ...args, ...(source && { source }), effects }
    }
    function fact(name: Slot, next: Pick<FactRow, 'state' | 'text' | 'routeId'>, exact: boolean) {
      const previous = rows.find(r => r.kind === 'fact' && r.slot === name)
      const conflict = previous && previous.kind === 'fact' && (previous.state !== next.state ||
        previous.routeId !== next.routeId || previous.text !== next.text)
      const direct = exact && !conflict && !rows.some(r => r.kind === 'candidate' && r.slot === name)
      if (direct) {
        if (previous) {
          invalid.add(previous.id)
          rows = rows.filter(r => r !== previous)
        }
        rows.push({ ...local(), kind: 'fact', slot: name, ...next })
      } else pending(name)
      return direct
    }
    // 原句中截去否定词也不能获得直接写入资格。
    const text = msg?.text ?? ''
    const directText = (v: string) => literal(q, v) && literal(text, v) &&
      !(msg?.kind === 'message' && (msg.negation || msg.correction))
    switch (value.op) {
      case 'add_route':
        if (rows.some(r => r.kind === 'route' && r.text === value.label)) throw new Error('duplicate_route')
        pending('routes')
        return wrap({ label: value.label }, false)
      case 'withdraw_route':
      case 'rename_route': {
        const route = resolve(value.route, 'route').id
        invalid.add(route)
        pending('routes')
        return wrap({ route, ...(value.op === 'rename_route' && { label: value.label }) }, false)
      }
      case 'set_lean': {
        const r = resolve(value.route, 'route')
        // 必须看原消息里的主语，不能靠截掉「别人」或「也许」得到直接确认。
        const preference = /倾向|偏好|想选|偏向|更喜欢|宁可|宁愿|更愿意/.exec(q)
        const prefix = text.slice(0, (source?.start ?? 0) + (preference?.index ?? 0))
        const self = /(?:^|[，,。；;！!\n])\s*(?:我|本人)?(?:目前|现在|暂时|其实|还是|个人|确实|更|比较|有点)*$/.test(prefix)
        const rest = preference ? q.slice(preference.index + preference[0].length).trimStart() : ''
        const direct = fact('lean', { text: r.text, state: 'known', routeId: r.id },
          directText(r.text) && !!preference && self && (rest.startsWith(r.text) || rest.replace(/^(?:于|选择|做|走|选)[「“\s]*/, '').startsWith(r.text)))
        return wrap({ route: r.id }, direct)
      }
      case 'set_fact': {
        const name = slot(value.slot)
        if (name === 'lean') throw new Error('use_set_lean')
        const direct = fact(name, { text: value.value, state: 'known' }, directText(value.value))
        return wrap({ slot: name, value: value.value }, direct)
      }
      case 'mark': {
        const name = slot(value.slot)
        const none = name === 'lean' ? /(?:没有|暂无|没什么|无)倾向|不偏向任何一方/ : /没有|暂无|不限|无/
        const subject = { lean: /倾向|偏向|偏好/, limit: /限制|约束|底线/, deadline: /期限|截止|最迟/, experience: /经历|经验/ }
        const explicit = subject[name].test(q) && (value.status === 'none' ? none : /不确定|还没想好|不知道/).test(q) &&
          !/不是|没说|并非|不愿|不想说|[?？]/.test(text)
        const direct = fact(name, { text: q, state: value.status }, explicit)
        return wrap({ slot: name, status: value.status }, direct)
      }
      case 'add_reason': {
        const route = value.route ? resolve(value.route, 'route').id : undefined
        if (route) pending('reason:' + route)
        return wrap({ text: value.text, ...(route && { route }) }, directText(value.text), 'content', !!route)
      }
      case 'add_note':
        return wrap({ text: value.text, ...(value.about && { about: resolve(value.about).id }) }, directText(value.text))
      case 'add_condition':
        return wrap({ name: value.name, values: value.values, routes: value.routes.map(r => resolve(r, 'route').id) }, false)
      case 'add_gap': {
        const about = value.about.map(ref => {
          const row = resolve(ref)
          if (!['route', 'reason', 'condition', 'note'].includes(row.kind)) throw new Error('invalid_gap')
          return row.id
        })
        if (!source || ctx.gaps.some(g => g.gap.question === value.question) ||
          rows.some(r => r.kind === 'gap' && r.text === value.question)) throw new Error('invalid_gap')
        const base = local()
        const gap: GapRecord = { ...base, kind: 'gap', status: 'open', text: value.question, gapKind: value.kind,
          key: base.id, about, basis: { id: source.id, version: source.version, quote: q } }
        additions.push(gap)
        if (additions.length > 2) throw new Error('gap_limit')
        rows = addGaps(rows, [gap])
        return wrap({ kind: value.kind, about, question: value.question }, true, 'gap')
      }
      case 'resolve_gap': {
        const target = ctx.gaps.find(g => g.ref === value.gap)?.gap
        if (!target || target.about.some(x => invalid.has(x)) || !source) throw new Error('invalid_gap')
        const prior = rows.find(r => r.kind === 'gap' && r.key === target.key)
        const g: GapRecord = { ...local(), kind: 'gap', status: value.status, gapKind: target.kind, key: target.key,
          text: target.question, about: target.about }
        if (prior) invalid.add(prior.id)
        rows = [...rows.filter(r => r !== prior), g]
        return wrap({ gap: target.key, status: value.status }, true, 'gap')
      }
    }
  }
  function review() {
    const result = serial ? assess(rows, ctx.reviewOptions) : ctx.review
    // 理解模式的候选已经按增益选过，新增路线导致重排时仅复验它是否仍为待问缺口。
    const candidates = ctx.reviewOptions.understanding ? result.open : result.askable
    const askable = ctx.gaps.filter(({ ref, gap }) => ctx.askable.includes(ref)
      && !gap.about.some(id => invalid.has(id)) && candidates.some(g => g.key === gap.key && g.action === 'ask')).map(g => g.ref)
    return { result, askable }
  }
  return { resolve, cite, apply, review }
}
