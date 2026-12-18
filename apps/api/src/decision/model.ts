import { randomUUID } from 'node:crypto'
import { createModel, type Model, type ModelRequest } from '@prism/model'
import { measureWire } from '@prism/model/deepseek'
import type { ProfileInput, Role } from '@prism/decision'

export interface ExpertOptions {
  beforeExpert?(name:Role,signal:AbortSignal):Promise<void>
  expertModel?(name:Role):Model
}
type Target = {ref:string,condition:string,support:string,supportRef:string}
type Reading = {ref:string,text:string}
type Trial = {ref:string,option:string|null,effect:string|null,basis:string}
type Change = {ref:string,field:string,before:string|null,after:string|null}

// 本地模拟器也只拿实际发给模型的请求，不访问事项、稳定 ID、搜索授权或期望答案。
function respond(role:Role,req:ModelRequest) {
  const data = req.messages.map(m=>JSON.parse(m.content))
  switch (role) {
    case 'research': {
      const {query,sources}:{query:string,sources:Reading[]} = data[0]
      return sources.map(({ref,text})=>{
        const quote = text.match(/[^。！？\n]+[。！？]?/gu)?.find(s=>s.includes(query))?.trim() ?? text
        return {ref,quote,relation:'uncertain'}
      })
    }
    case 'profile': {
      const {conditions,reasons,evidence}:ProfileInput & {evidence:unknown[]} = data[0]
      return conditions.map(({ref,reasons:links})=>{
        const r = reasons.find(r=>links.includes(r.ref))!
        return {ref,reason:r.ref,quote:r.text,risk:evidence.length?'evidence':links.length>1?'alternative':'premise'}
      })
    }
    case 'review': {
      const {claim,conditions,reasons}:ProfileInput & {claim:string} = data[0]
      return (data[1].targets as Target[]).map(({ref,condition,support,supportRef})=>{
        const c = conditions.find(c=>c.ref===condition)!
        const linked = reasons.filter(r=>c.reasons.includes(r.ref))
        const r = linked.find(r=>r.ref===supportRef && r.text.includes(support))
        const counter = claim.includes(c.options[1]) ? 0:1
        const verdict = !r ? 'return' : !claim.trim() || support.trim().length < 2 ? 'uncertain':'pass'
        return {ref,counter,reason:(r ?? linked[0]).ref,quote:r ? support : linked[0].text,verdict}
      })
    }
    case 'experiment':
      return (data[0].rows as Trial[]).map(({ref,option,effect,basis})=>({ref,
        action:option===null?'fill':effect===null?'verify':basis==='fact'?'fixed':'vary'}))
    case 'changes':
      return (data[0].rows as Change[]).map(({ref,field,before,after})=>{
        const quote = after || before!
        const category = field==='前提' ? 'assumption' : ['倾向','判断'].includes(field) ? 'preference'
          : field==='条件' && quote.endsWith('（已核实）') ? 'fact' : 'other'
        return {ref,quote,category}
      })
  }
}

export function offlineModel(role:Role,options:ExpertOptions) {
  return options.expertModel?.(role) ?? createModel(async function* (req,signal) {
    const name = req.tools[0].function.name
    if (name !== 'return_'+role || req.tools.length!==1) throw new Error('invalid_tool')
    await options.beforeExpert?.(role,signal)
    const argsJson = JSON.stringify({items:respond(role,req)})
    const tokens = Math.ceil(Buffer.byteLength(argsJson)/3)
    const usage = {inputMissTokens:measureWire(req),inputHitTokens:0,outputTokens:Math.min(tokens,req.maxTokens)}
    const truncated = tokens>req.maxTokens
    yield {sequence:0,providerRequestId:randomUUID(),usage,finish:truncated?'length':'tool_calls',
      parts:truncated?[]:[{type:'tool_call',index:0,name,callId:randomUUID(),argsJson}]}
  })
}
