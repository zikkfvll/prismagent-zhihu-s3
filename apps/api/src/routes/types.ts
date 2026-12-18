import type { IncomingMessage } from 'node:http'
import type { ClaimChecker, Model, RunProfile, RunRecord, Scope } from '@prism/agent-core'
import type { Db, Session } from '@prism/db'
import type { Original } from '../adapters/materials.ts'

export type Command = Record<string,unknown> & {kind:string, requestId:string, topic:number, expectedVersion:number}
export type Event = {type:string, [key:string]:unknown}
export interface Context { db:Db, session:Session, scope:Scope }
export interface CommandContext extends Context {
  command:Command, request:IncomingMessage, signal:AbortSignal, publish(event:Event):void, reserve:Reserve
}
export type TaskContext=Context & Pick<CommandContext,'signal'|'publish'|'reserve'>
type Attempt = {scope:Scope,profile:RunProfile,runId:string,signal:AbortSignal}
export type Reserve = (input:Attempt & {step:number,attempt:number,tool?:boolean}) => Promise<(() => void) & {dispatch?:()=>void|(()=>void)}>
export type ModelContext = Attempt & {lane:'body'|'guard'|'side'|'rewrite'|'task'}
export interface Safety {
  allow?(request:IncomingMessage,session?:Session):Promise<boolean>
  check?(db:Db,scope:Scope):Promise<void>
  beforeCommand?(input:CommandContext):Promise<void|(()=>void)>
  reserve?:Reserve
  sweep?(db:Db):Promise<void>
}
export interface ApiOptions {
  metrics?:{ acquire?(ms:number):void, slot?(sample:import('../isolation/admission.ts').SlotSample):void }
  decision?:import('../decision/types.ts').Options
  safety?:Safety
  sweep?(db:Db):Promise<void>
  origin?:string
  replay?(ctx:CommandContext):Promise<unknown>
  abort?(scope?:Scope):void
  command?(ctx:CommandContext):Promise<unknown>
  snapshot?(ctx:Context):Promise<Record<string,unknown>>
  ownsTask?(run:RunRecord):boolean
  recoverTask?(ctx:TaskContext,run:RunRecord):Promise<void>
  claimChecker?:ClaimChecker
  originals?(ctx:Context & {signal:AbortSignal,permission:unknown,requestId:string,permissionRunId:string,
    publish(event:Event):void,check?():Promise<void>}):Promise<Original[] | {originals:Original[],search?:import('../adapters/search.ts').SearchView}>
  webSearch?:import('../adapters/search.ts').WebSearchOptions
  modelFor?(ctx:ModelContext):Model|undefined
  beforeModel?(ctx:ModelContext):Promise<void>
  blockedVersions?:readonly string[]
  sweepMs?:number
}
export const features = (env:NodeJS.ProcessEnv) => ({
  memory:env.FEATURE_MEMORY_CHAT === 'true',
  retrieval:env.FEATURE_RETRIEVAL_CHAT === 'true',
  taskMode:env.FEATURE_TASK_MODE === 'true',
  webSearch:env.FEATURE_WEB_SEARCH === 'true' && env.FEATURE_RETRIEVAL_CHAT === 'true',
})
export type Features = ReturnType<typeof features>
export function fail(statusCode:number, error:string, retryAfter?:number):never {
  throw Object.assign(new Error(error), {statusCode,retryAfter})
}
