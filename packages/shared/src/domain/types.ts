import type { ConditionEffect, LabEntry, LedgerRoute, LedgerStatus, TopicBasis } from './ledger.ts'

import type { ChainStep } from '../index.ts'

export type Scenario = 'research' | 'career'
export type Page = 'chat' | 'board' | 'lab'
export type Kind = '可选方向' | '可能原因' | '可能没想到' | '可以试做'
export type Depth = '表层' | '中层' | '深层'
export type Slot = 'topic' | 'routes' | 'lean' | 'reason' | 'limit' | 'deadline' | 'experience'
export interface Note {
  id: string
  text: string
}
export interface OfflineMaterial {
  id: string
  source: string
  status: '原文可核对' | '仅摘要' | '仅链接' | '用户转述'
  supports: string
  limit: string
  excerpt?: string
  /** W2：材料卡字段。数据仍为样例，等 T4 证据样本替换 */
  url?: string
  author?: string
  published?: string | number
  quote?: string
  relation?: '支持' | '限定' | '反驳' | '无法判断' | '待复核'
  /** V17：材料来自哪里，决定来源状态的写法 */
  platform?: '知乎' | '网页' | '用户'
  /** 引用出处说明，如“摘自知乎搜索摘要”“已核对原文页面” */
  quoteNote?: string
  /** 演示样例，非真实内容（等 T4 知乎材料替换） */
  sample?: boolean
  /** A2.v4：证据卡收起时的一行标题（≤20 字），以及展开后的缺少条件与适用范围。 */
  headline?: string
  missing?: string[]
  scope?: string
}
export interface Material extends Omit<OfflineMaterial, 'published'> {
  published?: number
}
export interface OfflineClue extends Note {
  kind: Kind
  depth: Depth
  quote: string
  links: string[]
  materials: OfflineMaterial[]
  status: '候选' | '已认可' | '已改' | '不相关'
  picked: boolean
  explicit?: boolean
  routeId?: string
  basedOnOldTopic?: boolean
  ref?: string
  condition?: string
  conditionRevision?: number
  conditionLabel?: string
  conditionOptions?: [string, string]
  /** 谁提出的：用户原话（表层“你说过的”）或 AI。四类节点类型只用于 AI 节点。 */
  source?: 'user' | 'ai'
  said?: '理由' | '方向' | '限制'
  /** 用户当前倾向的那条方向（C3 第 6 条：倾向作为标记，不单独成节点） */
  lean?: boolean
  /** 04 §7.3 #4 新增：剖面层与核实方式；revision 用于编辑冲突。 */
  layer?: string
  howToVerify?: string
  revision?: number
  missingSlot?: Slot
  originalText?: string
}
/** 一条理由：用户说过的或用户认可的节点。挂在条件上，按情景判断是否成立（V1）。 */
export interface OfflineReason {
  revision?: number
  id: string
  text: string
  route: string
  associationStatus?: '待关联' | '所属路线已撤回'
  suggestedRouteId?: string
  basedOnOldTopic?: boolean
  source: 'user' | 'node' | 'reference'
  /** 在哪个条件取哪个值时成立；为空表示还没有对应的条件 */
  links: { condition: string; value: number }[]
  /** 由周数可行性检查判断（V9） */
  check?: 'weeks'
}
/** 岔路里的周数变量（V9）。fixed 为固定条件，否则由用户拖动滑块填写。 */
export interface Metric {
  id: string
  label: string
  min: number
  max: number
  fixed?: number
  hint: string
}
export type Feasible =
  | { kind: 'cover'; have: string; need: string }
  | {
      kind: 'deadline'
      parts: string[]
      limit: string
      extra: { route: string; condition: string; value: number; metric: string; weeks: number }[]
    }
