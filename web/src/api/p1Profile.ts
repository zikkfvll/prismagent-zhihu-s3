// 五层剖面生成前的准备：把对话账本（路线、倾向、理由、条件）和上次整理的配置合成 decision_configure，
// 并算出还缺哪几项，让准备卡只问缺的那几句。后端门槛（gate）不变：这里只负责把本人已说过、或在准备卡上补的内容带上。
import type { Config } from '@prism/contracts/decision'

type LedgerLike = {
  routes?: { id: string; label: string; lean?: boolean }[]
  facts?: { id: string; slot: string; text: string; status: string; routeId?: string }[]
  reasons?: { id: string; text: string; routeId?: string }[]
  conditions?: { id: string; name: string; values: [string, string]; routes: string[] }[]
}

type PrevConfig = Partial<Pick<Config, 'routes' | 'reasons' | 'conditions' | 'lean' | 'assumption'>>

export type LeanChoice = string | 'none'

export interface ProfileInput {
  /** 本人在准备卡上选的倾向：路线 id 或 'none'（明确没有倾向）。 */
  lean?: LeanChoice
  /** 每条路线补一句理由。 */
  reasons?: Record<string, string>
  assumption?: string
  /** 一句「什么变了会改变判断」，作为关联理由的条件。 */
  condition?: string
}

export interface ProfileDraft {
  routes: { id: string; label: string }[]
  reasons: { id: string; routeId: string; text: string }[]
  /** 对话里说过、但还没归到具体路线的理由，供本人点选。 */
  looseReasons: { id: string; text: string }[]
  lean: string | null
  /** 对话里说过的倾向原文，及按路线名匹配到的路线。准备卡没有另选时，就按本人这句原话记。 */
  leanHint?: { text: string; routeId?: string }
  assumption: string
  /** 本人说过的前提、没把握的事和硬条件，按这个顺序补成剖面里可以改变判断的条件。 */
  open: { text: string; options: [string, string] }[]
  conditions: Config['conditions']
  /** 对话账本里的条件所涉及的路线：理由补上后按路线关联。 */
  conditionRoutes: Record<string, string[]>
  needs: { lean: boolean; reasons: string[]; assumption: boolean; condition: boolean }
}

const special = ['none', 'declined', 'unsure']
const safe = (raw: string, prefix: string) => /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : (prefix + raw.replace(/[^A-Za-z0-9_-]/g, '')).slice(0, 64)
const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').trim()

/** 按两字片段重合度把一句倾向原文对到路线名；只有唯一最高分时才给出。 */
export function matchRoute(text: string, routes: { id: string; label: string }[]) {
  const grams = (s: string) => { const t = norm(s); const out = new Set<string>(); for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2)); return out }
  const source = grams(text)
  const scored = routes.map(r => {
    const g = grams(r.label)
    let hit = 0
    for (const x of g) if (source.has(x)) hit++
    return { id: r.id, score: g.size ? hit / g.size : 0 }
  }).sort((a, b) => b.score - a.score)
  if (!scored.length || scored[0].score === 0) return undefined
  const label = (id: string) => norm(routes.find(r => r.id === id)!.label)
  const tied = scored.filter(r => r.score === scored[0].score).sort((a, b) => label(b.id).length - label(a.id).length)
  // 「暂不扩店」同时含有「扩店」，并列时取更完整的那条；其余并列说不清，不猜。
  if (tied.length > 1 && !tied.slice(1).every(r => label(tied[0].id).includes(label(r.id)))) return undefined
  const picked = label(tied[0].id), said = norm(text)
  // 「不想扩店」不是倾向「扩店」：原话在匹配处前有否定、而路线名本身没有，就不认。
  if (!/[不别没]/.test(picked)) for (let i = 0; i < picked.length - 1; i++) {
    const at = said.indexOf(picked.slice(i, i + 2))
    if (at >= 0 && /[不别没][^，。；、,;]{0,4}$/.test(said.slice(0, at))) return undefined
  }
  return tied[0].id
}

/** 能不能当成「会变的条件」：要去问、去查的打算，和已经发生的经历，都不是。 */
const changeable = (text: string) => /能不能|会不会|有没有|是不是|是否|能否|可否/.test(text) ||
  !/(要|得|先|去|想|帮|请)[^，。；]{0,6}(问清|问问|问一|查|打听|核实|确认|弄清|了解|搜)/.test(text) &&
  !/(了|已经?|有)(快|将近|差不多)?[一二两三四五六七八九十几半\d]+(多)?(年|个月|个多月|天|周)(了|多)?$/.test(text.replace(/[。！!，,\s]+$/, ''))

