import { randomUUID } from 'node:crypto'
import { fakeModel, type Model, type ModelRequest, type Script } from '@prism/model/fake'
import type { ApiOptions, ModelContext } from '../routes/types.ts'

const usage = () => ({type:'usage' as const, providerRequestId:randomUUID(),
  usage:{inputMissTokens:100,inputHitTokens:0,outputTokens:20}})
const json = (body:unknown):Script => ({events:[{type:'text_delta',text:JSON.stringify(body)},usage(),{type:'done',stopReason:'stop'}]})
const call = (name:string,args:unknown):Script => ({events:[{type:'tool_call',index:0,callId:randomUUID(),name,
  argsJson:JSON.stringify(args)},usage(),{type:'done',stopReason:'tool_calls'}]})

// 仅作本机协议驱动。正常走 D 的收流、校验和记账路径，不评价答案质量。
type Excerpt = (ref:string) => string|undefined
function scripted(ctx:ModelContext,req:ModelRequest,current:string,step:number,iteration:number,maySearch:boolean,excerpt?:Excerpt):Script {
  if (ctx.lane === 'side') return json({boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false},ops:[]})
  if (ctx.lane === 'guard') {
    const p = JSON.parse(req.messages[0].content)
    const safe = {st:0,sr:'ok',rf:0,rr:'ok'}
    return json({s:p.segments.map(({i}:{i:number}) => ({i,f:0,...safe,hq:0,hr:'ok'})),
      q:p.q ? {...safe,ot:1,na:1,qr:'ok'} : null,fq:p.fq ? safe : null,
      ro:p.reopens.map(({id}:{id:string}) => ({id,ok:0,r:'uncertain'}))})
  }
  if (ctx.lane === 'rewrite') return json({segments:[{text:'依据不足。',cites:[]}],question:null})
  const has = (name:string) => req.tools.some(t => t.function.name === name)
  if (ctx.lane === 'task') {
    const local = has('read_source')
    if (step === 1 && iteration === 0 && local) return call('read_source',{ref:'s1'})
    if (step === 1 && maySearch && has('request_permission')) return call('request_permission',{request:{
      purpose:'search',reason:'是否允许按列出的短词核对模拟来源？',search:{queries:['公开资料'],platforms:['web']},
    }})
    return call('report',{summary:'本地模拟任务已完成。',findings:local ? [
      {text:'已读取本事项获准的材料。',cites:['s1'],confidence:'partial'},
    ] : [],open_questions:[]})
  }
  if (!req.tools.length) return json('本轮仅能给出初步判断。')
  if (!iteration && has('search_materials')) return call('search_materials',{query:Array.from(current).slice(0,128).join('')})
  const end = req.tools.find(t => t.function.name === (has('ask_user') ? 'ask_user' : 'answer'))!.function
  const schema = end.parameters.properties as {
    segments:{items:{properties:{cites:{items:{enum?:string[]}}}}},target?:{enum:string[]}
  }
  const available = schema.segments.items.properties.cites.items.enum ?? []
  const cite = available.find(ref => ref.startsWith('s')) ?? available.find(ref => ref.startsWith('u')) ??
    available.findLast(ref => ref.startsWith('m'))
  // 假上游只复述当前获准窗口里的完整短句。可能带有标记、联系方式或令牌的窗口不回显。
  const source = cite && excerpt?.(cite)
  const phrase = source && !/[<>@\\/]|\d(?:[ -]?\d){5}|[a-zA-Z0-9_-]{20,}/u.test(source) &&
    source.trim().split(/[。；！？\n，]/u,1)[0].trim()
  const segments = cite && phrase && phrase.length <= 80 && !/[“”「」]/u.test(phrase)
    ? [{cites:[cite],text:'“'+phrase+'”'}] : []
  if (end.name === 'answer') return call('answer',{segments,next:[]})
  const turn = req.messages.find(m => m.content.startsWith('<turn_state>'))?.content.split('<turn_state>')[1]
  const question = turn && JSON.parse(turn.split('<')[0]).本轮提问事项
  return call('ask_user',{target:schema.target?.enum[0],segments,question:question ?? '还有什么需要补充？'})
}

export function localModel(ctx:ModelContext, options:ApiOptions, current:string, step:number, maySearch:boolean,disabled:()=>boolean,excerpt?:Excerpt):Model {
  const model = options.modelFor?.(ctx)
  let iteration = 0
  return {
    async *generate(req,signal,first) {
      try {
        if (options.beforeModel) await options.beforeModel({...ctx,signal})
        signal.throwIfAborted()
        if (disabled()) throw new Error('stale_authority')
      } catch (e) {
        // 本机模拟上游尚未调用，退回本次全部预留。
        yield {type:'usage',usage:{inputMissTokens:0,inputHitTokens:0,outputTokens:0}}
        throw e
      }
      const source = model ?? fakeModel([scripted(ctx,req,current,step,iteration++,maySearch,excerpt)])
      yield* source.generate(req,signal,first)
    },
    discardReasoning() { model?.discardReasoning() },
  }
}