export interface Verdict {
  id: string
  text: string
  state: 'yes' | 'no' | 'unknown'
  basis: '假设' | '已核实' | '缺少取值' | ''
  source: OfflineReason['source']
}
/** 当前情景下一条路的结果：条件取值 + 理由逐条是否成立，不含预测与分数 */
export interface Plan {
  route: Note
  hint?: string
  conditions: string[]
  reasons: Verdict[]
  verify: string[]
}
export interface OfflineCondition {
  revision?: number
  detail?: string
  status?: LedgerStatus
  effects?: ConditionEffect[]
  id: string
  label: string
  values: [string, string]
  verified: number | null
  ref?: string
}
export interface Outcome {
  route: Note
  lines: Note[]
}
export interface FrozenVariable {
  fixed?: number
  custom?: boolean
  id: string
  label: string
  kind: string
  options?: string[]
  initial?: LabValue
  rule?: LabVariableSpec['rule']
  min?: number
  max?: number
  step?: number
  unit?: string
  hint?: string
  locked?: boolean
  verified?: number | null
}

export interface ReviewReason extends Omit<Verdict, 'basis' | 'source'> {
  basis: string
  context: string
  source?: Verdict['source']
}
export interface PlanReview {
  route: Note
  subtitle: string
  checkpoints: { id: string; kind: 'condition' | 'risk' | 'outlook'; label: string; state: Verdict['state']; text: string }[]
  conditions: string[]
  reasons: ReviewReason[]
  satisfied: ReviewReason[]
  unmet: ReviewReason[]
  uncertain: ReviewReason[]
  benefits: string[]
  risk: string[]
  scope: string[]
  verification: string[]
  next: string[]
  feasibility: string
  effects: string[]
  signature: string
}

export interface Pin {
  id: string
  base?: string
  variables?: FrozenVariable[]
  controlValues?: Record<string, LabValue>
  time?: number
  topic?: string
  review?: PlanReview[]
  routes?: Note[]
  reasonRules?: OfflineReason[]
  reasonOptions?: Record<string, [string, string]>
  /** 04 §7.3 #4：保存情景的名称与解释（解释状态在 scenario_snapshot，不在这里）。 */
  name?: string
  explanation?: string
  conditions: OfflineCondition[]
  values: Record<string, number | null>
  results: Outcome[]
  refs: string[]
  plans?: Plan[]
  metrics?: Record<string, number | null>
}
export interface JudgmentExperiment {
  seq?: number
  matter: string
  pin: string | null
  snapshot: { routes: Note[]; variables: FrozenVariable[]; values: Record<string, LabValue>; results: PlanReview[] }
}
export interface Judgment {
  uncertainty?: string
  experiment?: JudgmentExperiment | null
  stance: string
  reasons: Note[]
  conditions: Note[]
  confidence: string
  next: string
}
export interface OfflineVersion extends Judgment {
  id: string
  number: number
  matter: string
  topic: string
  time: number
  clues: Note[]
  pins: Pin[]
  /** 保存时引用的长期档案与已了解的信息（队友 v2） */
  profiles?: OfflineProfile[]
  known?: Partial<Record<Slot, string>>
}
/** 长期档案的十个类别（队友 v2，见 v2/profileState.ts） */
export type ProfileCategory =
  | 'background'
  | 'education'
  | 'career'
  | 'skills'
  | 'goals'
  | 'interests'
  | 'values'
  | 'risk'
  | 'constraints'
  | 'memory'