type Said = { key: string; quotes?: string[] }[] | undefined

export function profileDraft(ledger: LedgerLike | undefined, prev: PrevConfig | null | undefined, said?: Said): ProfileDraft {
  const quotes = (key: string) => said?.find(d => d.key === key)?.quotes ?? []
  const prevRoutes = (prev?.routes ?? []).filter(r => r.accepted)
  const routes = (prevRoutes.length >= 2 ? prevRoutes : (ledger?.routes ?? []))
    .map(r => ({ id: r.id, label: r.label })).slice(0, 3)
  const has = (id?: string) => !!id && routes.some(r => r.id === id)

  const reasons: ProfileDraft['reasons'] = []
  const seen = new Set<string>()
  const add = (r: { id: string; routeId: string; text: string }) => {
    const key = r.routeId + '\0' + norm(r.text)
    if (!has(r.routeId) || !r.text.trim() || seen.has(key) || reasons.some(x => x.id === r.id)) return
    seen.add(key)
    reasons.push({ id: r.id, routeId: r.routeId, text: r.text })
  }
  for (const r of prev?.reasons ?? []) add(r)
  for (const r of ledger?.reasons ?? []) if (r.routeId) add({ id: safe(r.id, 'r_'), routeId: r.routeId, text: r.text })
  const looseReasons = (ledger?.reasons ?? []).filter(r => !has(r.routeId)).map(r => ({ id: r.id, text: r.text }))
  // 账本没记成理由时，用本人说倾向和在意的原话顶上。
  for (const [i, text] of [...quotes('lean'), ...quotes('values')].entries())
    if (!looseReasons.some(r => norm(r.text).includes(norm(text)) || norm(text).includes(norm(r.text)))) looseReasons.push({ id: 'said-' + i, text })

  const leanFact = ledger?.facts?.find(f => f.slot === 'lean')
  const prevLean = prev?.lean && (special.includes(prev.lean) || has(prev.lean)) ? prev.lean : null
  const ledgerLean = ledger?.routes?.find(r => r.lean && has(r.id))?.id
    ?? (leanFact?.status === 'confirmed' && has(leanFact.routeId) ? leanFact.routeId : undefined)
    ?? (leanFact?.status === 'none' ? 'none' : undefined)
  const lean = prevLean ?? ledgerLean ?? null
  const leanText = leanFact?.text ?? quotes('lean').at(-1)
  const leanHint = !lean && leanText
    ? { text: leanText, routeId: has(leanFact?.routeId) ? leanFact!.routeId : special.includes(leanFact?.status ?? '') ? undefined : matchRoute(leanText, routes) }
    : undefined

  const conditions: Config['conditions'] = []
  const conditionRoutes: Record<string, string[]> = {}
  const labels = new Set<string>()
  const routeReasons = (ids: string[]) => reasons.filter(r => ids.includes(r.routeId)).map(r => r.id).slice(0, 24)
  for (const c of prev?.conditions ?? []) {
    if (labels.has(norm(c.label))) continue
    labels.add(norm(c.label))
    conditions.push({ ...c, reasonIds: c.reasonIds.filter(id => reasons.some(r => r.id === id)) })
  }
  for (const c of ledger?.conditions ?? []) {
    const linked = c.routes.filter(has)
    const id = safe(c.id, 'c_')
    if (!c.name.trim() || labels.has(norm(c.name)) || conditions.some(x => x.id === id) || norm(c.values[0]) === norm(c.values[1])) continue
    if (conditions.length >= 8) break
    labels.add(norm(c.name))
    conditionRoutes[id] = linked.length ? linked : routes.map(r => r.id)
    conditions.push({ id, label: c.name.slice(0, 100), options: [c.values[0].slice(0, 100), c.values[1].slice(0, 100)],
      reasonIds: routeReasons(conditionRoutes[id]) })
  }

  const assumption = (prev?.assumption?.trim() || quotes('assumptions').at(-1) || '').slice(0, 300)
  const limits = (ledger?.facts ?? []).filter(f => ['limit', 'deadline', 'experience'].includes(f.slot) && f.status !== 'none' && f.status !== 'unsure' && f.text.trim()).map(f => f.text.trim())
  return {
    routes, reasons, looseReasons, lean, leanHint, assumption,
    conditions, conditionRoutes,
    open: [...quotes('assumptions').map(text => ({ text, options: ['成立', '不成立'] as [string, string] })),
      ...quotes('unknowns').map(text => ({ text, options: ['核实后没问题', '核实后有问题'] as [string, string] })),
      ...limits.slice(0, 1).map(text => ({ text, options: ['保持不变', '发生变化'] as [string, string] }))],
    needs: {
      lean: !lean,
      reasons: routes.filter(r => !reasons.some(x => x.routeId === r.id)).map(r => r.id),
      assumption: !assumption,
      condition: !conditions.some(c => c.reasonIds.length || conditionRoutes[c.id]?.length),
    },
  }
}

