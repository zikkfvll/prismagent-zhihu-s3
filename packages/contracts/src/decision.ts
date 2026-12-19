// 本人命令与可见投影。此处没有任何专家可调用的写入协议。
export type Bit = 0 | 1
export type Effect = 'favor' | 'against' | 'none' | null
export interface Route { id:string, label:string, accepted:boolean }
export interface Reason { id:string, routeId:string, text:string }
export interface Condition {
  id:string, label:string, options:[string,string], reasonIds:string[]
  effects?:{routeId:string,values:[Effect,Effect]}[]
  weeks?:[number,number]
}
export interface LabVariable {
  id:string, label:string, hint:string, kind:'binary'|'select'|'number'|'constraint'
  initial:number|string|null, value:number|string|null
  min?:number, max?:number, step?:number, unit?:string, options?:string[]
  rule?:{routeIds:string[], operator:'min'|'max'|'equals'|'confirmed', target?:number}
}
export interface Config {
  variables?:LabVariable[]
  routes:Route[], lean:string|null, reasons:Reason[], assumption:string, conditions:Condition[]
  weekLimit?:number, basis?:{messageId:string,version:number}
}
export interface Value {
  conditionId:string, value:Bit|null, verified:Bit|null, correctionId?:string, referenceId?:string
}
export interface Correction { id:string, conditionId:string, value:Bit, undone:boolean, previousId?:string }
export interface Result {
  routeId:string
  lines:{conditionId:string,value:Bit|null,effect:Effect,basis:'fact'|'trial'|'unknown'}[]
  weeks?:{total:number|null,limit:number,state:'fits'|'over'|'unknown'}
}
export interface Review { verdict:'pass'|'return'|'uncertain',support:string,counter:string,scope:string,reason:string }
export interface NodeClaimCheck {
  verdict:'supported'|'contradicted'|'insufficient'|'preference'
  reason:string
  flaggedSpans?:{start:number,end:number}[]
}
export interface Node {
  id:string, text:string, basis:string[], conditionId?:string, review?:Review, selectable:boolean
  // 缺少来源类型的旧节点仅供回看，不能按同名 ID 猜测归属。
  basisKind?:'message'|'assumption'|'reason'|'source'|'node'
  seen?:boolean, choice?:'accept'|'reject'|'supplement', supplement?:string, selected?:boolean
  claimCheck?:NodeClaimCheck
  /** origin=ai 是系统按原话推断的，quote 是它依据的那句本人原话。why 说明为什么影响判断，verify 说明怎么核实。 */
  origin?:'ai', why?:string, verify?:string, quote?:string
}
export interface Board {
  id:string, runId:string, readOnly?:boolean
  layers:{kind:'claim'|'assumption'|'evidence'|'blind'|'variable',nodes:Node[]}[]
  missing:string[]
}
export interface Source {
  id:string, runId:string, provider:string, status:'original'|'summary_only'|'missing'|'expired'
  relation?:'supports'|'opposes'|'uncertain', version?:number, quote?:string, start?:number, end?:number
  reason?:string
}
export interface FrozenDecision {
  id:string, ruleVersion:string, config:Config, values:Value[], result:Result[], readOnly:boolean
}
export interface Scenario extends FrozenDecision {
  createdAt?:number, name?:string
  archived:boolean, runId?:string, explanation?:{conditionId:string,routeId:string,text:string}[]
}
export interface Draft { stance:string, reason:string, next:string, declined:boolean }
export interface Version extends FrozenDecision { number:number, draft:Draft, savedAt?:number }
export type Category = 'fact'|'preference'|'assumption'|'other'
export interface Diff {
  id:string, field:string, before:string|null, after:string|null
  suggestion?:Category, reason?:string, choice?:Category
}
export interface Comparison {
  id:string, leftId:string, rightId:string, diffs:Diff[], authorized:boolean, runId?:string
}
export interface Reference {
  id:string, sourceMatterId:string, sourceTopic:number, versionId:string, conditionId:string, used:boolean, hasWeeks?:boolean
}
export interface History {
  matterId:string, topic:number, versionId:string, number:number, conditions:{id:string,label:string}[]
}
export interface Job {
  runId:string, runVersion:number, status:'running'|'paused'|'done'|'partial'|'cancelled'|'stale'
  purpose:'profile'|'research'|'experiment'|'changes', steps:number, missing:string[]
  budget:{limit:number,reserved:number,pending:number,settled:number}
}
export interface Decision {
  enabled:boolean, config:Config|null, initialQuestionId?:string
  gate:{ready:boolean,progress:number,blockers:string[],missing:string[],stale:boolean}
  values:Value[], corrections:Correction[], result:Result[], board?:Board, research?:Source[]
  scenarios:Scenario[], draft?:Draft, versions:Version[], comparison?:Comparison
  references:Reference[], history:History[], task?:Job
}
export interface Research {
  query:string, materials:{id:string,version:number}[], sites:('alpha.example'|'beta.example')[], approved:true
}
export type Plan = {tier:'quick'|'standard'|'deep',funding:'team'|'personal',approvedCostLimit:number} & (
  | {purpose:'experiment',scenarioId:string}
  | {purpose:'changes',comparisonId:string,authorize:true}
  | {purpose:'profile',pauseBeforeReview?:boolean,research?:Research}
  | {purpose:'research',research:Research}
)
export type DecisionCommand = {requestId:string,expectedVersion:number,topic:number} & (
  | {kind:'decision_init',text:string,config:Config}
  | {kind:'decision_configure',config:Config}
  | {kind:'decision_value',conditionId:string,value:Bit|null}
  | {kind:'decision_correct',conditionId:string,value:Bit}
  | {kind:'decision_undo',correctionId:string}
  | {kind:'decision_reset'|'decision_decline'|'decision_save'}
  | {kind:'decision_freeze',name?:string,archived?:boolean}
  | {kind:'decision_archive',scenarioId:string,archived:boolean}
  | ({kind:'decision_draft'} & Omit<Draft,'declined'>)
  | {kind:'decision_delete_version',versionId:string}
  | {kind:'decision_compare',leftId:string,rightId:string}
  | {kind:'decision_classify',comparisonId:string,diffId:string,choice:Category}
  | ({kind:'decision_history_grant'} & Omit<Reference,'id'|'used'>)
  | {kind:'decision_history_use'|'decision_history_revoke',referenceId:string}
  | ({kind:'decision_run'} & Plan)
  | {kind:'decision_resume',runId:string,runVersion:number,approved:true}
  | {kind:'decision_cancel',runId:string}|{kind:'decision_cancel',targetRequestId:string}
  | {kind:'decision_revoke',runId:string}
  | {kind:'decision_node',boardId:string,nodeId:string,action:'seen'|'accept'|'reject'|'supplement'|'select',text?:string}
)
export interface DecisionReceipt {
  requestId:string, kind:DecisionCommand['kind'], version:number, id?:string, number?:number
  runId?:string, status?:Job['status'], sources?:Source[]
  // 仅当次外站原文回执。浏览器还应扣除该请求的往返耗时。
  sourceTtlMs?:number
}
