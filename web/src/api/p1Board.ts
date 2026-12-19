// 把新后端的五层剖面（decision.board）投影成原站剖面页使用的线索与材料，页面组件、版式和交互都沿用原站。
// 探索进度、已确认的主张与前提、材料对照等页面标注沿用 geoV2 的形状，先保存在本机浏览器。
import type { Board, Config, Node } from '@prism/contracts/decision'
import type { Clue, Matter, OfflineClue, OfflineMaterial } from '@prism/shared/domain/types'

export interface BoardExtras {
  /** 联网搜索得到的网页：只有标题和链接。 */
  sources?: { id: string; title: string; url: string; siteName?: string; site?: string; platform: 'web' | 'zhihu'; query?: string }[]
  materials?: { id: string; filename?: string; excerpt?: string }[]
  messages?: { id: string; text: string }[]
}
type Geo = NonNullable<Matter['geoV2']>
export interface BoardLocal { boardId?: string; geo: Geo; picked: string[]; edited: Record<string, string> }
export const blankLocal = (): BoardLocal => ({ geo: { started: false, explored: [], annotations: {} }, picked: [], edited: {} })

const statusOf = (n: Node): OfflineClue['status'] => n.choice === 'reject' ? '不相关' : n.choice === 'accept' ? '已认可' : n.choice === 'supplement' ? '已改' : '候选'
const short = (s: string, n = 20) => s.length > n ? s.slice(0, n - 1) + '…' : s
/** 变量名用引号包着本人原话时，页面上直接显示原话。 */
const plain = (s: string) => s.replace(/^「(.+)」$/s, '$1')

export function boardClues(board: Board, config: Config, extras: BoardExtras, local: BoardLocal): Clue[] {
  const layer = (kind: Board['layers'][number]['kind']) => board.layers.find(l => l.kind === kind)?.nodes ?? []
  const accepted = config.routes.filter(r => r.accepted)
  const base = (n: Node, text = n.text): OfflineClue => ({
    id: n.id, text: local.edited[n.id] ?? n.supplement ?? plain(text), kind: '可能原因', depth: '中层', quote: n.quote ?? '', links: [], materials: [],
    status: statusOf(n), picked: false, source: 'ai', ...(n.verify && { howToVerify: n.verify }), ...(n.why && { why: n.why }),
  } as OfflineClue)

  const proofs = layer('evidence')
  const material = (n: Node): OfflineMaterial | undefined => {
    const reason = n.basisKind === 'reason' ? config.reasons.find(r => r.id === n.basis[0]) : undefined
    if (!reason) return
    const route = accepted.find(r => r.id === reason.routeId)
    return {
      id: n.id, source: '你在对话里说过', platform: '用户', status: '用户转述', quote: reason.text, headline: short(reason.text),
      supports: n.why ?? (route ? '这是你考虑「' + route.label + '」的理由。' : '这是你说过的理由。'),
      limit: n.verify ?? '这是你自己的判断，还没有外部材料佐证。',
    } as OfflineMaterial
  }
  const said = proofs.flatMap(n => { const m = material(n); return m ? [{ node: n, material: m, routeId: config.reasons.find(r => r.id === n.basis[0])!.routeId }] : [] })
  const web = (extras.sources ?? []).slice(0, 8).map(s => ({
    id: s.id, source: s.siteName || s.site || '网页', platform: s.platform === 'zhihu' ? '知乎' : '网页', status: '仅链接', url: s.url, headline: s.title,
    supports: s.query ? '联网查「' + s.query + '」时找到。' : '联网搜索时找到。', limit: '只保存了标题和链接，请打开原文核对。', relation: '待复核',
  } as OfflineMaterial))
  const files = (extras.materials ?? []).slice(0, 6).map(m => ({
    id: m.id, source: m.filename || '你上传的材料', platform: '用户', status: '原文可核对', headline: m.filename || short(m.excerpt ?? '你上传的材料'),
    excerpt: m.excerpt, supports: '你上传的材料，回答里可以引用其中的原句。', limit: '需要对照你的具体情况使用。', relation: '待复核',
  } as OfflineMaterial))

  const hasLean = accepted.some(r => r.id === config.lean)
  // 理由支持它所属的路线；放在当前倾向下看，另一条路的理由就是反方依据。
  const claims = accepted.map((r, i): OfflineClue => ({
    id: 'route:' + r.id, text: r.label, kind: '可选方向', depth: '表层', quote: '', links: [], status: '候选', picked: false, source: 'user',
    said: '方向', layer: 'claim', routeId: r.id, lean: r.id === config.lean,
    materials: [
      ...said.filter(s => hasLean ? r.id === config.lean : s.routeId === r.id)
        .map(s => ({ ...s.material, relation: s.routeId === r.id ? '支持' as const : '反驳' as const })),
      ...((hasLean ? r.id === config.lean : i === 0) ? [...files, ...web] : []),
    ],
  }))

  const assumptions = layer('assumption').filter(n => !n.text.includes('待补充')).map(n => ({ ...base(n), layer: 'assumption' }))
  const variables = layer('variable').map((n): OfflineClue => {
    const c = config.conditions.find(x => x.id === n.conditionId)
    return { ...base(n, c?.label), layer: 'variable', picked: !!n.selected || local.picked.includes(n.id), quote: n.quote ?? '',
      links: n.basis.filter(id => layer('blind').some(b => b.id === id)),
      ...(c && { condition: c.id, conditionLabel: plain(c.label), conditionOptions: c.options }) }
  })
  const blind = layer('blind').map((n): OfflineClue => ({ ...base(n), kind: '可能没想到', depth: '深层', layer: 'blindspot',
    links: variables.filter(v => v.links.includes(n.id)).map(v => v.id) }))
  // 推断的前提和盲区若出自同一句原话，就连上线，供页面画关联图。
  for (const a of assumptions) a.links = blind.filter(b => a.quote && b.quote && (a.quote.includes(b.quote) || b.quote.includes(a.quote))).map(b => b.id)
  return [...claims, ...assumptions, ...blind, ...variables].map(c => ({ ...c, revision: 1, ...(c.condition && { conditionRevision: 1 }) })) as Clue[]
}

