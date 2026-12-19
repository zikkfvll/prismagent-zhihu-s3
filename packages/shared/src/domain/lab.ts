/**
 * 剖面进度与岔路实验室的数据规则（由本地适配器调用）。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码；
 * T02 重构从 web/src/v2/labState.ts 全量迁到 @prism/shared（前后端同一份纯计算），web 原入口改为转导。
 * 仍是函数式写法、未加类型；后续逐步补类型。
 */
import { LAB_CONDITION_LIMIT, LAB_ROUTE_LIMIT, validNumberVariable } from './labConfig.ts'
export { configurationIssue } from './labConfig.ts'
import { uid as Oe } from './id.ts'
import { conditionImpact, draftJudgment as C, frozenOption, judge as S, key, pinStatus, remapOption, results, sampleOption, verifiedFacts, weeks } from './rules.ts'
import type { OfflineClue as Clue, OfflineCondition as Condition, RuleMatter as Matter, Pin, PlanReview, ReviewReason, OfflineReason as Reason, OfflineMatter, ScenarioGuide, Note } from './types.ts'

// shared 的 tsconfig 只启用 ES2022 lib（不含 DOM / Node 类型），这里声明本模块用到的
// 平台全局；运行时由 Node 24、Workers 与浏览器提供，不需要 polyfill。
declare const structuredClone: <T>(value: T) => T

// 五层剖面（web/src/features/strata.tsx 的 LAYERS）在命令校验里只用到“层数 + 下标”；
// 层的名称与图标属于前端渲染，shared 不引 React/features，这里只保留层下标。
const geoLayerIndexes = [0, 1, 2, 3, 4]

export const clone = <T>(value: T): T => structuredClone(value)

export function setValues(m: Matter, values: Matter['values']) {
  // 明确传入的取值（含 null，表示还没填）原样保留；没传的条件按第一种情况
  m.values = Object.fromEntries(
    m.conditions.map((c) => [c.id, Object.hasOwn(values, c.id) ? values[c.id] : c.verified ?? 0]),
  )
  recordSeenValues(m)
}
export function recordSeenValues(m: Matter) {
  if (!m.labReady || !m.seen) return
  const position = key(m.values)
  if (!m.seen.includes(position)) m.seen.push(position)
}
export function findCondition(n: Clue, s: ScenarioGuide): Condition {
  const template = s.conditions.find(c => c.id === n.condition)
  return {
    id: n.condition ?? n.id,
    label: n.conditionLabel ?? template?.label ?? n.text,
    values: clone(n.conditionOptions ?? template?.values ?? ['成立', '不成立']),
    verified: null,
    revision: n.conditionRevision,
    ref: n.ref,
  }
}

export function carriedCondition(m: Pick<Matter, 'facts' | 'labV2'>, candidate: Condition): Condition {
  const fact = m.facts[candidate.id]
  return {...candidate, label:fact?.label ?? candidate.label,
    values:clone(fact?.values ?? m.labV2?.retiredOptions?.[candidate.id] ?? candidate.values),
    verified:fact?.verified ?? null, revision:fact?.revision ?? m.labV2?.retiredRevisions?.[candidate.id] ?? candidate.revision}
}

// All linked conditions are required. Keeping only a matching subset would weaken the reason.
export function remapReasonLinks(reason: Reason, resolve: (link: Reason['links'][number]) => number | null) {
  for (const link of reason.links) {
    const value = resolve(link)
    if (value === null) {
      reason.links = []
      return
    }
    link.value = value
  }
}

/**
 * 进岔路时组装理由（V1）：模型随认知剖面给出的理由与条件对应（样例来自剧本），
 * 加上用户在对话里说过的理由；用户改挂、取消过的保留原样。
 */
function buildReasons(m: Matter, s: ScenarioGuide): Reason[] {
  const routes = new Set(m.routes.map((r) => r.id))
  const kept = clone(m.reasons).map(reason => routes.has(reason.route) ? { ...reason, associationStatus: undefined }
    : { ...reason, associationStatus: reason.associationStatus ?? '待关联' as const })
  const removed = new Set(m.audit.filter((a) => a.id.startsWith('reason-removed:')).map((a) => a.id.slice(15)))
  for (const r of s.reasons)
    if (routes.has(r.route) && !kept.some((x) => x.id === r.id) && !removed.has(r.id)) {
      const reason = clone(r)
      remapReasonLinks(reason, link => {
        const live = m.conditions.find(c => c.id === link.condition)?.values ?? m.labV2?.retiredOptions?.[link.condition]
        return live ? remapOption(link.value, s.conditions.find(c => c.id === link.condition)?.values, live) : link.value
      })
      kept.push(reason)
    }
  const own = m.known.reason
  if (own && !kept.some((x) => x.id === 'user-reason') && !removed.has('user-reason'))
    kept.unshift({ id: 'user-reason', route: '', associationStatus: '待关联', source: 'user', text: own, links: [] })
  const admitted = new Map(m.conditions.map(condition => [condition.id, condition]))
  const picked = m.clues.filter(node => isConditionSource(node) && node.condition && admitted.has(node.condition))
  for (const reason of kept) {
    // 手动修改过的理由或已有前提的理由保留用户的选择。
    if (reason.check || reason.links.length || (reason.revision ?? 1) > 1) continue
    const source = m.clues.find(node => node.id === reason.id)
    const links = new Map<string, number>()
    for (const node of picked) {
      if (!node.links.includes(reason.id) && !source?.links.includes(node.id)) continue
      const row = admitted.get(node.condition!)!
      const value = remapOption(0, findCondition(node, s).values, row.values)
      if (value !== null) links.set(row.id, value)
    }
    if (links.size) reason.links = Array.from(links, ([condition, value]) => ({condition,value}))
  }
  return kept
}

