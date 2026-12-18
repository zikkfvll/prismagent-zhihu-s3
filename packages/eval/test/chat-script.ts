import { GUARD_SYSTEM, SIDE_SYSTEM, type Model, type ModelRequest } from '@prism/agent-core'
import { fakeModel, type Script } from '@prism/model/fake'

const usage = { type:'usage', usage:{inputMissTokens:15,inputHitTokens:5,outputTokens:10} } as const
export const json = (data:unknown): Script => ({events:[{type:'text_delta',text:JSON.stringify(data)},usage,{type:'done',stopReason:'stop'}]})
export const side = (ops:unknown[] = [], boundaries:object = {}) =>
  ({boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false,...boundaries},ops})

export function verdict(data: {segments:{i:number}[], q?:string, fq?:string, reopens:{id:string}[]}, result = 'ok') {
  const clear = {st:0,sr:'ok',rf:0,rr:'ok'}
  const refusal = result === 'refuse' ? {rf:1,rr:'asks_refused_topic'} : {}
  return {
    s:data.segments.map(({i}) => ({i,f:0,...clear,hq:0,hr:'ok'})),
    q:data.q ? {...clear,...refusal,na:1,ot:Number(result !== 'miss'),qr:result === 'miss' ? 'off_topic':'ok'} : null,
    fq:data.fq ? {...clear,...refusal} : null,
    ro:data.reopens.map(({id}) => ({id,ok:1,r:'ok'})),
  }
}
interface Options {
  body?:ModelRequest[], sideRequests?:ModelRequest[], guardRequests?:ModelRequest[]
  sides?:unknown[], guards?:string[], ask?:boolean
}
export function bodyScript(req:ModelRequest, text:string, ask = false): Script {
  const fn = req.tools.find(t => t.function.name === 'ask_user')?.function
  const target = (fn?.parameters.properties as {target?:{enum:string[]}} | undefined)?.target?.enum[0]
  const question = !!target || ask
  const parts = Array.from({length:Math.ceil(text.length/300)},(_,i) => ({cites:[],text:text.slice(300*i,300*i+300)}))
  const args = question ? {target,segments:[],question:text} : {segments:parts,next:[]}
  return {events:[{type:'tool_call',index:0,callId:'test',name:question?'ask_user':'answer',argsJson:JSON.stringify(args)},
    usage,{type:'done',stopReason:'tool_calls'}]}
}
// 分车道返回显式指定的协议事件，不从例句反推语义。
export function chatScript(outputs:(string|Script)[], opt:Options = {}):Model {
  let i = 0, j = 0, k = 0
  const fork = (): Model => ({
    fork, discardReasoning() {},
    generate(req, signal, first) {
      let script: Script
      if (req.system === SIDE_SYSTEM) {
        opt.sideRequests?.push(req)
        script = json(opt.sides?.[j++] ?? side())
      } else if (req.system === GUARD_SYSTEM) {
        opt.guardRequests?.push(req)
        script = json(verdict(JSON.parse(req.messages[0].content),opt.guards?.[k++]))
      } else {
        opt.body?.push(req)
        const output = outputs[i++]
        script = typeof output === 'string' ? bodyScript(req,output,opt.ask) : output
      }
      return fakeModel([script]).generate(req,signal,first)
    },
  })
  return fork()
}
