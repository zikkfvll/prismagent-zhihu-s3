import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { guardForDelivery } from '../src/guard-client.ts'
import { answer, ask, bill, chunks, from, json, pass, plain, play, seg, side, stale, tools, verdict } from './chat-fixture.ts'
import { call, message } from './turn-fixture.ts'

const input = {riskStreaming:true}
const rows = [message('甲班还是乙班，预算九百元。')]
const clear = {st:0,sr:'ok',rf:0,rr:'ok'}
const part = {i:0,f:1,hq:0,hr:'ok',...clear}

test('审核按段号和重开 ID 对齐，额外字段不参与判定，问句冲突时独立丢弃',()=>{
  const s = [{...part,i:1,debug:1},part]
  const v = {s,q:{ot:0,na:1,qr:'ok',...clear},fq:clear,extra:true,
    ro:['b','a'].map(id=>({id,ok:1,r:'ok'}))}
  const parse = (overrides:object) => guardForDelivery(JSON.stringify({...v,...overrides}),2,true,true,['a','b'])
  assert.deepEqual(parse({}),{s:[part,{...part,i:1}],q:null,fq:clear,ro:v.ro.reverse()})
  for (const bad of [{s:[part]}, {s:[part,part]}, {s:[s[0],{...part,f:null}]},
    {s:[s[0],{...part,rf:1}]}, {ro:[v.ro[0],v.ro[0]]}, {ro:[]}]) assert.throws(()=>parse(bad))
  assert.throws(()=>guardForDelivery('{"s":[],"s":[]}',0,false,false,[]))
  assert.deepEqual(guardForDelivery(JSON.stringify({s:[part],q:clear}),1,false,false,[]),{s:[part],q:null,fq:null,ro:[]})
})

test('首段先发，依据段与问句等审核，最终无重复且经提交',async()=>{
  const f = await play(rows,[chunks('{"segments":[{"cites":[],"text":"先试课。"}',
    ',{"cites":["m1"],"text":"预算九百元。"}]}')],{input,setup(h){
    h.frame=async (lane,e)=>{ if(lane==='body' && e.type==='tool_call_delta') await setImmediate() }
  }})
  assert.equal(f.final.status,'done')
  assert.deepEqual(f.deltas,['先试课。','预算九百元。'])
  assert.equal(f.body,f.displayed)
  assert.ok(f.timeline.indexOf('answer_delta') < f.timeline.indexOf('body:done'))
  assert.ok(f.timeline.indexOf('settled:102') < f.timeline.lastIndexOf('answer_delta'))
  assert.deepEqual(f.guards[0].prefix,[seg('先试课。')])
  const g = await play(rows,[ask('什么时候决定？',undefined,'先试听。')],{input,guard:verdict(v=>{v.q=null})})
  assert.equal(g.guards.length,1)
  assert.equal(g.body,'先试听。')
})

test('更正、引用、数字、追问不能预览，权限撤销时终止并撤回',async()=>{
  for(const part of [seg('甲班。','m1'),seg('计划分2步。'),seg('是否已报名？')]) {
    const f=await play(rows,[chunks(JSON.stringify({segments:[part]}))],{input})
    assert.equal(f.guards.length,1)
    assert.ok(!f.deltas.length || f.timeline.indexOf('settled:102') < f.timeline.indexOf('answer_delta'))
  }
  const denied=await play(rows,[chunks('{"segments":[{"cites":[],"text":"先试课。"}',']}')],{input,setup(h){
    h.publish=e=>{if(e.type==='answer_delta')Object.assign(h.access,{grantVersion:2})}
  }})
  assert.equal(denied.out.source,'stale')
  assert.ok(denied.events.some(e=>e.type==='reset'))
  assert.equal(denied.final.budget.money.reserved,0)
})

test('空审核或矛盾审核先重写再复核，重写省略空 question 仍可用，坏段不得交付',async()=>{
  const f=await play(rows,[answer(seg('待核。','m1'),seg('保留。','m1'))],{input,
    guard:(p,n)=> n===1 ? json({s:[]}) : json({...pass(p),s:[{...part,...stale},{...part,i:1}]}),
    rewrite:json({segments:[seg('错误。','m1'),seg('正确。','m1')]})})
  assert.equal(f.final.status,'done')
  assert.equal(f.sent.rewrite.length,1)
  assert.equal(f.guards.length,2)
  assert.equal(f.body,'正确。')
  assert.equal(f.final.budget.calls,5)
  assert.equal(f.final.budget.money.reserved,0)
})