export interface OfflineProfile extends Note {
  /** 编辑冲突用；新建时由服务端分配。 */
  revision?: number
  /** 来自对话的哪一项；在个人中心新建的档案可以没有 */
  slot?: Slot
  category?: ProfileCategory
  created?: number
  updated?: number
}
/** 个人反思：关联一个决策或版本，记下后来发生的事（交给母项目 C 模块复盘的入口） */
export interface OfflineReflection {
  id: string
  matter: string
  /** 早期离线备份允许只关联事项。 */
  version: string | null
  topic: string
  text: string
  created: number
  updated: number
  revision?: number
}
/** 剖面上用户对一层或一条线索的标记（队友 v2）。只放纯数据，可以直接发给后端。 */
export interface GeoAnnotation {
  review?: import('../validation.ts').ReviewPatch
  reviewRevision?: number
  /** 认可 / 质疑 / 标记待验证 */
  status?: '已认可' | '有疑问' | '待验证'
  /** 用户补充的文字，按添加顺序 */
  notes?: string[]
  /** 候选变量的影响程度、可控程度：0 待评估，1–3 由低到高 */
  impact?: number
  control?: number
}
/** 实验室变量的取值：两值或选项为序号，数值为数字，限制为文字；null 表示还没设 */
export type LabValue = number | string | null
/** 用户在实验室自定义的变量（队友 v2） */
export interface LabVariableSpec {
  label: string
  kind: 'binary' | 'select' | 'number' | 'constraint'
  hint: string
  initial: LabValue
  min?: number
  max?: number
  step?: number
  unit?: string
  options?: string[]
  /** 关联到哪些路，以及满足条件的判断方式 */
  rule?: { routeIds: string[]; operator: string; target?: number }
}
/** 浏览器本地动效偏好。旧版外观字段兼容已有存档。 */
export interface Appearance {
  preset: string
  accent: string
  opacity: number
  blur: number
  motion: boolean
  motionLevel?: 'full' | 'soft' | 'simple'
  backgroundId: string | null
}
export interface Reference {
  id: string
  version: string
  label: string
  conditions: Note[]
  reasons: Note[]
}
export interface Correction {
  id: string
  condition: string
  previous: number | null
  previousValue: number | null
  value: number
  previousClue?: OfflineClue
  undone: boolean
}
/** 对话里的一条消息。AI 消息逐字到达：done 为 false 时 text 只是已到达的部分。 */
export interface LabAsk {
  routeId: string
  signature: string
}

export interface ExperimentExplanation {
  basis: string
  cannotJudge: string
  howToVerify: string
  citedIds: string[]
  fallback?: true
}

export interface Message {
  id: string
  role: 'ai' | 'user'
  kind: 'intro' | 'question' | 'limit' | 'complete' | 'note' | 'answer' | 'skip' | 'explain'
  text: string
  done: boolean
  /** 来自勘探助手（悬浮气泡）的问答，以及所在阶段（V2） */
  via?: 'assistant'
  place?: 'chat' | 'board' | 'lab'
  /** AI 引导用户去时间机器 */
  action?: 'history'
  slot?: Slot
  why?: string
  options?: { multi: boolean; items: { text: string; alone?: boolean }[] }
  /** 勘探助手问答模式（04 §7.3 #4）。 */
  assistMode?: 'fact' | 'add' | 'ask'
  labAsk?: LabAsk
  explanation?: ExperimentExplanation
  /** A1.chat 提问前的一句复述（T-CHAT）。 */
  reflection?: string
  /** 这一轮提问失败，可用 continueChat 重试（C5）。 */
  retry?: true
}
/** 了解清单里由 AI 整理的条目：依据第 turn 轮的回答 source；none/unsure 记下后不再追问（T-CHAT）。 */
export interface KnownNote {
  status: 'answered' | 'none' | 'unsure'
  source?: string
  turn?: number
  carriedFromTopicRevision?: number
}
export interface OfflineMatter {
  id: string
  /** 事项状态的版本号，每次变化加一；订阅据此去重和断线续传。 */
  seq: number
  /** 主张版本号，从 1 起；编辑主张时用于 expectedRevision。 */
  topicRevision: number
  topicBasis?: TopicBasis
  topic: string
  scenario: Scenario
  updated: number
  draft: boolean
  known: Partial<Record<Slot, string>>
  /** known 中由 AI 整理的条目及其依据（T-CHAT）。 */
  knownNotes?: Partial<Record<Slot, KnownNote>>
  profiles: OfflineProfile[]
  /** Last accepted A1 assessment. Legacy snapshots start at zero. */
  understanding?: number
  understandingReason?: string
  understandingEnough?: boolean
  dialogue: { question: string; answer: string; slot?: Slot }[]
  messages: Message[]
  allowance: number
  loss: string
  clues: OfflineClue[]
  cursor: number
  generating: boolean
  status: string
  missingMaterial?: boolean
  routeLedger?: LedgerRoute[]
  labEntry?: LabEntry
  routes: Note[]
  conditions: OfflineCondition[]
  facts: Record<string, OfflineCondition>
  setup?: { routes: Note[]; conditions: OfflineCondition[]; unassociatedReasons?: (Note & { revision?: number })[] }
  labReady: boolean
  values: Record<string, number | null>
  /** 周数变量的当前取值；null 表示没填，可行性显示“未知” */
  metrics: Record<string, number | null>
  reasons: OfflineReason[]
  seen: string[]
  pins: Pin[]
  corrections: Correction[]
  audit: Note[]
  references: Reference[]
  versionCount: number
  returnFromLab: boolean
  boardCarry: string[]
  /** 04 §7.3 #2/#3/#4 新增：待确认卡、直达岔路候选、生成状态、演示模式。 */
  pendingChanges?: PendingChange[]
  labCandidates?: LabCandidate[]
  generation?: Generation
  modelMode?: 'live' | 'replay'
  /** 认知剖面的探索进度与层笔记（队友 v2）；annotations 的键为“层序号:线索 id” */
  geoV2?: { started: boolean; explored: number[]; active?: number; annotations: Record<string, GeoAnnotation> }
  /** 岔路实验室的自定义变量、取值与初始值（队友 v2） */
  labV2?: {
    retiredValues?: Record<string, number | null>
    retiredOptions?: Record<string, [string, string]>
    retiredRevisions?: Record<string, number>
    custom: (LabVariableSpec & { id: string; custom: true })[]
    values: Record<string, LabValue>
    baseline: Record<string, LabValue>
  }
}
export interface Question {
  slot: Slot
  title: string
  why: string
  choices: string[]
  /** 可多选；alone 中的选项只能单独选。 */
  multi?: boolean
  alone?: string[]
}

