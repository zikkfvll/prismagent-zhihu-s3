import type {
  Clue as OnlineClue, Matter as OnlineMatter, MatterEvent as WireMatterEvent,
  MatterPatch, View as OnlineView,
} from '@prism/shared'
import type { ConditionEffect } from '@prism/shared/domain/ledger'
import type { RuleMatter } from '@prism/shared/domain/types'
import type {
  ChangeExplanation,
  ChangeExplanationAction,
  Clue,
  Condition,
  Judgment,
  Matter,
  Message,
  Note,
  Scenario,
  Slot,
  View,
  Workspace,
  Appearance,
  GeoAnnotation,
  LabValue,
  LabVariableSpec,
  ProfileCategory,
} from '../domain/types'

/**
 * 命令只包含会改变事项数据的操作。
 * 当前在哪一页、抽屉开关、是否展开深层等纯界面状态留在前端本地，不发给后端。
 */
export type Command =
  | { type: 'start'; topic: string; scenario: Scenario; selectedProfileIds?: string[] }
  /** 认知剖面：开始勘探、记录已探索的层、层笔记与线索标记（队友 v2） */
  | { type: 'geoBegin'; index: number }
  | { type: 'geoVisit'; index: number; excavated?: boolean }
  /** 只传要改的字段，原样覆盖；notes 传补充后的完整列表（重复发送结果不变） */
  | ({ type: 'geoAnnotate'; key: string } & GeoAnnotation)
  /** 个人中心：长期档案、外观、反思、备份导入与清除（队友 v2） */
  | { type: 'profileSave'; id?: string; text: string; category: ProfileCategory }
  | { type: 'profileAppearance'; patch: Partial<Appearance> }
  | { type: 'profileReflect'; id?: string; matter?: string; version?: string | null; text: string; topic?: string }
  | { type: 'profileRemoveReflection'; id: string }
  /** 备份文件里的工作区数据（背景图另存在浏览器，不随命令发送） */
  | { type: 'profileImport'; state: Workspace }
  | { type: 'profileClear' }
  /** 岔路实验室：带入线索、改取值、增删自定义变量、恢复初始、保存与存档情景（队友 v2） */
  | { type: 'labCarry' }
  | { type:'labRoutes'; routeIds:string[] }
  | { type:'route'; op:'add' | 'rename' | 'accept' | 'reject' | 'withdraw' | 'lean'; id?:string; label?:string; detail?:string }
  | { type:'route'; op:'withdraw'; targets:{id:string;revision:number}[] }
  | { type:'condition'; op:'accept' | 'reject' | 'edit'; id:string; label?:string; detail?:string; values?:[string,string] }
  | { type:'conditionEffect'; conditionId:string; routeId:string; value:0 | 1; effect:ConditionEffect['effect']; note?:string }
  | { type:'assist'; mode:'effects'; conditionId:string }
  | { type: 'labValue'; id: string; value: LabValue }
  | { type: 'labAdd'; spec: LabVariableSpec }
  | { type: 'labRemove'; id: string }
  | { type: 'labReset' }
  | { type: 'labSaveScenario'; name: string; base?: string }
  | { type: 'labArchive'; name: string }
  | { type: 'labUnarchive'; id: string }
  | { type: 'answer'; slot?: Slot; question: string; text: string; skip: boolean }
  | { type: 'retractAnswer'; slot: Slot }
  | { type: 'undoAnswer' }
  | { type: 'continueChat' }
  | { type: 'board' }
  | { type: 'carryToExplore' }
  /** 勘探助手：纠正或补充事实 / 加节点或条件 / 问问题；问答都存进事项消息（V2） */
  | {
      type: 'assist'
      mode: 'fact' | 'add' | 'ask'
      text: string
      place: 'board' | 'lab'
      kind?: Clue['kind']
    }
  | { type: 'assist'; mode: 'ask'; place: 'lab'; text: string; routeId: string }
  /** 清空本机全部演示数据（W7） */
  | { type: 'reset' }
  /** “待补充”节点：回到对话直接问这一项（C3 第 7 条） */
  | { type: 'askSlot'; slot: Slot }
  | { type: 'clue'; id: string; op: 'pick' | 'accept' | 'remove' | 'edit'; text?: string }
  | { type: 'addClue'; text: string; kind: Clue['kind'] }
  | { type: 'addCondition'; text: string }
  | { type: 'material'; text: string }
  | { type: 'labFromBoard' }
  | { type: 'editClaim'; text: string; changeType: 'wording' | 'decision' }
  | { type: 'reframeTopic' }
  | { type: 'setup'; routes: Note[]; conditions: Condition[] }
  | { type: 'configure'; routes: Note[]; conditions: Condition[] }
  | { type: 'configure' | 'setup'; routeIds:string[]; conditionIds:string[] }
  | { type: 'switch'; values: Record<string, number>; metrics?: Record<string, number | null> }
  | { type: 'reason'; id: string; op: 'link' | 'remove' | 'edit'; condition?: string; value?: number; text?: string }
  | { type: 'linkReason'; reasonId: string; routeId: string }
  | { type: 'factText'; text: string }
  | { type: 'pin'; base?: string }
  | { type: 'correct'; condition: string; value: number }
  | { type: 'undo'; id: string }
  | { type: 'save'; judgment: Judgment }
  | { type: 'decline' }
  | { type: 'reference'; version: string }
  | { type: 'revoke'; id: string }
  | { type: 'useReference'; id: string; condition: string }
  | { type: 'profile'; slot: Slot; text: string; id?: string }
  | { type: 'removeProfile'; id: string }
  | { type: 'detachProfile'; id: string }
  | { type: 'deleteVersion'; id: string }
  | { type: 'deleteSeries'; id: string }
  | { type: 'deleteDraft'; id: string }