test('不存在的引用、纯文本和截断只补答一次，禁用工具，不能继承旧追问',async()=>{
  for(const bad of [answer(seg('错误。','m99')),plain('继续问吗？'),
    {events:[{type:'tool_call_delta' as const,index:0,callId:'id0',name:'answer',argsDelta:'{"segments":['},bill,{type:'done' as const,stopReason:'length' as const}]}]){
    const f=await play(rows,[bad,plain('先试听。')],{input})
    assert.equal(f.final.status,'done',JSON.stringify(f.trace))
    assert.equal(f.body,'先试听。')
    assert.equal(f.sent.body.length,2)
    assert.deepEqual(f.sent.body[1].tools,[])
    assert.equal(f.sent.body[1].timeoutMs,6500)
    assert.equal(f.guards.length,1)
  }
})

test('连续未答时标明本轮焦点，保留旧补充；旁路只入账获准原话，路线待确认',async()=>{
  const history=[{...message('我只能周末去。'),id:'a'},{...message('刚才说到天气。'),id:'b'},...rows]
  const ops=[{op:'add_route',label:'甲班',from:from('甲班','m3')},{op:'add_route',label:'乙班',from:from('乙班','m3')},
    {op:'set_fact',slot:'limit',value:'九百元',from:from('预算九百元','m3')},
    {op:'add_route',label:'编造',from:from('不存在','m3')}]
  const f=await play(history,[tools(call('answer',{segments:[{text:'建议周末试听。',cites:[],extra:1}],extra:true}))],
    {input,side:side({},ops)})
  const wire=f.sent.body[0].messages.map(x=>x.content).join('')
  assert.match(wire,/当前用户消息.*m3/)
  assert.match(wire,/只能周末去/)
  assert.equal(f.final.status,'done')
  const records=(await f.runs.chatHistory(rows[0].scope))[0].ops
  assert.deepEqual(records.map(r=>r.op),['add_route','add_route','set_fact'])
  assert.deepEqual(records.map(r=>r.effects[0].mode),['confirm','confirm','direct'])
})

test('首轮漏提路线，次轮仅能补录有原话的待确认路线，不能借旧来源写事实',async()=>{
  const f=await play(rows,[answer('先了解安排。')],{input})
  const ops=[{op:'add_route',label:'甲班',from:from('甲班')},{op:'add_route',label:'乙班',from:from('乙班')},
    {op:'add_route',label:'丙班',from:from('甲班')},{op:'set_fact',slot:'limit',value:'九百元',from:from('预算九百元')}]
  const g=await play([...rows,{...message('平时要上班。'),id:'next'}],[answer('先看时间。')],
    {database:f.database,input:{...input,currentId:'next'},side:side({},ops)})
  const records=(await g.runs.chatHistory(rows[0].scope)).at(-1)!.ops
  assert.deepEqual(records.map(x=>[x.args.label,x.effects[0].mode]),[['甲班','confirm'],['乙班','confirm']])
})

test('槽名与旧消息同时存在须核对旧值，不能用错消息通过更正',async()=>{
  for(const old of ['九百元','三百元']){
    const f=await play([...rows,{...message('预算改为八百元。'),id:'next'}],[answer('按新预算考虑。')],{
      input:{...input,currentId:'next'},side:side({corrections:[{subject:'预算',slot:'limit',old,new:'八百元',
        target_id:'m1',from:from('预算改为八百元','m2')}]})})
    assert.equal(f.guards.length,1)
    assert.equal(f.final.status,'done')
    assert.equal((await f.runs.chatHistory(rows[0].scope)).flatMap(x=>x.ops).length,old==='九百元'?1:0)
  }
})

test('改写段数错位，剩余段独立复审，不能提交多写的内容',async()=>{
  const f=await play(rows,[answer(seg('无效。','m1'),seg('有效。','m1'))],{input,
    guard:verdict((v,_,n)=>{if(n===1) Object.assign(v.s[0],stale)}),
    rewrite:json({segments:[seg('错位。'),seg('多写。')]})})
  assert.equal(f.final.status,'done')
  assert.equal(f.guards.length,2)
  assert.equal(f.body,'有效。')
})