/** 待确认卡（03 §5.3.4、04 §4.2）。 */
export interface PendingChange {
  id: string
  matterId?: string
  fromNodeId?: string
  fromReasonId?: string
  fromText?: string
  toText: string
  quote: string
  sourceMessageId?: string
  status: 'pending' | 'confirmed' | 'kept'
  resultNodeId?: string
  revision: number
  taskId?: string
  created?: number
  resolved?: number
}

/** 直达岔路的候选（03 §5.5、04 §4.1 start 的 lab 入口）。 */
export type LabCandidate = Note & {
  taskId?: string
  sortOrder?: number
  created?: number
} & (
  | { kind: 'route'; valueA?: never; valueB?: never }
  | { kind: 'condition'; valueA: string; valueB: string }
)

/** 最近一条剖面链的各步状态（03 §5.7、§12）。A2 与 A3_1 可并行。 */
export type GenerationStatus = 'pending' | 'running' | 'completed' | 'failed' | 'uncertain' | 'cancelled'
export type Generation = Partial<Record<ChainStep, GenerationStatus>>

/** 工作区目录卡（04 §7.3 #2）：完整事项走 watch，不在这里。 */
export interface MatterSummary {
  id: string
  topic: string
  scenario: Scenario
  entry: 'explore' | 'lab'
  draft: boolean
  updated: number
  expiresAt: number | null
  modelMode?: 'live' | 'replay'
}
export interface Script {
  id: Scenario
  label: string
  prompt: string
  routes: Note[]
  conditions: OfflineCondition[]
  questions: Question[]
  materials: OfflineMaterial[]
  clues: OfflineClue[]
  results: { route: string; condition: string; yes: string; no: string }[]
  reasons: OfflineReason[]
  metrics: Metric[]
  feasible: Feasible
  routeHints: Record<string, string>
}
export interface OfflineWorkspace {
  demoFreeUsed?:number
  /** 离线适配器把「确认过的变化类型」跟工作区一起保存。 */
  changeConfirmations?: LocalChangeConfirmation[]
  revision: number
  matters: OfflineMatter[]
  versions: OfflineVersion[]
  profiles: OfflineProfile[]
  /** 以下三项为队友 v2 新增 */
  reflections?: OfflineReflection[]
  /** 存入时间机器的实验情景 */
  experiments?: unknown[]
  appearance?: Partial<Appearance>
}
export type ScenarioGuide = Omit<Script, 'clues' | 'materials'>
export interface OfflineView {
  demo: true
  state: OfflineWorkspace
  scenarios: Record<Scenario, ScenarioGuide>
}

