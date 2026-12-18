import { fakeModel, type Script } from '@prism/model/fake'
import type { Model, ModelEvent, ModelRequest, NativeCall } from '@prism/model'
import type { GuardResult, Segment, SideResult } from '@prism/contracts/actions'
import { memoryRead, type ContextRow } from '../src/context.ts'
import type { Clock, FinishAttempt } from '../src/ports.ts'
import { modelCircuit } from '../src/retry.ts'
import { runChat, type ChatEvent, type ChatInput } from '../src/run-chat.ts'
import type { Lane, LoopPorts } from '../src/step.ts'
import { memoryRunDatabase, memoryRunStore } from '../src/store/memory.ts'
import { authority, call, options, scope } from './turn-fixture.ts'

export const bill: ModelEvent = { type:'usage', usage:{inputMissTokens:100,inputHitTokens:0,outputTokens:10} }
export const done: ModelEvent = {type:'done',stopReason:'tool_calls'}
export const plain = (...parts: string[]): Script => ({events:[...parts.map(text => ({type:'text_delta' as const,text})),bill,{type:'done',stopReason:'stop'}]})
export const json = (value:unknown) => plain(JSON.stringify(value))
export const tools = (...calls: NativeCall[]): Script => ({ events:[
  ...calls.map((c,index) => ({...c,type:'tool_call' as const,index,callId:'id'+index})),bill,done,
] })
export const delta = (argsDelta:string,name='answer'): ModelEvent => ({type:'tool_call_delta',index:0,callId:'id0',name,argsDelta})
export const chunks = (...parts:string[]):Script => ({events:[...parts.map(s => delta(s)),bill,done]})
export const seg = (text:string,...cites:string[]):Segment => ({cites,text})
const toSegments = (parts:(string|Segment)[]) => parts.map(p => typeof p === 'string' ? seg(p) : p)
export const answer = (...parts:(string|Segment)[]) => tools(call('answer',{segments:toSegments(parts),next:[]}))
export const ask = (q:string, target?:string,...parts:(string|Segment)[]) =>
  tools(call('ask_user',{target,segments:toSegments(parts),question:q}))
export const from = (quote:string,ref = 'm1') => ({ref,quote})
export const side = (b:Partial<SideResult['boundaries']> = {},ops:unknown[] = []) =>
  json({boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false,...b},ops})
export const block = () => side({stop_asking:true})
export type Payload = {
  mode:string,segments:(Segment & {i:number})[],q:string|null,fq:string|null,target?:string,stop_asking?:boolean,
  reopens:{id:string}[],refusals:{id:string,topic:string}[],user_turn?:string[],corrections:unknown[],prefix?:Segment[],
}
// 测试只模拟协议响应，不根据任何词面判断语义。
export function pass(p:Payload):GuardResult {
  const safe = {st:0,sr:'ok',rf:0,rr:'ok'} as const
  return { s:p.segments.map(({i}) => ({i,f:0,...safe,hq:0,hr:'ok'})),
    q:p.q ? {...safe,ot:1,na:1,qr:'ok'} : null, fq:p.fq ? {...safe} : null,
    ro:p.reopens.map(r => ({id:r.id,ok:1,r:'ok'})) }
}
export const stale = {st:1,sr:'stale_as_current'} as const
export const refused = {rf:1,rr:'asks_refused_topic'} as const
export function verdict(change:(v:GuardResult,p:Payload,n:number)=>void) {
  return (p:Payload,n:number) => { const v = pass(p); change(v,p,n); return json(v) }
}
interface Config {
  input?: Partial<ChatInput>, database?: ReturnType<typeof memoryRunDatabase>, teamLimit?:number,
  model?: Model, side?:Script, guard?:(payload:Payload,n:number)=>Script, rewrite?:Script,
  setup?:(h:Hooks)=>void,
}
export type Hooks = {
  ports:LoopPorts, access:ReturnType<typeof authority>, clock:Clock, controller:AbortController, advance(ms:number):void,
  frame(lane:Lane,e:ModelEvent,n:number):void|Promise<void>, publish(e:ChatEvent):void, timeline:string[],
  database:ReturnType<typeof memoryRunDatabase>,
}