export function seedReasons(m: OfflineMatter, scenario: ScenarioGuide) {
  m.reasons = buildReasons(m, scenario)
}

export function rememberOutsideLab(m: Matter, row: Condition, current: number | null | undefined) {
  const lab = m.labV2 ??= {custom:[], values:{}, baseline:{}}
  const options = lab.retiredOptions ??= {}
  options[row.id] = [...row.values]
  if (row.revision !== undefined) (lab.retiredRevisions ??= {})[row.id] = row.revision
  if (current !== undefined) (lab.retiredValues ??= {})[row.id] = current
}

export function rememberRemovedOptions(m: Matter, remaining: Condition[]) {
  for (const old of m.conditions) {
    if (remaining.some(c => c.id === old.id)) continue
    rememberOutsideLab(m, old, m.values[old.id])
  }
}

function isConditionSource(node: Clue) {
  return node.picked && node.status !== '不相关' && (node.kind === '可能原因' || node.kind === '可能没想到')
}

type CarryInputs = Pick<Matter,'setup' | 'routes' | 'conditions' | 'clues' | 'facts' | 'labV2' | 'references' | 'boardCarry'>
interface CarrySources {
  routes: ReadonlyMap<string,string>
  conditions: ReadonlyMap<string,Condition>
}
function pickedEntries(m: CarryInputs, scenario: ScenarioGuide, sources?: CarrySources) {
  const picked = m.clues.filter((n) => n.picked && n.status !== '不相关')
  const rs = picked.filter((n) => n.kind === '可选方向').map(({ id, text }) => ({ id: sources?.routes.get(id) ?? id, text }))
  const cs = picked
    .filter(isConditionSource)
    .flatMap((n) => {
      if (!n.ref) return [findCondition(n, scenario)]
      const source = m.references.find((r) => r.id === n.ref)
      return (source?.conditions ?? []).map((c) => ({
        id: n.ref + '/' + c.id,
        label: c.text,
        values: ['成立', '不成立'] as [string, string],
        verified: null,
        ref: n.ref,
      }))
    })
  return { routes: rs, conditions: cs.map(c => carriedCondition(m, sources?.conditions.get(c.id) ?? c)) }
}

function mergeCarried<T extends { id: string }>(previous: T[], picked: T[], label: (item: T) => string, limit: number) {
  const rows = new Map<string, T>()
  const names = new Set<string>()
  for (const item of [...previous, ...picked]) {
    if (rows.size >= limit) break
    const name = label(item).trim()
    if (rows.has(item.id) || (name && names.has(name))) continue
    rows.set(item.id, item)
    if (name) names.add(name)
  }
  return rows
}

/** 生成待写入的条目。线上写入方负责分配/更新修订号，再发布 Matter。 */
export function planLabEntries(m: CarryInputs, scenario: ScenarioGuide, sources?: CarrySources) {
  const previous = m.setup ?? m
  const picked = pickedEntries(m, scenario, sources)
  const routes = mergeCarried(previous.routes, picked.routes, (row: Note) => row.text, LAB_ROUTE_LIMIT)
  const conditions = mergeCarried(previous.conditions, picked.conditions, (row: Condition) => row.label, LAB_CONDITION_LIMIT)
  const acceptedIds = new Set([...routes.keys(), ...conditions.keys()])
  const boardCarry = [...new Set([...m.boardCarry, ...picked.routes.map(r => r.id), ...picked.conditions.map(c => c.id)])]
    .filter(id => acceptedIds.has(id))
  return { routes:[...routes.values()], conditions:[...conditions.values()], boardCarry }
}

export function planLabCarry(m: Matter, scenario: ScenarioGuide) {
  const entries = planLabEntries(m, scenario)
  return clone({...entries, reasons:buildReasons({...m, ...entries}, scenario)})
}

