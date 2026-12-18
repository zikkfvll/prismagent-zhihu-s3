import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createModel, type ModelRequest } from '@prism/model'
import { decisionOptions } from '../src/decision/index.ts'
import { barrier, first, fixture as chatFixture, scripted } from '../testing/wiring.ts'
import { deliveryProbes, fixture, provider, quick, scenarios } from '../testing/decisions.ts'

function answer(req:ModelRequest,text:string) {
  const end=req.tools.find(t=>t.function.name==='ask_user') ?? req.tools.find(t=>t.function.name==='answer')!
  const segments=[{text,cites:['s1']}]
  const name=end.function.name
  if (name==='answer') return {name,body:{segments,next:[]}}
  const props=end.function.parameters.properties as {target:{enum:string[]}}
  const input=req.messages.find(m=>m.content.startsWith('<turn_state>'))!.content
  const question=JSON.parse(input.split('<turn_state>')[1].split('<')[0]).本轮提问事项
  return {name,body:{target:props.target.enum[0],segments,question:question ?? '还有什么需要补充？'}}
}

test('H 默认关，通过 J3 交付挂点仅按本段引证核对；伪引不先发流、不存正文',async t=>{
  assert.equal(decisionOptions({}).claimChecker,undefined)
  const verify=decisionOptions({FEATURE_CLAIM_CHECK:'true'}).claimChecker!
  const probes=new Map<string,typeof deliveryProbes[number]>()
  const checked:string[]=[], sent:string[]=[]
  const f=await fixture(t,{},{
    async claimChecker(input) {
      assert.equal(input.evidences.length,1)
      const [original]=input.evidences
      assert.equal(original.ref,'s1')
      assert.equal(original.sourceId,'s1')
      assert.equal(original.version,1)
      assert.ok(deliveryProbes.some(p=>p.source===original.text))
      checked.push(input.segment.text)
      return verify(input)
    },
    modelFor(ctx) {
      if (ctx.lane!=='body') return
      let reads=0
      const {claim,source}=probes.get(ctx.scope.matterId)!
      return createModel(async function* (req) {
        const {name,body}=reads++===0?{name:'search_materials',body:{query:source.slice(0,3)}}:answer(req,claim)
        sent.push(name)
        yield {sequence:0,providerRequestId:randomUUID(),usage:{inputHitTokens:0,inputMissTokens:100,outputTokens:50},
          finish:'tool_calls',parts:[{type:'tool_call',index:0,callId:randomUUID(),name,argsJson:JSON.stringify(body)}]}
      })
    },
  })
  for (const p of deliveryProbes) {
    const m=f.matter()
    probes.set(m.id,p)
    checked.length=sent.length=0
    await m.init(scenarios[0])
    await m.send({kind:'material_add',text:p.source})
    const stream=(await m.get('/events')).body!.pipeThrough(new TextDecoderStream()).getReader()
    const raw=await m.post({kind:'chat',text:'核对材料中的陈述'})
    assert.equal(raw.status,200)
    const result=await raw.json()
    let visible=''
    const timer=setTimeout(()=>void stream.cancel(),3000)
    try {
      for (;;) {
        const {done,value}=await stream.read()
        if (done) break
        visible+=value
        if (visible.includes('"type":"reply"')) break
      }
    } finally {clearTimeout(timer);await stream.cancel()}
    assert.ok(visible.includes('reading_material'))
    assert.equal(sent[0],'search_materials')
    assert.deepEqual(checked,p.claim.match(/[^。]+。/gu))
    assert.equal(result.source==='model',p.allowed)
    assert.equal(visible.includes(p.claim),p.allowed)
    const snapshot=await m.snapshot()
    assert.equal(snapshot.answers.some((r:{reply:unknown})=>JSON.stringify(r.reply).includes(p.claim)),p.allowed)
    if (!p.allowed) assert.ok(!visible.includes('answer_delta'))
  }
})

// 卡在首次服务端派发中，等第二次 POST 鉴权且已调用 submit 再放行，不靠固定等待猜并发。
function simultaneous() {
  const entered=barrier(),joined=barrier(),release=barrier()
  let waiting=false
  return {
    safety:{async check(){if (waiting) setImmediate(joined.open)}},
    async hold(){waiting=true;entered.open();await release.wait},
    async pair<T>(send:()=>Promise<T>) {
      const original=send()
      await Promise.race([entered.wait,original.then(()=>assert.fail('没有抵达首次派发'))])
      const second=send()
      try { await Promise.race([joined.wait,second]) }
      finally { waiting=false;release.open() }
      return Promise.all([original,second])
    },
  }
}

test('同进程同键并发调研仅首次交付外站片段，另一响应与后续重放都不续期',async t=>{
  const once=simultaneous(), x=scenarios[0]
  let visits=0
  const f=await fixture(t,{providers:{alpha:provider('alpha',x.web[0],()=>{visits++;return 'ok'})},
    async beforeExpert(name){if (name==='research') await once.hold()}},{sweepMs:0,safety:once.safety})
  const m=f.matter()
  await m.init(x)
  const query={...quick,purpose:'research',requestId:randomUUID(),
    research:{query:x.query,sites:['alpha.example'],materials:[],approved:true}}
  const [initial,retry]=await once.pair(()=>m.send(query))
  assert.ok(initial.sources?.[0].quote && initial.sourceTtlMs)
  assert.equal(initial.runId,retry.runId)
  assert.equal(retry.sources,undefined)
  assert.equal(retry.sourceTtlMs,undefined)
  assert.deepEqual(await m.send(query),retry)
  assert.equal(visits,2)
})

test('同进程同键并发对话只向首个已批准查询交付临时原文，普通对话仍共享原答',async t=>{
  const regular=simultaneous(), approved=simultaneous()
  const query='交通馆', original=query+'进馆前应在入口登记。'
  const request={purpose:'search',reason:'可否核对指定网页？',search:{queries:[query],platforms:['web']}}
  let offer=true,visits=0
  const f=await chatFixture(t,{
    sweepMs:0,
    safety:{async check(){await (offer?regular:approved).safety.check()}},
    modelFor:({lane})=>lane==='body' && offer ? scripted(()=>({name:'request_permission',args:{request}})):undefined,
    async beforeModel({lane}){if (offer && lane==='body') await regular.hold()},
    async originals({permission}){
      visits++
      assert.deepEqual(permission,request)
      await approved.hold()
      return [{kind:'web',id:'temporary',version:1,text:original}]
    },
  })
  const [ask,copy]=await regular.pair(()=>f.send(first))
  assert.equal(ask.reply.name,'request_permission')
  assert.deepEqual(copy,ask)
  offer=false
  const cmd={...first,text:query,requestId:randomUUID(),expectedVersion:1,searchApproval:ask.runId}
  const [initial,retry]=await approved.pair(()=>f.send(cmd))
  assert.equal(initial.citations[0].quote,original)
  assert.deepEqual(retry,{runId:initial.runId,requestId:cmd.requestId,source:'stale'})
  assert.deepEqual(await f.send(cmd),retry)
  assert.equal(visits,1)
})
