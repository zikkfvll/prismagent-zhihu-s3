import { assess, type ContextRow, type Scope } from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import type {
  Bit, Board, Comparison, Config, Correction, Decision, DecisionCommand, Diff, Draft, FrozenDecision,
  Result, Scenario, Source, Value, Version,
} from '@prism/contracts/decision'

export const version = 'decision-v1'
export const ruleVersion = 'effect-weeks-v1'

export interface State {
  config:Config|null
  values:Value[]
  corrections:Correction[]
  scenarios:Scenario[]
  draft?:Draft
  comparison?:Comparison
  board?:Board
  research?:Source[]
  nextNumber:number
}

export function blank():State {
  return {config:null,values:[],corrections:[],scenarios:[],nextNumber:1}
}

export function requireState<T>(x:T|null|undefined|false):T {
  if (!x) throw new Error('conflict')
  return x
}

export function gate(scope:Scope, c:Config|null, message?:{id:string,version:number}):Decision['gate'] {
  const rows:ContextRow[] = []
  const stale = !!c?.basis && (message?.id !== c.basis.messageId || message.version !== c.basis.version)
  const row = (id:string,text:string) => ({scope, id, text, version:c?.basis?.version ?? 1})
  if (c && !stale) {
    const accepted = c.routes.filter(r => r.accepted)
    for (const r of accepted) rows.push({...row(r.id,r.label), kind:'route'})
    const reasons = c.reasons.filter(r => accepted.some(a => a.id === r.routeId))
    for (const r of reasons) rows.push({...row(r.id,r.text),kind:'reason',routeId:r.routeId,specific:true})
    for (const x of c.conditions) rows.push({...row(x.id,x.label),kind:'condition',reasonIds:x.reasonIds})
    if (c.assumption.trim()) rows.push({...row('assumption',c.assumption),kind:'assumption'})
    if (c.lean) rows.push({...row('lean',c.lean),kind:'fact',slot:'lean',routeId:c.lean,
      state:c.lean === 'none' || c.lean === 'declined' || c.lean === 'unsure' ? c.lean : 'known'})
  }
  const {progress, blockers, missing, ready} = assess(rows)
  if (!c?.basis || stale) missing.push('current_message')
  return {ready:ready && !missing.length && progress >= 60,progress,blockers,missing,stale}
}

// 理解度达到 60% 就能生成。这里只留剖面成图所需的最小结构：两条路线，加一条挂着理由的条件。
// 倾向、前提、每条路线各自的理由都可以缺，缺的在剖面里标「待补充」。
export function profileReady(c:Config|null, status:Pick<Decision['gate'],'stale'>, understandingReady:boolean) {
  if (!understandingReady || !c?.basis || status.stale) return false
  const accepted = new Set(c.routes.filter(r => r.accepted).map(r => r.id))
  if (accepted.size < 2) return false
  const reasons = new Set(c.reasons.filter(r => accepted.has(r.routeId) && r.text.trim()).map(r => r.id))
  return c.conditions.some(x => x.reasonIds.some(id => reasons.has(id)))
}

// 试算不把 null 变成 0，也不将没有登记的影响当成“无影响”。
export function calculate(c:Config, values:Value[]):Result[] {
  const accepted = c.routes.filter(r => r.accepted)
  if (accepted.length < 2) return []
  const active = c.conditions.map(condition => {
    const v = requireState(values.find(v => v.conditionId === condition.id))
    return {condition, value:v.verified ?? v.value, fact:v.verified !== null}
  })
  const limit = c.weekLimit
  const total = !active.length || active.some(x => x.value === null || !x.condition.weeks) ? null :
    active.reduce((sum,x) => sum + x.condition.weeks![x.value!],0)
  return accepted.map(r => ({
    routeId:r.id, lines:active.map(({condition,value,fact}) => ({
      conditionId:condition.id, value,
      effect:value === null ? null : condition.effects?.find(e => e.routeId === r.id)?.values[value] ?? null,
      basis:value === null ? 'unknown' : fact ? 'fact' : 'trial',
    })),
    ...(limit !== undefined && {weeks:{total,limit,state:total === null ? 'unknown' : total <= limit ? 'fits' : 'over'}}),
  }))
}

// 规则升级或依赖缺失后仍可回看原快照。现行规则不能替旧结果生成解释。
export function canExplain(s:Scenario) {
  return !s.readOnly && s.ruleVersion===ruleVersion && s.result.some(r=>r.lines.length) &&
    digest(calculate(s.config,s.values))===digest(s.result)
}