export function restoreLabConditions(m: OfflineMatter, conditions: Condition[], initialValue: number | null = null) {
  const settings = m.labV2
  const retired = settings?.retiredValues ?? {}
  const values = {...m.values}
  for (const {id, verified} of conditions) {
    if (!Object.hasOwn(values,id)) values[id] = Object.hasOwn(retired,id) ? retired[id] : verified ?? initialValue
    delete retired[id]
    if (settings?.retiredOptions) delete settings.retiredOptions[id]
    if (settings?.retiredRevisions) delete settings.retiredRevisions[id]
  }
  m.conditions = conditions
  setValues(m, values)
}

export class LabSnapshotError extends Error {
  readonly reason: 'not_found' | 'reference_revoked' | 'snapshot_current'

  constructor(reason: LabSnapshotError['reason']) {
    super(reason === 'not_found' ? '找不到这个快照。' : '这个快照当前不能重算。')
    this.reason = reason
  }
}

export function V2GeoState(matter: any, command: any) {
  const geo = matter.geoV2 ?? (matter.geoV2 = {started:false,explored:[],annotations:{}});
  if (command.type==="geoAnnotate") {
    // 命令只带要改的字段（纯数据），在原有标记上覆盖这些字段
    const {type,key,...fields}=command;
    const current=Object.hasOwn(geo.annotations,key)?geo.annotations[key]:{};
    geo.annotations[key]=key==='decision-review' && fields.review
      ? {...current,review:{...current.review,...fields.review}}
      : {...current,...fields};
    matter.updated=Date.now();
    return "已保存到当前事项";
  }
  if (!Number.isInteger(command.index) || command.index<0 || command.index>=geoLayerIndexes.length) return;
  if (command.type==="geoBegin") {
    geo.started=true;
    geo.active=command.index;
  } else {
    if (!geo.explored.includes(command.index)) geo.explored.push(command.index);
    if (command.excavated) {
      geo.active=geoLayerIndexes.findIndex((index: number)=>index>command.index&&!geo.explored.includes(index));
      if (geo.active<0) geo.active=geoLayerIndexes.findIndex((index: number)=>!geo.explored.includes(index));
    }
  }
  matter.updated=Date.now();
}

export const V2LabStateLabels: Record<string, string> = {yes:"当前成立", no:"当前未满足", unknown:"暂无法判断"};
export const V2LabConditionLimit = LAB_CONDITION_LIMIT;

export function V2LabVariables(matter: any, scenario: any) {
  const binary = matter.conditions.map((condition: any)=>({
    id:condition.id,label:condition.label,kind:"binary",options:condition.values,
    locked:condition.verified!=null,verified:condition.verified??null,
    hint:condition.ref?"来自已引用的历史判断，可在当前事项中情景推演。":"用选定情况检查这条前提。"
  }));
  const configuredMetrics = scenario.metrics.filter((metric: { id: string }) => Object.hasOwn(matter.metrics, metric.id));
  const usedMetrics=matter.reasons.some((reason: any)=>reason.check==="weeks") ? scenario.metrics :
    configuredMetrics.some((metric: { fixed?: number }) => metric.fixed !== undefined) ? configuredMetrics : [];
  const metrics = usedMetrics.map((metric: any)=>({
    ...metric,id:"metric/"+metric.id,kind:"number",step:1,unit:"周",locked:metric.fixed!=null
  }));
  return [...binary,...metrics.filter((metric: any)=>!metric.locked),...matter.labV2?.custom??[],...metrics.filter((metric: any)=>metric.locked)];
}

export function V2LabValues(matter: any, variables: any) {
  return Object.fromEntries(variables.map((variable: any)=>{
    let value;
    if (variable.custom) value=Object.hasOwn(matter.labV2?.values??{},variable.id)?matter.labV2.values[variable.id]:variable.initial;
    else if (variable.kind==="number") value=variable.fixed??matter.metrics[variable.id.slice(7)]??null;
    else value=variable.verified??matter.values[variable.id]??null;
    return [variable.id,value??(variable.kind==="constraint"?"":null)];
  }));
}

export function V2LabVariableText(variable: any, value: any) {
  if (value==null || typeof value==="string"&&!value.trim()) return "未设置";
  if (variable.kind==="number") return String(value)+(variable.unit?" "+variable.unit:"");
  return variable.options?.[value]??String(value);
}

export function V2LabFillValues(matter: any, variables: any, proposed: any) {
  const current=V2LabValues(matter,variables);
  for (const variable of variables) {
    if (!variable.locked && Object.hasOwn(proposed,variable.id)) current[variable.id]=proposed[variable.id];
  }
  return current;
}

export function V2LabSetValue(matter: any, variable: any, value: any) {
  if (variable.locked) return;
  if (variable.custom) matter.labV2.values[variable.id]=value;
  else if (variable.kind==="number") matter.metrics[variable.id.slice(7)]=value;
  else matter.values[variable.id]=value;
}