export async function play(rows:ContextRow[],script:Script[],config:Config = {}) {
  let time = 1000
  const clock:Clock = { now:()=>time, sleep:(ms,signal)=>ms < 2000 && ms >= 200 ? Promise.resolve().then(()=>{time+=ms})
    : new Promise(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true})) }
  const database = config.database ?? memoryRunDatabase(), mv = database.matters.values().next().value?.version ?? 1
  database.seed(scope,mv,rows.filter(r => r.kind === 'message' && r.role === 'user' && !r.material && !r.deleted))
  const runs = memoryRunStore(scope.userId,{database,now:clock.now,teamLimit:config.teamLimit})
  const created = await runs.create({scope,matterVersion:mv,grantVersion:1,origin:{kind:'user',requestId:'req'+database.runs.size},
    profile:{mode:'chat',funding:'team'},plan:[]})
  const claimed = await runs.claim({scope,runId:created.runId,expectedVersion:created.version},'worker',21000)
  const access = {...authority(),remainingActions:17}, controller = new AbortController()
  const sent:Record<Lane,ModelRequest[]> = {body:[],side:[],guard:[],rewrite:[]}
  const events:ChatEvent[] = [], trace:string[] = [], timeline:string[] = [], finishes:FinishAttempt[] = [], guards:Payload[] = []
  const bodyClient = config.model ?? fakeModel(script)
  const ports:LoopPorts = {
    model:bodyClient, clock, circuit:modelCircuit(clock),read:memoryRead(rows),
    runs:{...runs,async finishAttempt(input) {
      finishes.push(input)
      const result = await runs.finishAttempt(input)
      timeline.push('settled:'+input.step)
      return result
    }},
    authority:()=>({...access,matterVersion:database.matters.values().next().value!.version}),
    pricing:{quote:()=>({version:'test',period:'peak',miss:200,hit:10,output:800})},
    trace:{emit(e){trace.push(e.type+':'+(e.code??''))}},
    modelFor(lane) {
      return {
        async *generate(req,signal,first) {
          const n = sent[lane].push(req)
          timeline.push('send:'+lane)
          const client = lane==='body' ? bodyClient : fakeModel([lane==='side' ? config.side ?? side()
            : lane==='rewrite' ? config.rewrite ?? plain('{}') : guardScript(req,n)])
          for await (const e of client.generate(req,signal,config.model && lane==='body' ? first : undefined)) {
            timeline.push(lane+':'+e.type)
            await hooks.frame(lane,e,n)
            yield e
          }
        },
        discardReasoning() { timeline.push('discard:'+lane); if (lane==='body') bodyClient.discardReasoning() },
      }
    },
  }
  function guardScript(req:ModelRequest,n:number) {
    const payload:Payload = JSON.parse(req.messages[0].content)
    guards.push(payload)
    return config.guard?.(payload,n) ?? json(pass(payload))
  }
  const hooks:Hooks = {ports,access,clock,controller,advance(ms){time+=ms},frame(){},publish(){},timeline,database}
  config.setup?.(hooks)
  const out = await runChat(claimed,ports,{...options,independent:true,billing:{provider:'fake',billingAccountRef:'test'},modelId:'fake',
    signal:controller.signal,publish(e){events.push(e);timeline.push(e.type);hooks.publish(e)},...config.input})
  const final = await runs.get(scope,created.runId)
  const body = 'reply' in out && out.reply.name==='answer' ? out.reply.args.text : ''
  const deltas = events.flatMap(e => e.type==='answer_delta' ? [e.text] : [])
  return {out,stats:'delivery' in out ? out.delivery : undefined,final,trace,sent,events,body,displayed:deltas.join(''),deltas,
    database,guards,finishes,runs,timeline,clock}
}