export function configure(s:State,c:Config) {
  // 同一条件改掉定义后不沿用旧事实。历史情景按当时版本独立保存。
  const unchanged = new Set(c.conditions.filter(x => s.config?.conditions.some(old =>
    old.id === x.id && old.label === x.label && digest(old.options) === digest(x.options))).map(x => x.id))
  requireState(!s.values.some(v => v.referenceId))
  s.values = c.conditions.map(x => unchanged.has(x.id) ? requireState(s.values.find(v => v.conditionId === x.id))
    : {conditionId:x.id,value:null,verified:null})
  s.corrections = s.corrections.filter(x => unchanged.has(x.conditionId))
  const board = s.board && s.config && carryBoard(s.board,s.config,c)
  s.config = c
  if (board) s.board = board
  else {
    delete s.board
    delete s.research
  }
  return !!board
}

// 只动条件、自定义变量或什么都没改时，剖面依据的原话、路线、理由、倾向和前提仍然成立，不必整份重做。
// 删掉的条件连同它的盲点撤下；改过的条件换上新名称，旧审查结论作废，未重新核查前不能按已审查选用。
function carryBoard(board:Board,before:Config,after:Config):Board|undefined {
  const frame = ({routes,reasons,lean,assumption,basis}:Config) => digest({routes,reasons,lean,assumption,basis})
  if (!typedBoard(board) || frame(before) !== frame(after)) return
  const kept = new Map(after.conditions.map(c => [c.id,c])), edited = new Set<string>()
  for (const old of before.conditions) {
    const now = kept.get(old.id)
    if (!now) continue
    if (digest(old.reasonIds) !== digest(now.reasonIds)) return
    if (old.label !== now.label || digest(old.options) !== digest(now.options)) edited.add(old.id)
  }
  const next = structuredClone(board)
  for (const layer of next.layers) {
    layer.nodes = layer.nodes.filter(n => !n.conditionId || kept.has(n.conditionId))
    for (const n of layer.nodes) if (n.conditionId && edited.has(n.conditionId)) {
      if (layer.kind === 'variable') n.text = kept.get(n.conditionId)!.label
      n.selectable = false
      delete n.selected
      delete n.review
    }
  }
  const gone = before.conditions.filter(c => !kept.has(c.id) || edited.has(c.id)).map(c => c.label+'的关联仍需核查')
  next.missing = [...new Set([...next.missing.filter(x => !gone.includes(x)),
    ...[...edited].map(id => kept.get(id)!.label+'已由你修改，尚未重新核查')])]
  return next
}

export function adjust(s:State, key:string, value:Bit|null, correctionId?:string) {
  const v = requireState(s.values.find(x => x.conditionId === key))
  if (correctionId && value !== null) {
    s.corrections.push({id:correctionId,conditionId:key,value,undone:false,previousId:v.correctionId})
    v.verified = value
    v.correctionId = correctionId
  } else {
    requireState(v.verified === null)
    v.value = value
  }
}

export function undo(s:State, id:string) {
  const correction = requireState(s.corrections.find(x => x.id === id && !x.undone))
  const value = requireState(s.values.find(v => v.conditionId === correction.conditionId && v.correctionId === id))
  correction.undone = true
  const previous = s.corrections.find(x => x.id === correction.previousId)
  value.correctionId = previous?.id
  value.verified = previous?.value ?? null
}

export function freeze(s:State,id:string):FrozenDecision {
  const config = requireState(s.config)
  const result = calculate(config,s.values)
  requireState(result.length >= 2)
  return structuredClone({id,ruleVersion,config,values:s.values,result,readOnly:false})
}

// 临时右端沿用当前输入、规则和本人草稿，不分配版本号，也不写版本表。
export function currentDraft(s:State):Version {
  const config=requireState(s.config)
  return {id:'current',number:0,draft:requireState(s.draft),config,values:s.values,
    ruleVersion,result:calculate(config,s.values),readOnly:false}
}