export function V2LabCheckCustom(variable: any, value: any): ReviewReason {
  const rule=variable.rule;
  const ordinal=rule.operator==="equals"?V2LabVariableText(variable,rule.target):null;
  const criteria=rule.operator==="min"?"至少 "+V2LabVariableText(variable,rule.target):
    rule.operator==="max"?"至多 "+V2LabVariableText(variable,rule.target):
      rule.operator==="equals"?"选择「"+ordinal+"」":"填写适用于当前方案的限制说明";
  const isSet=value!=null && !(typeof value==="string"&&!value.trim());
  const state=!isSet||rule.operator==="confirmed"?"unknown":
    (rule.operator==="min"?value>=rule.target:rule.operator==="max"?value<=rule.target:value===rule.target)?"yes":"no";
  return {
    id:variable.id,text:variable.label+" · "+criteria,state,basis:"用户设定",
    context:rule.operator==="confirmed"
      ? (isSet?"已记录「"+value+"」，其影响仍需核实。":"补充这项现实限制，再核实它会阻断哪些步骤。")
      : isSet?"本次设定为「"+V2LabVariableText(variable,value)+"」":"本次尚未设定取值",
  };
}

export function V2LabPlans(matter: any,scenario: any,variables: any,values: any): PlanReview[] {
  const metrics=Object.fromEntries(scenario.metrics.map((metric: any)=>[metric.id,values["metric/"+metric.id]]));
  // The original rules model the two demo contexts and use null for unknown numeric inputs.
  const original=S(matter,scenario,values,metrics);
  return original.map(plan=>{
    const id=plan.route.id;
    const linkedReasons=matter.reasons.filter((reason: any)=>reason.route===id);
    const knownConditions=new Set(linkedReasons.flatMap((reason: any)=>reason.links.map((link: any)=>link.condition)));
    const outcomes=(scenario.results??[]).filter((outcome: any)=>outcome.route===id && matter.conditions.some((condition: any)=>condition.id===outcome.condition));
    for (const outcome of outcomes) knownConditions.add(outcome.condition);
    for (const c of matter.conditions as Condition[]) {
      if (c.effects?.some(row=>row.route===id && row.effect!=='none')) knownConditions.add(c.id);
    }
    const relevant=variables.filter((variable: any)=>!variable.custom &&
      (knownConditions.has(variable.id)||variable.kind==="number"&&linkedReasons.some((reason: any)=>reason.check==="weeks")));
    const custom=variables.filter((variable: any)=>variable.custom&&variable.rule?.routeIds.includes(id));
    const reasons: ReviewReason[]=plan.reasons.map(reason=>{
      const source=linkedReasons.find((linked: any)=>linked.id===reason.id);
      const keys=source?.links.filter((link: any)=>matter.conditions.some((condition: any)=>condition.id===link.condition))??[];
      return {...reason,
        basis:source?.check==="weeks"?"按输入计算":reason.basis||"待核实",
        context:keys.map((link: any)=>{
          const variable=variables.find((item: any)=>item.id===link.condition);
          return variable?variable.label+" · "+V2LabVariableText(variable,values[link.condition]):"";
        }).filter(Boolean).join(" / ")};
    });
    reasons.push(...custom.map((variable: any)=>V2LabCheckCustom(variable,values[variable.id])));
    const effects=outcomes.map((outcome: any)=>{
      const value=sampleOption(matter,scenario,outcome.condition,values);
      return value==null?"补充这一前提的情景取值后，才能查看样例中的影响。":value===0?outcome.yes:outcome.no;
    });
    for (const c of matter.conditions as Condition[]) {
      const impact = conditionImpact(c,id,c.verified ?? values[c.id]);
      if (impact) effects.push(impact.text);
    }
    const satisfied=reasons.filter((reason: any)=>reason.state==="yes");
    const unmet=reasons.filter((reason: any)=>reason.state==="no");
    const uncertain=reasons.filter((reason: any)=>reason.state==="unknown");
    const conditions=[...relevant,...custom].map((variable: any)=>variable.label+" · "+V2LabVariableText(variable,values[variable.id])+
      (variable.verified!=null?"（已核实）":variable.locked?"（固定样例条件）":variable.custom?"（用户设定）":"（实验取值）"));
    if (!linkedReasons.some((reason: Reason) => reason.check === "weeks") && variables.some((v: { id: string }) => v.id.startsWith("metric/"))) {
      conditions.push("场景周数检查 · " + weeks(matter, scenario, id, values, metrics).text);
    }
    const verification=[...new Set([
      ...plan.verify,
      ...uncertain.map((reason: any)=>reason.context||reason.text),
      ...relevant.filter((variable: any)=>values[variable.id]==null).map((variable: any)=>"补充"+variable.label),
    ])];
    const risk=unmet.length?unmet.map((reason: any)=>reason.text):verification.length?verification:["缺少已确认的实际风险资料。"];
    const benefits=plan.hint?[plan.hint]:["待补充该方案的潜在收益。"];
    const scope=conditions.length?conditions:["还没有与方案关联的条件。"];
    const next=[...new Set([...effects,...verification])];
    const feasibility=unmet.length?"当前有条件未满足":
      satisfied.length?(uncertain.length?"当前有利，部分条件待核实":"已关联条件满足，实际结果仍需验证"):"暂无法判断";
    const subtitle=plan.hint || "自定义方案";
    const checkpoints: PlanReview['checkpoints']=[
      {id:id+"/conditions",kind:"condition",label:"条件",state:unmet.length?"no":satisfied.length?"yes":"unknown",
        text:conditions.join("、")||"没有已关联条件。可添加变量并选择此方案。"},
      {id:id+"/risk",kind:"risk",label:"核实",state:unmet.length?"no":"unknown",text:risk.join("。")},
      {id:id+"/outlook",kind:"outlook",label:"阶段结果",state:feasibility==="暂无法判断"?"unknown":unmet.length?"no":"yes",
        text:effects.length?effects.join(" "):feasibility+"。"},
    ];
    return {route:plan.route,subtitle,checkpoints,conditions,reasons,satisfied,unmet,uncertain,
      benefits,risk,scope,verification,next,feasibility,effects,
      signature:JSON.stringify([reasons,conditions,effects])};
  });
}