test('原话改版后即使旁路未标更正也整批审完再发',async()=>{
  const f=await play([{...rows[0],version:2},{...message('请按最新条件重新回答。'),id:'again'}],
    [chunks('{"segments":[{"text":"按新版执行。","cites":[]}',']}')],{input:{...input,currentId:'again'}})
  assert.equal(f.final.status,'done')
  assert.equal(f.guards.length,1)
  assert.ok(f.timeline.indexOf('settled:102') < f.timeline.indexOf('answer_delta'))
})

test('模型超时且缺票时禁止补发，保留待核并返回明确提示',async()=>{
  const f=await play(rows,[],{input,model:{
    async *generate(req){assert.equal(req.timeoutMs,6500);throw new DOMException('model_timeout','TimeoutError')},
    discardReasoning(){},
  }})
  assert.equal(f.out.source,'program')
  assert.equal(f.sent.body.length,1)
  assert.equal(f.final.budget.money.reserved,0)
  assert.ok(f.final.budget.money.pending>0)
  assert.match(f.body,/用量回执|超时/)
})

test('补答审核看得到近期已处理的本人原话，当前条件与旧信息分开，仍拒绝守卫认定的旧值',async()=>{
  const first=await play(rows,[answer('收到。')],{input})
  const f=await play([...rows,{...message('新的上限是八百元。'),id:'next'}],[plain('缺工具'),plain('仍是九百元。')],{
    input:{...input,currentId:'next'},database:first.database,guard:verdict(v=>Object.assign(v.s[0],stale))})
  const review=JSON.parse(f.sent.guard[0].messages[0].content)
  assert.deepEqual(review.prior,[rows[0].text])
  assert.deepEqual(review.user_turn,['新的上限是八百元。'])
  assert.equal(f.out.source,'program')
  assert.equal(f.displayed,'')
})

test('旁路漏提本人二选一时补两项，保留原话和待确认状态，不替用户表态',async()=>{
  for (const [text,labels] of [
    ['我纠结要不要申请调岗。',['申请调岗','暂不申请调岗']],
    ['直接告诉我，现在出发还是等明天？',['现在出发','等明天']],
    ['别人问我，要不要申请调岗？',[]],
    ['你要不要帮我查资料？',[]],
  ] as const) {
    const f = await play([message(text)],[answer('先核对条件。')],{input})
    const ops = (await f.runs.chatHistory(rows[0].scope))[0].ops
    assert.deepEqual(ops.map(o=>o.args.label),labels)
    assert.ok(ops.every(o=>o.op==='add_route' && o.effects[0].mode==='confirm' && text.includes(o.source!.quote)))
  }
})

test('倾向用冻结路线代号，未知代号不写入，没有倾向可明确记录',async()=>{
  const route = {...rows[0],id:'route-id',kind:'route' as const,text:'甲班',pending:true}
  for (const ref of ['r1','甲班']) {
    const f = await play([route,message('我倾向甲班。')],[answer('收到。')],{input,
      side:side({},[{op:'set_lean',route:ref,from:from('我倾向甲班')}])})
    const ops = (await f.runs.chatHistory(route.scope))[0].ops
    assert.deepEqual(ops.map(o=>o.args.route),ref==='r1'?['route-id']:[])
    assert.equal(JSON.parse(f.sent.side[0].messages[0].content).need_routes,true)
  }
  const none=await play([message('目前没有倾向。')],[answer('知道了。')],{input,
    side:side({},[{op:'mark',slot:'lean',status:'none',from:from('没有倾向')}])})
  assert.equal((await none.runs.chatHistory(route.scope))[0].ops[0].args.status,'none')
})

const searchRequest = tools(call('request_permission',{request:{purpose:'search',reason:'用户希望核实当地价格。',
  search:{queries:['当地价格'],platforms:['web']}}}))