/** 准备卡上补的内容并入草稿，得到要提交的配置（路线、倾向、理由、前提、条件）。 */
export function profileConfig(draft: ProfileDraft, input: ProfileInput, newId: () => string) {
  const reasons = [...draft.reasons]
  for (const route of draft.routes) {
    const text = input.reasons?.[route.id]?.trim().slice(0, 300)
    if (text && !reasons.some(r => r.routeId === route.id && norm(r.text) === norm(text))) reasons.push({ id: safe(newId(), 'r_'), routeId: route.id, text })
  }
  const lean = input.lean && (special.includes(input.lean) || draft.routes.some(r => r.id === input.lean)) ? input.lean : draft.lean ?? draft.leanHint?.routeId ?? null
  const conditions = draft.conditions.map(c => ({ ...c, reasonIds: [...c.reasonIds] }))
  // 理解度达标就能生成，不逼用户把每一项都填完：缺口用本人说过的原话补成最小结构，其余在剖面里标「待补充」。
  const side = lean && !special.includes(lean) ? lean : draft.leanHint?.routeId
  if (!reasons.length && side) for (const r of draft.looseReasons.slice(0, 3)) reasons.push({ id: safe(r.id, 'r_'), routeId: side, text: r.text.slice(0, 300) })
  // 对话里的条件在理由补上后，按它涉及的路线关联到这些理由。
  for (const c of conditions) {
    const linked = draft.conditionRoutes[c.id]
    if (linked) c.reasonIds = [...new Set([...c.reasonIds, ...reasons.filter(r => linked.includes(r.routeId)).map(r => r.id)])].slice(0, 24)
  }
  const text = input.condition?.trim().slice(0, 100)
  if (text && !conditions.some(c => norm(c.label) === norm(text)) && conditions.length < 8) {
    const leaning = lean && !special.includes(lean) ? reasons.filter(r => r.routeId === lean) : []
    conditions.push({ id: safe(newId(), 'c_'), label: text, options: ['成立', '不成立'],
      reasonIds: (leaning.length ? leaning : reasons).map(r => r.id).slice(0, 24) })
  }
  const open = [...(input.assumption?.trim() ? [{ text: input.assumption.trim(), options: ['成立', '不成立'] as [string, string] }] : []), ...draft.open]
  // 有像样的条件就不用打算和经历凑数；一条都没有时仍按原话补，免得整份剖面生成不了。
  const usable = open.filter(x => changeable(x.text))
  for (const { text: raw, options } of !reasons.length ? [] : usable.length || conditions.some(c => c.reasonIds.length) ? usable : open) {
    if (conditions.filter(c => c.reasonIds.length).length >= 3 || conditions.length >= 8) break
    const label = raw.slice(0, 90)
    // 「前提是公司别总加班」和「公司别总加班」是同一件事，只留一条。
    if (!conditions.some(c => norm(c.label).includes(norm(label)) || norm(label).includes(norm(c.label)))) conditions.push({ id: safe(newId(), 'c_'), label, options: [...options], reasonIds: reasons.map(r => r.id).slice(0, 24) })
  }
  return {
    routes: draft.routes.map(r => ({ id: r.id, label: r.label, accepted: true, lean: r.id === lean })),
    lean,
    reasons: reasons.slice(0, 24),
    assumption: (input.assumption?.trim() || draft.assumption).slice(0, 300),
    conditions: conditions.slice(0, 8),
  }
}

/** 与后端 profileReady 的结构要求一致：两条路线，且至少一个条件挂着理由。 */
export const profileEnough = (config: ReturnType<typeof profileConfig>) =>
  config.routes.length >= 2 && config.conditions.some(c => c.reasonIds.length > 0)