function fields(v:Version) {
  const out = new Map<string,[string,string]>()
  const put = (key:string,label:string,value:string) => out.set(key,[label,value])
  const route = (id:string)=>requireState(v.config.routes.find(r=>r.id===id)).label
  const reason = (id:string)=>{
    const r=requireState(v.config.reasons.find(r=>r.id===id))
    return '「'+route(r.routeId)+'」· '+r.text
  }
  const {lean}=v.config
  put('stance','判断',v.draft.stance)
  put('next','下一步',v.draft.next)
  put('reason','判断依据',v.draft.reason)
  put('assumption','前提',v.config.assumption)
  put('lean','倾向',lean===null?'未填写':lean==='none'?'无倾向':lean==='declined'?'不回答':lean==='unsure'?'尚不确定':route(lean))
  if (v.config.weekLimit !== undefined) put('limit','可用周数',String(v.config.weekLimit))
  for (const r of v.config.routes) put('route-'+r.id,'路线',r.label + (r.accepted ? '' : '（待认可）'))
  for (const r of v.config.reasons) put('why-'+r.id,'理由',reason(r.id))
  for (const c of v.config.conditions) {
    const x = requireState(v.values.find(x => x.conditionId === c.id))
    const n = x.verified ?? x.value
    const state = n === null ? '未设置' : c.options[n] + (x.verified !== null ? '（已核实）' : '（试算）')
    put('condition-'+c.id,'条件',c.label+' · '+state)
    // 绑定按稳定 ID 比较。数组顺序变化不会造成假差异，未取值的选项和未知影响也保留。
    for (const id of c.reasonIds) put('link-'+c.id+'.'+id,'「'+c.label+'」关联理由',reason(id))
    for (const bit of [0,1] as const) {
      const slot=c.id+'.'+bit, what='「'+c.label+'」·「'+c.options[bit]+'」'
      put('option-'+slot,'「'+c.label+'」选项'+(bit+1),c.options[bit])
      if (c.weeks) put('weeks-'+slot,what+'所需周数',String(c.weeks[bit]))
      for (const e of c.effects ?? []) {
        const effect=e.values[bit]
        put('effect-'+slot+'.'+e.routeId,what+'对「'+route(e.routeId)+'」的影响',
          effect ? ({favor:'有利',against:'不利',none:'无影响'})[effect] : '未知')
      }
    }
  }
  return out
}

export function compare(a:Version,b:Version,id:string):Comparison {
  requireState(a.id !== b.id && !a.readOnly && !b.readOnly)
  const left = fields(a), right = fields(b), diffs:Diff[] = []
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const before = left.get(key)?.[1] ?? null, after = right.get(key)?.[1] ?? null
    if (before === after) continue
    const field = right.get(key)?.[0] ?? left.get(key)![0]
    diffs.push({id:digest([a.id,b.id,key,before,after]),field,before,after})
  }
  return {id,leftId:a.id,rightId:b.id,diffs,authorized:false}
}

export function typedBoard(board:Board) {
  const order=['claim','assumption','evidence','blind','variable']
  const earlier=new Set<string>()
  if (board.readOnly || board.layers.length!==order.length) return false
  for (const [i,{kind,nodes}] of board.layers.entries()) {
    // 盲点和变量随条件走，条件可以被本人删空。
    if (kind!==order[i] || !nodes.length && kind!=='blind' && kind!=='variable') return false
    for (const n of nodes) {
      if (kind==='blind' || kind==='variable') {
        if (n.basisKind!=='node' || !n.basis.length || !n.basis.every(id=>earlier.has(id))) return false
      } else if (n.basis.length!==1 ||
        (kind==='claim'?n.basisKind!=='message':kind==='assumption'?n.basisKind!=='assumption':
          n.basisKind!=='reason' && n.basisKind!=='source')) return false
    }
    for (const n of nodes) {
      if (earlier.has(n.id)) return false
      earlier.add(n.id)
    }
  }
  return true
}

export function boardView(board:Board):Board {
  if (typedBoard(board)) return board
  return {...board,readOnly:true,missing:[...board.missing,'旧剖面缺少依据类型，仅可回看，请重新生成后再选用'],
    layers:board.layers.map(l=>({...l,nodes:l.nodes.map(n=>({...n,selectable:false,selected:undefined}))}))}
}

// 各层只引用更早生成的节点。外部原话、理由和材料即使同名，也不参与节点 ID 的级联。
export function withdrawRejected(board:Board) {
  const invalid=new Set<string>()
  for (const n of board.layers.flatMap(l=>l.nodes)) {
    if (n.choice==='reject' || n.basisKind==='node' && n.basis.some(k=>invalid.has(k))) {
      invalid.add(n.id)
      n.selectable=false
      delete n.selected
    }
  }
}

export function annotate(s:State, command:Extract<DecisionCommand,{kind:'decision_node'}>) {
  const board = requireState(s.board)
  requireState(typedBoard(board) && board.id === command.boardId)
  const nodes = board.layers.flatMap(l => l.nodes)
  const node = requireState(nodes.find(n => n.id === command.nodeId))
  if (command.action === 'seen') node.seen = true
  else if (command.action === 'select') {
    requireState(node.selectable && node.conditionId && node.choice !== 'reject' && !node.selected)
    node.selected = true
  } else {
    requireState(!node.choice && !node.selected)
    node.choice = command.action
    if (command.action === 'supplement') node.supplement = command.text
    if (command.action==='reject') withdrawRejected(board)
  }
}
