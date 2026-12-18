import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createModel, type Model } from '@prism/model'
import { fakeModel } from '@prism/model/fake'
import { call, message, row } from './turn-fixture.ts'
import { answer, ask, bill, block, chunks, delta, done, from, json, plain, play, seg, side, stale, tools, verdict } from './chat-fixture.ts'

const input = {independent:false}
const rows = [message('甲方周一，乙方周二。')]
const note = {op:'add_note',text:'周一',from:from('周一')}
const reads = ['甲方','乙方','周一','周二'].map(quote=>tools(call('locate_quote',{ref:'m1',quote})))

test('D2 四步授权读取逐步提交，真实终答为第五步，旁路提案一份，整批审一笔，合计七笔',async()=>{
  const f = await play(rows,[...reads,plain('两方日期不同。')],{input,side:side({},[note])})
  assert.equal(f.out.source,'model')
  assert.equal(f.body,'两方日期不同。\n你正在比较哪些选择？')
  assert.equal(f.sent.body.length,5)
  assert.equal(f.sent.body[3].messages.filter(x=>x.role==='tool').length,3)
  const direct = f.sent.body[4]
  assert.deepEqual(direct.tools,[])
  assert.ok(!direct.messages.some(m=>m.role==='tool'||m.role==='assistant'&&m.calls))
  assert.equal(f.stats?.tier,'guarded_batch_fallback')
  assert.equal(f.sent.guard.length,1)
  assert.equal(f.final.budget.money.settled,7*280)
  assert.equal(f.final.budget.money.reserved,0)
  assert.equal(f.final.budget.calls,7)
  assert.equal(f.final.budget.actions,6)
  assert.equal(f.final.status,'done')
  assert.equal(f.final.step,6)
  assert.equal(f.stats?.readSteps,4)
  assert.equal(f.database.operations.size,1)
  assert.deepEqual([...f.database.steps.values()].filter(s=>s.winner).map(s=>s.step).sort((a,b)=>a-b),[1,2,3,4,5,101,102])
})
test('D2 三步读后整段改写复验，正文步与旁路代次绑定，合计八笔',async()=>{
  const f = await play(rows,[...reads.slice(0,3),answer('需改。','保留。')],{side:block(),
    guard:verdict((v,p,n)=>{if(n===1) Object.assign(v.s[0],stale)}),
    rewrite:json({segments:[seg('已改。')],question:null})})
  assert.equal(f.final.status,'done')
  assert.equal(f.body,'已改。保留。')
  assert.equal(f.final.budget.calls,8)
  assert.equal(f.final.step,5)
  assert.equal(f.stats?.readSteps,3)
  assert.deepEqual([...f.database.steps.values()].filter(s=>s.winner).map(s=>s.step).sort((a,b)=>a-b),[1,2,3,4,101,103,104])
})
test('D2 每次最多四项，四次读取加提案及最终答复不能超过十七动作',async()=>{
  const text='abcdefghijklmnop'
  const steps=Array.from({length:4},(_,i)=>tools(...[...text.slice(i*4,i*4+4)].map(quote=>call('locate_quote',{ref:'m1',quote}))))
  for(const ops of [[],[{...note,text:'ab',from:from('ab')}]]){
    const f=await play([message(text)],[...steps,plain('已核对。')],{side:side({},ops)})
    assert.equal(f.final.status,'done')
    assert.equal(f.final.budget.actions,17)
    assert.equal(f.database.operations.size,ops.length)
    assert.equal(f.final.budget.calls,7)
    assert.equal(f.finishes.filter(c=>c.kind==='commit').flatMap(c=>c.update.actions).length,16-ops.length)
  }
})
test('进度不单独发布，续传保留逐笔 callId 和工具原文，重复读取不重发',async()=>{
  const first={events:[{type:'text_delta' as const,text:'核对中。'},...reads[0].events]}
  const f=await play(rows,[first,answer('已核对。')])
  const [assistant,tool]=f.sent.body[1].messages.slice(-2)
  assert.ok(assistant.role==='assistant'&&tool.role==='tool')
  assert.equal(assistant.content,'核对中。')
  assert.equal(assistant.calls?.[0].callId,tool.callId)
  assert.match(tool.content,/start/)
  assert.equal(f.body,'已核对。')
  assert.equal(f.final.step,3)
  const g=await play(rows,[first,reads[0],plain('补调。')])
  assert.equal(g.finishes.filter(c=>c.kind==='commit').length,1)
  assert.equal(g.sent.body[2].tools.length,0)
  assert.equal(g.body,'补调。')
})
test('减少工具步数时补调禁用工具，仍交工具不再尝试',async()=>{
  const f=await play(rows,[reads[0],reads[1],plain('不应派发')],{input:{limits:{toolSteps:1}}})
  assert.equal(f.out.source,'program')
  assert.equal(f.sent.body.length,2)
  assert.deepEqual(f.sent.body[1].tools,[])
  assert.equal(f.final.budget.calls,3)
  assert.equal(f.stats?.readSteps,1)
})
test('P 只暴露单一 target，不合格问句同审换标准问法，错误代号不得外发，B1 自主选问',async()=>{
  for(const text of ['做访谈还是发问卷，我倾向访谈','读研还是就业，我没有倾向']){
    for(const q of ['你更倾向哪条路线？','你正在比较哪些选择？']){
      const f=await play([message(text)],[ask(q,'g1','保留分析。')],{input,guard:verdict(v=>Object.assign(v.q!,{ot:0,qr:'off_topic'}))})
      assert.equal(f.stats?.choice?.key,'limit')
      assert.equal(f.stats?.choice?.ref,'g1')
      assert.equal(f.final.status,'done')
      assert.equal(f.body,'保留分析。\n有哪些不能突破的限制？')
      assert.equal(f.stats?.followed,false)
      assert.equal(f.stats?.afterFallback,true)
      assert.equal(f.stats?.standardQuestion,true)
      assert.equal(f.guards.length,1)
      assert.deepEqual([f.guards[0].q,f.guards[0].fq],[q,'有哪些不能突破的限制？'])
      assert.ok(!JSON.stringify(f.events).includes(q))
      const tools=f.sent.body[0].tools.map(x=>x.function)
      assert.ok(!tools.some(t=>['propose','answer'].includes(t.name)))
      const spec=tools.find(t=>t.name==='ask_user')!.parameters
      assert.deepEqual((spec.properties as Record<string,unknown>).target,{type:'string',enum:['g1']})
      assert.deepEqual(spec.required,['target','segments','question'])
      assert.doesNotMatch(JSON.stringify(f.sent.body[0]),/fills|可问代号/)
    }
  }
  const g=await play(rows,[ask('冒充目标？','g99','也不能先发。'),plain('保留。')],{input})
  assert.doesNotMatch(JSON.stringify(g.events),/冒充目标|也不能先发/)
  const b=await play(rows,[ask('你选哪一个？',undefined,'保留。')])
  assert.equal(b.body,'保留。\n你选哪一个？')
  assert.equal(b.sent.guard.length,0)
  assert.ok(b.sent.body[0].tools.some(t=>t.function.name==='answer'))
  assert.doesNotMatch(JSON.stringify(b.sent.body[0].tools),/"target"/)
})
test('旁路逐条剔除伪造、重复或越权提案，不牵连有效提案和正文，候选有唯一偏移',async()=>{
  const bad={...note,from:from('周五')}
  const f=await play(rows,[answer('正文一。',seg('正文二。','m1'))],{side:side({},[bad,note,note,{op:'revoke_ledger'}])})
  assert.equal(f.body,'正文一。正文二。')
  assert.equal(f.database.operations.size,1)
  assert.equal(f.final.matterVersion,2)
  assert.equal(f.final.budget.actions,2)
  assert.deepEqual([...f.database.operations.values()][0].source,{id:'original',version:1,start:2,end:4,quote:'周一'})
  assert.equal(f.stats?.reasons.filter(x=>x==='invalid_proposal').length,3)
  const g=await play([message('周一，周一')],[answer('保留。')],{side:side({},[note])})
  assert.equal(g.body,'保留。')
  assert.equal(g.stats?.disposition,'partial')
  assert.equal(g.final.budget.actions,1)
  assert.equal(g.database.operations.size,0)
})
test('合法段保留，未分配引用整段拦截，工具残片和非本轮来源不得进入可见内容',async()=>{
  const f=await play(rows,[answer(seg('无效段。','m5'),'保留。')])
  assert.equal(f.body,'保留。')
  assert.deepEqual(f.stats?.reasons,['invalid_citation'])
  const partial=await play(rows,[{events:[delta('{"segments":[{"cites":[],"text":"半段'),bill]},{events:[bill,done]}])
  assert.doesNotMatch(JSON.stringify(partial.events),/半段/)
  assert.match(JSON.stringify(partial.trace),/stream_interrupted/)
  const g=await play([{...row,id:'a',kind:'message',role:'assistant',text:'助手'},
    {...row,id:'s',kind:'message',material:true,role:'user',text:'材料'},...rows],
    [answer('你说“助手”。','你说“材料”。','保留。')])
  assert.equal(g.body,'保留。')
  assert.deepEqual(g.stats?.reasons,['invalid_quote','invalid_quote'])
})
test('格式错误、第一步纯进度、跨帧工具标记、截断参数均只补调一次，标记内容不可见',async()=>{
  const markup=plain('<｜｜DS','ML｜｜ calls>\n<｜｜DSML｜｜ invoke name="propose">\n坏参数。\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>')
  const truncated={events:[delta('{"ops":[','propose'),bill,{type:'done' as const,stopReason:'length' as const}]}
  for(const first of [plain('我先查一下。'),markup,truncated,tools(call('not_granted',{})),tools(call('answer',{}))]){
    for(const fail of [true,false]){
      const f=await play(rows,[first,fail?markup:plain('完成。<tool_call>\n内部。\n</tool_call>结束。'),plain('第三次')])
      assert.equal(f.sent.body.length,2)
      assert.deepEqual(f.sent.body[1].tools,[])
      assert.match(f.sent.body[1].system,/禁用工具/)
      assert.equal(f.trace.filter(s=>s.startsWith('direct_answer')).length,1)
      assert.equal(f.out.source,fail?'program':'model')
      assert.equal(f.displayed,fail?'':'完成。结束。')
      assert.doesNotMatch(JSON.stringify(f.events),/DSML|坏参数|内部|propose|第三次/)
      assert.equal(f.final.budget.money.reserved,0)
    }
  }
})
test('429 退避 730 ms 后第二次参数错误，整轮不再补答，工具禁用前重验额度',async()=>{
  const f=await play(rows,[{events:[bill,done]},tools(call('answer',{})),answer('第三次')],{setup(h){
    h.frame=(lane,e,n)=>{ if(lane==='body'&&e.type==='done'&&n===1)throw Object.assign(new Error('429'),{status:429,retryAfterMs:730}) }
  }})
  assert.equal(f.out.source,'program')
  assert.equal(f.clock.now(),1730)
  assert.deepEqual(f.finishes.filter(x=>x.step===1).map(x=>[x.attempt,x.kind]),[[1,'charge_only'],[2,'charge_only']])
  assert.equal(f.final.budget.calls,3)
  assert.equal(f.final.budget.money.settled,840)
  const limited=await play(rows,[tools(call('answer',{})),plain('不够钱')],{teamLimit:44000})
  assert.equal(limited.out.source,'program')
  assert.equal(limited.sent.body.length,1)
})
test('首片可为思考、工具参数、文本，空思考不能停钟，迟到首片不交付，思考始终不可见',async()=>{
  for(const independent of [true,false])for(const kind of ['thinking','tool','text','empty','over']){
    let tick=(n:number)=>{void n}
    const model=createModel(async function*(){
      tick(8);yield {sequence:0,reasoning_content:''}
      tick(12);yield {sequence:1,reasoning_content:kind==='thinking'||kind==='over'?'不公开的推理':undefined,
        parts:kind==='tool'?[delta('{"segments":[') as Extract<ReturnType<typeof delta>,{type:'tool_call_delta'}>]
          :kind==='text'?[{type:'text_delta',text:'可'}]:[]}
      tick(kind==='over'?81:55)
      yield {sequence:2,parts:[{type:'text_delta',text:'以。'}],finish:'stop',
        usage:{inputMissTokens:1,inputHitTokens:0,outputTokens:10}}
    })
    const f=await play(rows,[],{model,input:{independent,limits:{firstMs:50,totalMs:100}},setup(h){tick=h.advance}})
    assert.equal(f.stats?.firstMs,kind==='empty'?null:20,kind)
    if(kind==='empty'||kind==='over')assert.equal(f.out.source,'program')
    else assert.equal(f.stats?.firstKind,kind)
    assert.equal(f.sent.body[0].effort,'low')
    assert.doesNotMatch(JSON.stringify([f.out,f.events,f.trace]),/不公开的推理/)
  }
})
test('首段从主路实际派发起算，预留和排队只占整轮期限，到达边界仍按原门槛超时',async()=>{
  // [排队毫秒, 派发后首片毫秒, 结果]。首段门槛 8000 毫秒不变，严格小于才算按时。
  const cases = [[3_000,6_000,'model'],[7_000,7_999,'model'],[0,8_000,'program'],[3_000,8_000,'program']] as const
  for (const [queueMs,firstAfter,source] of cases) {
    let tick=(n:number)=>{void n}
    const inner = fakeModel([answer('可以。')])
    const model:Model = {async *generate(req,signal,first) { tick(firstAfter); yield* inner.generate(req,signal,first) },discardReasoning(){}}
    const f=await play(rows,[],{model,setup(h){
      tick=h.advance
      const begin=h.ports.runs.beginAttempt
      h.ports.runs={...h.ports.runs,async beginAttempt(a) { if (a.step===1) h.advance(queueMs); return begin(a) }}
    }})
    const label=queueMs+'+'+firstAfter
    assert.equal(f.out.source,source,label)
    assert.equal(f.sent.body.length,1,label)
    if (source==='model') {
      assert.equal(f.stats?.firstMs,queueMs+firstAfter,label)
      assert.equal(f.body,'可以。',label)
    } else assert.match(f.body,/本轮超时/,label)
    assert.equal(f.final.budget.money.reserved,0,label)
  }
})
test('仅思考耗尽输出可补一次，缺票、过滤、普通截断和二次失败都不反复调用',async()=>{
  for(const independent of [true,false])for(const mode of ['ok','again','missing','filter','length']){
    let n=0
    const model=createModel(async function*(){
      const second=++n>1
      yield {sequence:0,reasoning_content:mode==='length'?undefined:'仅传输层',providerRequestId:'charge-'+n}
      yield {sequence:1,finish:second&&mode==='ok'?'stop':mode==='filter'?'content_filter':'length',
        parts:second&&mode==='ok'?[{type:'text_delta',text:'先核对。'}]:[],
        usage:mode==='missing'?undefined:{inputMissTokens:10,inputHitTokens:0,outputTokens:2000}}
    })
    const f=await play(rows,[],{input:{independent},model})
    const retry=mode==='ok'||mode==='again'
    assert.equal(f.sent.body.length,retry?2:1,mode)
    assert.equal(f.final.budget.money.pending>0,mode==='missing')
    assert.equal(f.out.source,mode==='ok'?'model':'program',mode)
    if(retry){
      assert.deepEqual(f.sent.body[1].tools,[])
      assert.equal(f.sent.body[1].effort,f.sent.body[0].effort)
      assert.equal(f.sent.body[1].maxTokens,f.sent.body[0].maxTokens)
      assert.equal(f.final.budget.money.settled,32040+280*(mode==='ok'?2:1))
    }
  }
})
test('取消、撤权、丢租约分列撤回，超时只保留已安全放行的段，回执照结',async()=>{
  for(const reason of ['cancel','timeout','permission','lost']){
    const f=await play(rows,[chunks('{"segments":[{"cites":[],"text":"已发。"}','],"next":[]}')],{setup(h){
      h.frame=async(lane,e)=>{
        if(lane!=='body') return
        await setImmediate()
        if(e.type!=='usage')return
        if(reason==='cancel')h.controller.abort()
        if(reason==='timeout')h.advance(20000)
        if(reason==='permission')Object.assign(h.access,{grantVersion:2})
        if(reason==='lost')h.ports.runs.renew=async()=>{throw new Error('permission')}
      }
    }})
    assert.equal(f.out.source,reason==='cancel'?'cancelled':reason==='timeout'?'model':'stale',reason)
    assert.equal(f.displayed,'已发。')
    assert.equal(f.final.budget.money.settled,560)
    assert.equal(f.final.budget.actions,0)
    assert.deepEqual(f.events.filter(e=>e.type==='reset'),reason==='timeout'?[]:[{type:'reset',reason:reason==='cancel'?'cancelled':'security_abort'}])
  }
})
test('等待下一帧时取消或到达整轮截止，保留已收到的票，没收到的进待核',async()=>{
  for(const user of [true,false]){
    const f=await play(rows,[{events:[user?bill:delta('{"segments":['),done],intervalMs:1000}],{setup(h){
      let expire=()=>{}
      h.clock.sleep=ms=>new Promise(resolve=>{if(ms===20_000)expire=()=>{h.advance(ms);resolve()}})
      h.frame=lane=>{if(lane==='body')setImmediate().then(()=>user?h.controller.abort():expire())}
    }})
    assert.equal(f.out.source,user?'cancelled':'program')
    assert.equal(f.sent.body.length,1)
    assert.equal(f.final.budget.money.pending,user?0:32000)
    assert.equal(f.final.budget.money.reserved,0)
  }
})
test('内部编号仅剥离本轮已分配的 [mN]，两臂共用材料和非选问规则',async()=>{
  const history=[{...message('过去'),id:'u1'},{...row,kind:'message' as const,role:'assistant' as const,id:'a1',text:'收到。'},...rows]
  const text='[m3] [m2] 已记下[方案A]和 [m99]，也按 [m1] 核对过。'
  const expected='已记下[方案A]和 [m99]，也按 核对过。'
  const p=await play(history,[ask('哪些选择？','g1',text)],{input})
  const b=await play(history,[answer(text)])
  assert.equal(p.displayed,expected)
  assert.equal(b.displayed,expected)
  assert.deepEqual(p.sent.side,b.sent.side)
  assert.deepEqual(p.sent.body[0].messages.slice(0,-1),b.sent.body[0].messages.slice(0,-1))
  assert.deepEqual(p.sent.body[0].system.split('\n').slice(0,-1),b.sent.body[0].system.split('\n').slice(0,-1))
  assert.match(p.sent.body[0].system,/不要写进给用户看的正文/)
})