/** 与原站 geoBegin / geoVisit / geoAnnotate 的行为一致。 */
const order = [0, 2, 1, 3, 4]
export function reduceGeo(geo: Geo, command: { type: string; [key: string]: unknown }): Geo {
  const next: Geo = structuredClone(geo)
  if (command.type === 'geoAnnotate') {
    const { type: _type, key, ...patch } = command
    next.annotations[String(key)] = { ...next.annotations[String(key)], ...patch }
    return next
  }
  const index = command.index as number
  if (!Number.isInteger(index) || index < 0 || index >= order.length) return next
  if (command.type === 'geoBegin') { next.started = true; next.active = index; return next }
  if (!next.explored.includes(index)) next.explored.push(index)
  if (command.excavated) next.active = order.find(i => !next.explored.includes(i)) ?? -1
  return next
}

const key = (matterId: string) => 'prism.p1.board.' + matterId
const memory = new Map<string, BoardLocal>()
export function readLocal(matterId: string, boardId?: string): BoardLocal {
  let value = memory.get(matterId)
  if (!value) {
    try { value = JSON.parse(localStorage.getItem(key(matterId)) ?? 'null') ?? undefined } catch { /* 无痕模式 */ }
    value ??= blankLocal()
  }
  // 重新生成后节点都换了，勘探进度从头开始；本人写过的标注保留。
  if (boardId && value.boardId !== boardId) value = { boardId, geo: { started: false, explored: [], annotations: value.geo.annotations ?? {} }, picked: [], edited: {} }
  memory.set(matterId, value)
  return value
}
export function writeLocal(matterId: string, value: BoardLocal) {
  memory.set(matterId, value)
  try { localStorage.setItem(key(matterId), JSON.stringify(value)) } catch { /* 无痕模式 */ }
}
export function dropLocal(matterId: string) {
  memory.delete(matterId)
  try { localStorage.removeItem(key(matterId)) } catch { /* 无痕模式 */ }
}