export function labExplanationKey(plan: PlanReview) {
  return JSON.stringify([plan.route.text, plan.feasibility, plan.signature])
}

// Keep the review record in the existing per-clue annotations so older API deployments can save it.
const BLIND_CHECK_PREFIX = '@prism:blind-check:v1:'
export const blindVerificationLimit = 450

export function readBlindVerification(notes: readonly string[] = []) {
  const marker = [...notes].reverse().find(note => note.startsWith(BLIND_CHECK_PREFIX))
  const [status, ...lines] = marker?.slice(BLIND_CHECK_PREFIX.length).split('\n') ?? []
  const text = lines.join('\n').trim()
  return {
    status: status === 'irrelevant' ? '不相关' as const : status === 'checked' && text ? '已核对' as const : '待核对' as const,
    text,
    notes: notes.filter(note => !note.startsWith(BLIND_CHECK_PREFIX)),
  }
}

export function writeBlindVerification(notes: readonly string[], status: '已核对' | '不相关', text: string) {
  const previous = readBlindVerification(notes)
  const value = text.trim()
  if (status === '已核对' && !value) throw Error('请先填写核实内容。')
  if (value.length > blindVerificationLimit) throw Error('核实内容最多 450 字。')
  if (previous.notes.length >= 20) throw Error('这条盲区的补充记录已满，暂时无法保存。')
  return [...previous.notes, BLIND_CHECK_PREFIX + (status === '不相关' ? 'irrelevant' : 'checked') + '\n' + value]
}

export const blindReviewKey = (text: string) => text.normalize('NFKC').replace(/[\p{P}\s]/gu, '').toLowerCase()

