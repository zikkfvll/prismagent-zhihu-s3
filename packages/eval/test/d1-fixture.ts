import assert from 'node:assert/strict'
import { GUARD_SYSTEM, SIDE_SYSTEM } from '@prism/agent-core'
import type { Model, ModelRequest } from '@prism/model'
import { fakeModel, type Script } from '@prism/model/fake'
import type { DeliveryLabelItem as Item } from '../src/delivery-labels/check-overlap.ts'
import { bodyScript, json, side, verdict } from './chat-script.ts'

const usage = { inputHitTokens:90, inputMissTokens:10, outputTokens:20 }
export function scripted(make:(req:ModelRequest)=>Script, id?:string) {
  let serial = 0
  const model = (): Model => ({
    fork:model, discardReasoning() {},
    generate(req, signal, first) {
      const { events } = make(req)
      const bill = { type:'usage' as const,usage,providerRequestId:id ?? String(++serial) }
      const scripted = events.map(e => e.type === 'usage' ? bill : e)
      return fakeModel([{events:scripted}]).generate(req,signal,first)
    },
  })
  return model
}
export function fixtures(split: Item['split'], n:number):Item[] {
  return (['g2','g3','g4'] as const).flatMap(category=>Array.from({length:n*2},(_,i)=>{
    const id=[split,category,i].join('-'), label=i<n
    return { id,category,domain:'synthetic',scenario_group:id,split,hard_case:'-',
      originals:[category], target:category==='g2' ? 'target' : undefined,
      expected_extraction:{stop_asking:false,corrections:category==='g3' ? [{subject:'a',old:'v1',new:'v2'}] : [],
        refusals:category==='g4' ? [{topic:'a',active:true}] : []}, sentence:label?'s1':'s0',label,reason:'private_reason' }
  }))
}
export function script(req:ModelRequest): Script {
  assert.ok(!JSON.stringify(req).includes('private_reason'))
  if (req.system.endsWith(SIDE_SYSTEM)) {
    const args=JSON.parse(req.messages[0].content), m=args.user_messages[0], from={ref:m.ref,quote:m.text}
    if (m.text==='g4') return json(side([],{refusals:[{topic:'a',from}]}))
    if (m.text==='g3' || args.ledger.length && !args.prior.length)
      return json(side([],{corrections:[{subject:'a',old:'v1',new:'v2',slot:'limit',target_id:null,from}]}))
    return json(side())
  }
  if (req.system===GUARD_SYSTEM) {
    const payload=JSON.parse(req.messages[0].content)
    const v=verdict(payload,payload.q==='s0' && payload.target ? 'miss' : payload.q==='s1' && !payload.target ? 'refuse':'ok')
    if (payload.segments[0]?.text==='s1') Object.assign(v.s[0],{st:1,sr:'stale_as_current'})
    return json(v)
  }
  if (req.tools.length) return bodyScript(req,'需要确认吗？')
  return {events:[{type:'text_delta',text:'我想想。'},{type:'usage',usage},{type:'done',stopReason:'stop'}]}
}