const searchInput = {...input,webSearch:true,independent:false}
test('明确联网优先申请许可，固定说明被误判为事实时不借用用户引文',async()=>{
  const f=await play([message('帮我查一下当地价格')],[searchRequest],{input:searchInput,guard:verdict(v=>{v.s[0].f=1})})
  assert.deepEqual(f.sent.body[0].toolChoice,{type:'function',function:{name:'request_permission'}})
  assert.equal('reply' in f.out && f.out.reply.name,'request_permission')
  assert.equal(f.displayed,'')
  assert.equal(f.final.status,'done')
  const g=await play([message('不要联网查价格。')],[answer('先看手头的报价。')],{input:{...searchInput,independent:true}})
  assert.equal(g.sent.body[0].toolChoice,'auto')
})

test('拒谈或旧值拦截授权卡后只改写普通答复并独立复审，不能给出卡片',async()=>{
  const f=await play([message('请联网查一下当地价格')],[searchRequest],{input:searchInput,
    guard:verdict((v,_,n)=>{if(n===1) Object.assign(v.s[0],stale)}),
    rewrite:json({segments:[seg('尚未联网，可经授权后再查。')]})})
  assert.equal(f.guards.length,2)
  assert.equal(f.body,'尚未联网，可经授权后再查。')
  assert.equal(f.final.status,'done')
  const g=await play([message('帮我查一下报价')],[searchRequest,plain('尚未联网。')],{
    input:{...searchInput,validSearchQueries:()=>false}})
  assert.equal(g.body,'尚未联网。')
})

test('问号只在给第三方拟写的完整示例里时，仍经语义审核，外部追问照常拦截',async()=>{
  const draft='可以问店主：“何时补货？”'
  const f=await play(rows,[answer(draft)],{input})
  assert.equal(f.body,draft)
  assert.equal(f.guards.length,1)
  for (const s of [draft+'你呢？','可以问你：“考虑好了吗？”']) {
    const g=await play(rows,[answer(s)],{input})
    assert.equal(g.displayed,'')
  }
})

// 线上失败回放：主路首次未交工具，补答可用但首审被拒，旧逻辑直接结束。
const retried = [plain('先试听。再问一句？'),plain('先按旧安排报名。')]
test('主回答重试过，首审被拒仍改写一次并复审，合计六次，不合格的稿件不可见',async()=>{
  const f=await play(rows,retried,{input,guard:verdict((v,_,n)=>{if(n===1) Object.assign(v.s[0],stale)}),
    rewrite:json({segments:[seg('先去试听。')]})})
  assert.equal(f.out.source,'model')
  assert.equal(f.body,'先去试听。')
  assert.equal(f.displayed,f.body)
  assert.deepEqual([f.sent.body.length,f.sent.guard.length,f.sent.rewrite.length],[2,2,1])
  assert.equal(f.final.budget.calls,6)
  assert.equal(f.final.budget.money.reserved,0)
  assert.ok(f.timeline.indexOf('settled:104')<f.timeline.indexOf('answer_delta'))
})
test('重试后的改写复审仍被拒、时间不足或权限已撤时不交付，也不再有第二次改写',async()=>{
  for(const mode of ['reject','time','permission']){
    const f=await play(rows,retried,{input,guard:verdict(v=>Object.assign(v.s[0],stale)),
      rewrite:json({segments:[seg('仍是旧安排。')]}),setup(h){h.frame=(lane,e)=>{
        if(lane!=='guard'||e.type!=='done') return
        if(mode==='time') h.advance(17_000)
        if(mode==='permission') Object.assign(h.access,{grantVersion:2})
      }}})
    assert.equal(f.out.source,mode==='permission'?'stale':'program',mode)
    assert.equal(f.displayed,'')
    assert.equal(f.sent.rewrite.length,mode==='reject'?1:0,mode)
    assert.equal(f.sent.guard.length,mode==='reject'?2:1,mode)
    assert.equal(f.final.budget.money.reserved,0)
  }
})

test('需要交工具的请求末尾提醒按工具提交，禁用工具的补答不带这句',async()=>{
  const f=await play(rows,retried,{input})
  const tail=f.sent.body.map(r=>r.messages.at(-1)!.content)
  assert.match(tail[0],/<\/turn_state>历史里的助手正文.*须用工具调用提交/)
  assert.doesNotMatch(tail[1],/须用工具调用提交/)
})