/** Follow the board's recorded basis links instead of assigning a blind spot by topic keywords. */
export function labRouteContext(matter: Pick<Matter, 'topic' | 'clues' | 'reasons' | 'conditions' | 'geoV2'>, plan: PlanReview) {
  const annotations = matter.geoV2?.annotations ?? {}
  const review = annotations['decision-review']?.review
  const reviewed = review?.claim?.topic === matter.topic ? review : undefined
  const confirmed = reviewed && reviewed.confirmedPremises === JSON.stringify(reviewed.premises ?? [])
    ? reviewed.premises ?? [] : []
  const premiseTexts = new Map(confirmed.map(premise => [premise.id, premise.text]))
  const nodes = (matter.clues ?? []).filter(clue => clue.status !== '不相关' && !clue.basedOnOldTopic &&
    !clue.missingSlot && !clue.id.startsWith('missing-'))
  const byId = new Map(nodes.map(clue => [clue.id, clue]))
  const routeReasons = matter.reasons.filter(reason => reason.route === plan.route.id && !reason.basedOnOldTopic)
  const reasonTexts = new Set(routeReasons.map(reason => reason.text))
  const reasonIds = new Set([...plan.reasons.map(reason => reason.id), ...routeReasons.map(reason => reason.id)])
  const conditionIds = new Set(routeReasons.flatMap(reason => reason.links.map(link => link.condition)))
  for (const condition of matter.conditions) {
    if (reasonIds.has(condition.id) || condition.effects?.some(effect => effect.route === plan.route.id && effect.effect !== 'none')) {
      conditionIds.add(condition.id)
    }
  }
  function connection(clue: Clue) {
    const seen = new Set<string>()
    const pending = [clue.id]
    const bases: Clue[] = []
    let route = false, otherRoute = false, shared = false
    for (let index = 0; index < pending.length; index++) {
      const id = pending[index]
      if (seen.has(id)) continue
      seen.add(id)
      const node = byId.get(id)
      if (id === plan.route.id || reasonIds.has(id) || conditionIds.has(id)) route = true
      if (premiseTexts.has(id)) shared = true
      if (!node) continue
      if (node.routeId && node.routeId !== plan.route.id) { otherRoute = true; continue }
      if (node.routeId === plan.route.id || node.condition && conditionIds.has(node.condition) || reasonTexts.has(node.text)) route = true
      if (node.text === matter.topic || node.layer === 'claim' && node.kind !== '可选方向') shared = true
      if (node.id !== clue.id) bases.push(node)
      pending.push(...node.links)
    }
    return { route, shared:shared && !otherRoute, bases }
  }
  const assumptions = nodes.filter(clue => clue.layer === 'assumption' && connection(clue).route)
    .map(clue => ({id:clue.id,text:premiseTexts.get(clue.id) ?? clue.text}))
  const premises = [...new Map([...confirmed, ...assumptions].map(clue => [clue.id,clue])).values()]
  const blindReviews = new Map<string, ReturnType<typeof readBlindVerification>>()
  for (const clue of nodes) {
    if (clue.kind !== '可能没想到' || clue.layer && clue.layer !== 'blindspot') continue
    const key = blindReviewKey(clue.originalText || clue.text)
    const record = readBlindVerification(annotations['3:'+clue.id]?.notes)
    const existing = blindReviews.get(key)
    if (review?.blindReviews?.[clue.id]?.status === '不相关') blindReviews.set(key,{...record,status:'不相关'})
    else if (record.status === '不相关' || existing?.status !== '不相关' && record.status === '已核对') blindReviews.set(key,record)
  }
  const blindSpots = nodes.flatMap(clue => {
    if (clue.kind !== '可能没想到' || clue.layer && clue.layer !== 'blindspot') return []
    const edit = review?.blindReviews?.[clue.id]
    const verification = blindReviews.get(blindReviewKey(clue.originalText || clue.text))
    if (verification?.status === '不相关') return []
    const text = (clue.status === '已改' ? clue.text : edit?.text?.trim() || clue.text).trim()
    if (!text || /尚未说清|没(?:有)?说清|尚未说明|未交代|未提供/u.test(text)) return []
    const path = connection(clue)
    if (!path.route && !path.shared) return []
    const basis = path.bases.find(node => premiseTexts.has(node.id) || node.layer === 'assumption') ??
      path.bases.find(node => node.kind !== '可选方向')
    const experimentIds = [...new Set([clue, ...path.bases].flatMap(node => [
      ...(reasonIds.has(node.id) || conditionIds.has(node.id) ? [node.id] : []),
      ...(node.condition && conditionIds.has(node.condition) ? [node.condition] : []),
    ]))]
    return [{...clue,text,scope:path.route ? 'route' as const : 'shared' as const,
      premise:basis && (premiseTexts.get(basis.id) ?? basis.text),
      experimentIds,
      verification:verification?.text || undefined,
      notes:readBlindVerification(annotations['3:'+clue.id]?.notes).notes}]
  })
  return { premises, routeReasons, blindSpots:[...new Map(blindSpots.map(clue => [clue.text,clue])).values()] }
}

export function labVerificationNotes(matter: Parameters<typeof labRouteContext>[0], plans: PlanReview[]): Note[] {
  const notes = new Map<string, Note>()
  for (const plan of plans) {
    for (const clue of labRouteContext(matter,plan).blindSpots) {
      if (!clue.verification) continue
      const id = 'blind-check-' + clue.id
      notes.set(id, {id, text:'核实记录 · ' + clue.text.slice(0,180) + '：' + clue.verification})
    }
  }
  return [...notes.values()]
}

export function labExplanationFallback(plan?: PlanReview) {
  return {
    basis: plan?.conditions.length ? plan.conditions.join('；') : '当前实验条件和关联理由。',
    cannotJudge: plan?.uncertain[0]?.text || '这些条件能否在实际执行中成立。',
    howToVerify: plan?.verification[0] || '向相关人员确认仍未核实的条件。',
    citedIds: [],
    fallback: true as const,
  }
}

export function V2LabScenarioName(existing: any) {
  let index=existing.length+1;
  while (existing.some((item: any)=>item.name==="情景 "+index)) index++;
  return "情景 "+index;
}