// 在线读模型不能依赖离线旧数据的缺省字段。
type ConditionProjection = 'condition' | 'conditionRevision' | 'conditionLabel' | 'conditionOptions'
export type Clue = Omit<OfflineClue, ConditionProjection | 'materials'> & { revision: number; materials: Material[] } & (
  | { condition: string; conditionRevision: number; conditionLabel: string; conditionOptions: [string, string] }
  | { [K in ConditionProjection]?: never }
)
export interface Reason extends OfflineReason {
  revision: number
  links: {condition:string;value:0 | 1}[]
}
export interface Condition extends OfflineCondition {
  basedOnOldTopic?: boolean
  revision: number
  verified: 0 | 1 | null
  detail?: string
  status: LedgerStatus
  effects: ConditionEffect[]
}
export interface Profile extends OfflineProfile { revision: number }
export interface Reflection extends OfflineReflection {
  version: string
  revision: number
}

/** 两种适配器都可将事项交给规则层，只有离线工作区跟踪本地地图进度。 */
export type RuleMatter = Omit<OfflineMatter, 'seen' | 'versionCount'> & { seen?: string[] }

export interface Matter extends Omit<RuleMatter, 'seen' | 'clues' | 'conditions' | 'facts' | 'reasons' | 'modelMode'> {
  routeLedger: LedgerRoute[]
  labEntry: LabEntry
  clues: Clue[]
  conditions: Condition[]
  facts: Record<string, Condition>
  reasons: Reason[]
  modelMode: 'live' | 'replay'
}

export interface VersionEvidence {
  evidenceId: string
  sourceId: string
  cardStatus: 'verified' | 'summary_only' | 'link_only' | 'user_reported'
  quote: string | null
  title: string | null
  url: string | null
  publishedAt: number | null
  retrievedAt: number | null
}

export interface Version extends Omit<OfflineVersion, 'conditions' | 'clues' | 'profiles' | 'known'> {
  conditions: (Note & { verifiedValue: number | null })[]
  clues: (Note & { layer: string; kind: string })[]
  profiles: OfflineProfile[]
  known: Partial<Record<Slot, string>>
  evidence: VersionEvidence[]
  references: { referenceId: string; versionId: string; label: string }[]
}

export interface ExperimentArchive extends Pin {
  matter: string
  name: string
  topic: string
  time: number
  profiles: OfflineProfile[]
  known: Partial<Record<Slot, string>>
}

export const changeTypes = ['fact_changed', 'condition_changed', 'preference_changed', 'misunderstood'] as const
export type ChangeType = typeof changeTypes[number]
export const changeTypeLabels: Record<ChangeType, string> = {
  fact_changed: '事实变了',
  condition_changed: '条件变了',
  preference_changed: '偏好变了',
  misunderstood: '原先理解有误',
}
export interface ChangeConfirmation {
  id: string
  type: ChangeType
}
export interface ChangeSuggestion extends ChangeConfirmation {
  basis: string
}
export type ChangeExplanationAction =
  | { type: 'readChangeConfirmations' }
  | { type: 'confirmChange'; diffId: string; classification: ChangeType }
  | { type: 'explainChanges'; authorized: boolean }
export interface ChangeExplanation {
  confirmations?: ChangeConfirmation[]
  suggestions?: ChangeSuggestion[]
  notice?: string
}
export interface LocalChangeConfirmation extends ChangeConfirmation {
  source: string
  target: string
  current: boolean
  signature: string
}

export interface Workspace {
  revision: number
  matters: MatterSummary[]
  versions: Version[]
  profiles: Profile[]
  reflections: Reflection[]
  experiments: ExperimentArchive[]
}

export interface View {
  demo: false
  state: Workspace
  scenarios: Record<Scenario, ScenarioGuide>
}