test('D2 任一步授权读取后都须把关，即使旁路没有风险也不得自由直发', async () => {
  const data = [...rows, {...row, id:'source-1', kind:'source' as const, purpose:'decision', allowed:true, text:'材料内容'}]
  for (const read of [reads[0], tools(call('read_source', {ref:'s1'}))]) {
    const f = await play(data, [read, answer('第一段。', '第二段。')])
    assert.equal(f.stats?.tier, 'guarded')
    assert.equal(f.stats?.readSteps, 1)
    assert.equal(f.guards.length, 2)
    assert.equal(f.final.budget.calls, 5)
    assert.equal(f.final.status, 'done')
    assert.ok(f.timeline.indexOf('settled:102') < f.timeline.indexOf('answer_delta'))
    assert.ok(f.timeline.indexOf('settled:105') < f.timeline.lastIndexOf('answer_delta'))
  }
})

test('D2 并行启动先验四万四千微元，任一车道先锁定都只检查一次合计门槛', async () => {
  for (const bodyFirst of [true,false]) for (const teamLimit of [43_999,44_000]) {
    const f = await play(rows,[answer('完成。')],{teamLimit,setup(h){
      const begin = h.ports.runs.beginAttempt
      h.ports.runs.beginAttempt = async req => {
        if (bodyFirst && req.step === 101) await setImmediate()
        return begin(req)
      }
    }})
    const enough = teamLimit === 44_000
    assert.equal(f.out.source,enough ? 'model' : 'program')
    assert.equal(f.final.status,enough ? 'done' : 'failed')
    assert.equal(f.final.budget.calls,enough ? 2 : 0)
    assert.equal(f.final.budget.money.settled,enough ? 560 : 0)
    assert.equal(f.final.budget.money.reserved,0)
  }
})

test('D2 续读不足时撤下读工具，保留一次有把关的终答，连终答额度也不足则不派发', async () => {
  for (const teamLimit of [47_000,46_000]) {
    const f = await play(rows,[reads[0],answer('终答。')],{teamLimit})
    const enough = teamLimit === 47_000
    assert.equal(f.final.status,enough ? 'done' : 'failed')
    assert.equal(f.sent.body.length,enough ? 2 : 1)
    assert.equal(f.sent.guard.length,enough ? 1 : 0)
    assert.equal(f.final.budget.calls,enough ? 4 : 2)
    assert.equal(f.final.budget.money.reserved,0)
    if (enough) assert.ok(f.sent.body[1].tools.every(t=>!['locate_quote','read_source'].includes(t.function.name)))
  }
})