/**
 * 命令必须是纯数据：能原样经过 JSON.stringify / JSON.parse，接后端时直接作为请求体。
 * 下面的类型检查保证 Command 的任何字段都不是函数、Date、Map、Set 或正则；
 * 运行时的往返自检见 tests/commands.mjs 与 api/commandSamples.ts。
 */
export type PlainData<T> = T extends (...args: never[]) => unknown
  ? never
  : T extends Date | RegExp | Map<unknown, unknown> | Set<unknown> | Promise<unknown>
    ? never
    : T extends object
      ? { [K in keyof T]: PlainData<T[K]> }
      : T
type Assert<T extends true> = T
export type CommandIsPlainData = Assert<Command extends PlainData<Command> ? true : false>

export interface Reply<W = Workspace> {
  seq?: number
  state: W
  message?: string
  /** start 新建的事项 id */
  created?: string
}
/**
 * 事项状态流：第一条一定是完整状态，之后只推增量。
 * 同一事项的 seq 递增；同一 seq 下的事件可应用多次而结果不变（按 id、offset 去重）。
 * 断线或刷新后用最后的 seq 重新订阅；补不上时服务端重发完整状态。
 */
export type MatterEvent =
  | Exclude<WireMatterEvent<Matter, Message, Clue>, {type: 'patch' | 'thinking'}>
  | { type:'patch'; seq:number; set:MatterPatch<Matter> & Partial<Pick<Matter, 'seen' | 'versionCount'>> }
export type OnlineMatterEvent = Exclude<WireMatterEvent<OnlineMatter, Message, OnlineClue>,{type:'thinking'}>
export type ClientMatterEvent = MatterEvent | OnlineMatterEvent
export type ClientView = View | OnlineView
export type ClientReply = Reply<ClientView['state']>
export type MatterConnection = 'connected' | 'reconnecting'
export type AnyPrismClient = PrismClient<ClientView, ClientMatterEvent>
export type OnlinePrismClient = PrismClient<OnlineView, OnlineMatterEvent>

export function isFullMatter<T extends RuleMatter | ClientView['state']['matters'][number]>(row: T): row is T & RuleMatter {
  return 'seq' in row && Number.isSafeInteger(row.seq)
}

export interface PrismClient<V extends ClientView = View, E extends ClientMatterEvent = MatterEvent> {
  /** 工作区（时间机器列表、个人资料）在别处被改动时通知 */
  exportWorkspace?(): Promise<Record<string, unknown>>
  clearOnlineWorkspace?(): Promise<void>
  modelSettings?: import('./modelSettings').ModelService
  subscribe?(listener: () => void | Promise<void>): () => void
  read(): Promise<V>
  openWorkspace?(onRetry?: (attempt: number) => void, signal?: AbortSignal): Promise<V>
  execute(command: Command, matterId: string | null, expectedRevision?: number): Promise<Reply<V['state']>>
  watch(matterId: string, since: number | undefined, signal: AbortSignal, onConnection?: (state: MatterConnection) => void): AsyncIterable<E>
  changeExplanation(
    version: string, target: string, matterId: string | null,
    signature: string, action: ChangeExplanationAction,
  ): Promise<ChangeExplanation>
}