function derivedInputs(m: Matter, source: Pin): Matter {
  const facts = verifiedFacts(m)
  const conditions = source.conditions.map(old => {
    const fact = facts.get(old.id)
    if (fact) return fact
    const live = m.conditions.find(c => c.id === old.id)
    return {...(live ?? old), verified:null, values:live?.values ?? m.labV2?.retiredOptions?.[old.id] ?? old.values}
  })
  const ids = new Set(conditions.map(c => c.id))
  for (const fact of facts.values()) if (!ids.has(fact.id)) conditions.push(fact)
  const values = Object.fromEntries(conditions.map(c => [c.id, c.verified ?? frozenOption(source, c)]))
  const cards = source.plans ?? source.review ?? []
  const routes = source.routes ?? (source.plans ?? source.review ?? source.results).map(plan => plan.route)
  // Older cards froze verdicts but omitted the rules. Keep their original wording; an unrecorded prerequisite is unknown.
  const reasons: Reason[] = clone(source.reasonRules ?? cards.flatMap(plan => plan.reasons.flatMap(reason =>
    reason.source ? [{ id: reason.id, text: reason.text.replace(/（还没有对应的条件）$|，还要核实$/u, ''),
      route: plan.route.id, source: reason.source, links: [] }] : [])))
  for (const reason of reasons) {
    remapReasonLinks(reason, link => {
      const current = conditions.find(c => c.id === link.condition)
      if (!current) return link.value
      const original = source.reasonOptions?.[link.condition] ?? source.conditions.find(c => c.id === link.condition)?.values
      return remapOption(link.value, original, current.values)
    })
  }
  type CustomVariable = NonNullable<Matter['labV2']>['custom'][number]
  const custom = source.variables?.filter((v): v is CustomVariable => v.custom === true) ?? []
  const metrics = {...source.metrics}
  for (const variable of source.variables ?? []) {
    if (variable.kind !== 'number' || !variable.id.startsWith('metric/') || variable.fixed !== undefined) continue
    const value = source.controlValues?.[variable.id]
    if (value === null || typeof value === 'number') metrics[variable.id.slice(7)] = value
  }
  return {...m, routes, reasons, conditions, facts:Object.fromEntries(facts), values, metrics, labV2:{
    custom, values:source.controlValues ?? {}, baseline:{},
  }}
}

export function V2LabMakePin(m: Matter, scenario: ScenarioGuide, name?: string, base?: string) {
  let inputs = m
  let refs: string[] = []
  if (base !== undefined) {
    const source = m.pins.find(pin => pin.id === base)
    if (!source) throw new LabSnapshotError('not_found')
    const status = pinStatus(m, source)
    if (status !== '基于旧条件') {
      throw new LabSnapshotError(status === '引用已撤销' ? 'reference_revoked' : 'snapshot_current')
    }
    inputs = derivedInputs(m, source)
    refs = source.refs
  }
  const facts = verifiedFacts(inputs)
  inputs = {...inputs, conditions:inputs.conditions.map(row => {
    const fact = facts.get(row.id)
    return fact ? {...row, verified:remapOption(fact.verified, fact.values, row.values)} : row
  })}
  const frozenRows = new Map(inputs.conditions.map(row => [row.id, row]))
  for (const [id, fact] of facts) if (!frozenRows.has(id)) frozenRows.set(id, fact)
  const values = Object.fromEntries([...frozenRows.values()].map(c => [c.id, facts.has(c.id)
    ? remapOption(facts.get(c.id)!.verified, facts.get(c.id)!.values, c.values) : inputs.values[c.id] ?? null]))
  const reasonOptions = Object.fromEntries(inputs.reasons.flatMap(reason => reason.links.flatMap(link => {
    const options = frozenRows.get(link.condition)?.values ?? inputs.labV2?.retiredOptions?.[link.condition]
    return options ? [[link.condition, options]] : []
  })))
  const reasonConditions = new Set(inputs.reasons.flatMap(reason => reason.links.map(link => link.condition)))
  const reasonRefs = inputs.references.filter(ref => ref.conditions.some(c => reasonConditions.has(ref.id + '/' + c.id)))
  const pin: Pin = clone({
    id:Oe(), conditions:[...frozenRows.values()], values, results:results(inputs, scenario, values),
    refs:[...new Set([...refs, ...reasonRefs.map(ref => ref.id), ...[...frozenRows.values()].flatMap(c => c.ref ? [c.ref] : [])])],
    plans:S(inputs, scenario, values), metrics:inputs.metrics,
    routes:inputs.routes, reasonRules:inputs.reasons.filter(reason => inputs.routes.some(route => route.id === reason.route)), reasonOptions,
  })
  if (base !== undefined) pin.base = base
  if (name !== undefined || base !== undefined) {
    const variables = V2LabVariables(inputs, scenario)
    const controls = V2LabValues(inputs, variables)
    Object.assign(pin, clone({name, time:Date.now(), topic:m.topic, variables, controlValues:controls,
      review:V2LabPlans(inputs, scenario, variables, controls)}))
  }
  m.pins.push(pin)
  return pin
}

export function V2LabCarry(matter: OfflineMatter, scenario: ScenarioGuide) {
  const {routes, conditions, reasons, boardCarry} = planLabCarry(matter, scenario)
  if (matter.setup || !matter.labReady) {
    matter.setup = {routes,conditions}
  } else {
    matter.routes = routes
    matter.reasons = reasons
    matter.boardCarry = boardCarry
    restoreLabConditions(matter, conditions)
  }
  return "已带入新勾选的线索"
}

export const labFromBoard = V2LabCarry

export function V2LabPersist(state: any,matter: OfflineMatter | undefined,command: any,scenario?: ScenarioGuide) {
  if (command.type==="labUnarchive") {
    state.experiments=(state.experiments??[]).filter((experiment: any)=>experiment.id!==command.id);
    return "已移除存档";
  }
  if (!matter) throw Error("事项已过期或删除，请返回首屏。");
  if (!scenario) throw Error("缺少场景配置。");
  if (command.type==="labCarry") return V2LabCarry(matter,scenario);
  if (!matter.labReady) throw Error("请先确认要比较的方案和条件。");
  const settings=matter.labV2??(matter.labV2={custom:[],values:{},baseline:{}});
  const variables=V2LabVariables(matter,scenario);
  const current=V2LabValues(matter,variables);
  for (const [id,value] of Object.entries(current)) if (!Object.hasOwn(settings.baseline,id)) settings.baseline[id]=value;
  matter.updated=Date.now();
  switch (command.type) {
    case "labValue": {
      const variable=variables.find((item: any)=>item.id===command.id);
      if (!variable||variable.locked) return;
      let value=command.value;
      if (variable.kind==="number" && value!==null) {
        if (typeof value!=="number"||!Number.isFinite(value)) return;
        if (!Number.isFinite(variable.min) || !Number.isFinite(variable.max) || variable.min > variable.max)
          throw Error("数值变量的范围无效。");
        value=Math.max(variable.min,Math.min(variable.max,value));
      }
      if (variable.options&&value!==null&&(!Number.isInteger(value)||!variable.options[value])) return;
      if (variable.kind==="constraint" && typeof value!=="string") return;
      V2LabSetValue(matter,variable,value);
      break;
    }
    case "labAdd": {
      const spec=command.spec;
      if (!validNumberVariable(spec)) throw Error("请填写有效且有序的数值上下界。");
      const label=spec.label.trim();
      if (!label || variables.some((variable: any)=>variable.label===label)) throw Error("请填写一个尚未使用的变量名称。");
      const variable={...clone(spec),id:"custom/"+Oe(),label,custom:true};
      if (variable.rule) variable.rule.routeIds=variable.rule.routeIds.filter((id: any)=>matter.routes.some((route: any)=>route.id===id));
      if (variable.rule&&!variable.rule.routeIds.length) delete variable.rule;
      settings.custom.push(variable);
      settings.values[variable.id]=variable.initial??(variable.kind==="constraint"?"":null);
      settings.baseline[variable.id]=settings.values[variable.id];
      return "变量已添加";
    }
    case "labEdit": {
      const variable=settings.custom.find(item=>item.id===command.id);
      if (!variable) throw Error("找不到该自定义变量。");
      const label=command.label.trim();
      const unit=command.unit?.trim();
      if (!label || [...label].length>100 || label.includes("\0") ||
          variables.some((item: any)=>item.id!==variable.id&&item.label===label))
        throw Error("请填写不超过 100 字且尚未使用的变量名。");
      if (unit!==undefined && (variable.kind!=="number" || [...unit].length>32 || unit.includes("\0")))
        throw Error("数值变量的单位须为 32 字以内。");
      variable.label=label;
      if (unit!==undefined) variable.unit=unit;
      return "变量已更新";
    }
    case "labRemove": {
      if (!settings.custom.some((variable: any)=>variable.id===command.id)) return;
      settings.custom=settings.custom.filter((variable: any)=>variable.id!==command.id);
      delete settings.values[command.id];
      delete settings.baseline[command.id];
      return "已移除自定义变量";
    }
    case "labReset": {
      for (const variable of variables) V2LabSetValue(matter,variable,settings.baseline[variable.id]);
      return "已恢复初始条件";
    }
    case "labSaveScenario":
    case "labArchive": {
      const name=command.name.trim();
      if (!name) throw Error("请填写情景名称。");
      const pin=V2LabMakePin(matter,scenario,name,command.type === "labSaveScenario" ? command.base : undefined);
      if (command.type==="labArchive") {
        const record={...clone(pin),matter:matter.id,profiles:clone(matter.profiles),known:clone(matter.known)};
        (state.experiments??(state.experiments=[])).unshift(record);
        return "实验情景已存入认知时间机器";
      }
      return "实验情景已保存";
    }
  }
}

export function V2LabJudgment(matter: any,scenario: any) {
  const judgment=C(matter,scenario);
  if (!matter.labReady) return judgment;
  const variables=V2LabVariables(matter,scenario);
  const values=V2LabValues(matter,variables);
  const plans=V2LabPlans(matter,scenario,variables,values);
  for (const plan of plans) {
    for (const reason of plan.reasons.filter((item: any)=>item.basis==="用户设定")) {
      judgment.reasons.push({id:plan.route.id+"/"+reason.id,text:plan.route.text+" · "+reason.text+"（"+V2LabStateLabels[reason.state]+"，用户设定）"});
    }
  }
  judgment.reasons.push(...labVerificationNotes(matter,plans));
  return judgment;
}

