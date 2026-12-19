import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { hasInvalidQuote } from '../src/delivery.ts'
import { type Hooks, type Payload, answer, ask, bill, block, chunks, delta, done, from, json, pass, plain, play, refused, seg, side, stale, tools, verdict } from './chat-fixture.ts'
import { call, message, row } from './turn-fixture.ts'

const rows = [message('请比较')]
const prefix = '{"segments":[{"cites":[],"text":"第一段。"}'
const suffix = ',{"cites":[],"text":"第二段。"}],"next":[]}'
const stream = chunks(prefix,suffix)
const pause = { frame:async(lane:string) => { if (lane==='body') await setImmediate() } }
const delay = (h:Hooks) => { h.frame = pause.frame }
const note = { op:'add_note',text:'比较',from:from('比较') }
function intact(f:Awaited<ReturnType<typeof play>>,expected:string[]) {
  assert.deepEqual(f.deltas,expected)
  assert.ok(f.body.startsWith(f.displayed))
  assert.ok(!f.events.some(e=>e.type==='reset'))
  assert.equal(f.stats?.retracted,0)
  assert.equal(f.final.budget.money.reserved,0)
}

test('G1-1 自由档等旁路结票，分段按序直发，首段早于主路 usage，零撤回',async()=>{
  const f = await play(rows,[stream],{setup:delay})
  intact(f,['第一段。','第二段。'])
  assert.equal(f.body,f.displayed)
  assert.equal(f.stats?.tier,'free')
  assert.equal(f.sent.guard.length,0)
  assert.ok(f.timeline.indexOf('send:body')<f.timeline.indexOf('settled:101'))
  assert.ok(f.timeline.indexOf('settled:101')<f.timeline.indexOf('answer_delta'))
  assert.ok(f.timeline.indexOf('answer_delta')<f.timeline.indexOf('body:usage'))
  assert.equal(f.final.status,'done')
  assert.equal(f.final.budget.calls,2)
})
test('G1-2 跨段引号闭合后才展示，问号、换行、代理对与花括号不造成伪闭段',async()=>{
  const f = await play([message('周末？可以😀')],[chunks('{"segments":[{"cites":["m1"],"text":"你说“周末？"}',
    ',{"cites":[],"text":"可以\\ud83d','\\ude00”。\\n{例}"}],"next":[]}')],{setup:delay})
  intact(f,['你说“周末？可以😀”。\n{例}'])
  assert.equal(f.final.status,'done')
  const broken = await play(rows,[answer('好。','你说“未完成')])
  intact(broken,['好。'])
  assert.deepEqual(broken.stats?.reasons,['invalid_quote'])
})
test('G1-3 重复根键含转义，整包拒收，已显示的合法前段不撤回且不落候选',async()=>{
  const dup = '],"next":[],"se\\u0067ments":[{"cites":[],"text":"伪造"}]}'
  for (const early of [true,false]) {
    const f = await play(rows,[early ? chunks(prefix,dup) : chunks(prefix+dup)],{setup:delay,side:side({},[note])})
    intact(f,early?['第一段。']:[])
    assert.doesNotMatch(JSON.stringify(f.events),/伪造/)
    assert.equal(f.database.operations.size,0)
    assert.equal(f.final.status,'failed')
    assert.equal(f.sent.body.length,1)
  }
})
test('G1-4 同段第二句伪引整段拦截，真引、命名、拟稿和转述仍可交付',async()=>{
  const keep = '你说“请比较”，不过我建议你写“待定”。我把它叫作“保守方案”。'
  const f = await play(rows,[answer(keep,'这句无害。你说“内容伪造”。','“已放弃”，这是你的原话。','你之前说：\n“请比较”')])
  intact(f,[keep,'你之前说：\n“请比较”'])
  assert.deepEqual(f.stats?.reasons,['invalid_quote','invalid_quote'])
  assert.doesNotMatch(JSON.stringify(f.events),/无害|伪造|已放弃/)
  for(const s of ['你说“请比较”和“来不了”。','据您所说「晚点」。','用户原话：“请 比较”。','你之前提到“请比较','你说：\n“今天就订了”。'])
    assert.ok(hasInvalidQuote(s,['请比较']),s)
  for(const s of ['我不是让你说“明天就回去”。','你明天可以发消息问客服：“夜间带宽限速吗？”','只有你以后说“同意”，才需要重新比较。'])
    assert.ok(!hasInvalidQuote(s,['请比较']),s)
  for(const s of ['你之前说过“明天就回去”。','你向客服问过：“夜间带宽限速吗？”','如果你说过“同意”，请核实。'])
    assert.ok(hasInvalidQuote(s,['请比较']),s)
})
test('G1-5 首段独立先审先发，后三段及结构化问句合审，模型与审核同时在途最多二笔',async()=>{
  const first = delta(prefix,'ask_user'), last = delta(',{"cites":[],"text":"乙"},{"cites":[],"text":"丙"},{"cites":[],"text":"丁"}],"question":"几点？"}','ask_user')
  const f = await play(rows,[{events:[first,last,bill,done]}],{
    side:side({refusals:[{topic:'不便话题',from:from('请比较')}]}), setup:delay,
  })
  intact(f,['第一段。','乙','丙','丁'])
  assert.equal(f.body,f.displayed+'\n几点？')
  assert.deepEqual(f.guards.map(g=>[g.segments.length,g.q]),[[1,null],[3,'几点？']])
  assert.ok(f.timeline.indexOf('settled:102')<f.timeline.indexOf('answer_delta'))
  assert.ok(f.timeline.indexOf('answer_delta')<f.timeline.indexOf('body:usage'))
  assert.ok(f.timeline.indexOf('settled:105')<f.timeline.lastIndexOf('answer_delta'))
  assert.equal(f.final.budget.calls,4)
  assert.equal(f.final.status,'done')
})
test('G1-6 尾批拒绝、格式错误、截断或漏票均不撤回首段，不重放不改写',async()=>{
  for(const cause of ['refusal','invalid','truncated','missing']) {
    const f = await play(rows,[stream],{side:block(),setup:delay,guard(p,n){
      const v=pass(p)
      if(n===1) return json(v)
      if(cause==='invalid') return plain('{}')
      if(cause==='refusal') { Object.assign(v.s[0],refused); return json(v) }
      return {events:[{type:'text_delta',text:JSON.stringify(v)},...(cause==='missing'?[]:[bill]),
        {type:'done',stopReason:cause==='missing'?'stop':'length'}]}
    }})
    intact(f,['第一段。'])
    assert.equal(f.body,f.displayed)
    assert.equal(f.final.status,'failed')
    assert.equal(f.sent.rewrite.length,0)
    assert.equal(f.sent.body.length,1)
    assert.equal(f.final.budget.money.pending>0,cause==='missing')
  }
})
test('G1-7 投影后转候选、停问、已答或拒谈时不再恢复原问或标准问',async()=>{
  const candidate = {op:'add_route',label:'访谈',from:from('访谈')}
  for(const s of [side({},[candidate]),block()]) {
    const f=await play([message('访谈')],[ask('有哪些选择？','g1','请核对。')],{side:s,input:{independent:false}})
    assert.equal(f.stats?.choice?.key,'routes')
    assert.equal(f.stats?.cancelledAfterProjection,true)
    assert.deepEqual([f.stats?.followed,f.stats?.afterFallback,f.stats?.standardQuestion],[false,false,false])
    assert.equal(f.body,'请核对。')
    assert.ok(f.guards.every(g=>!g.q&&!g.fq))
  }
  const f=await play(rows,[ask('有哪些选择？','g1','根据现有情况。')],{input:{independent:false},
    side:side({refusals:[{topic:'选择',from:from('请比较')}]}),guard:verdict(v=>{
      if(v.q) Object.assign(v.q,refused)
      if(v.fq) Object.assign(v.fq,refused)
    })})
  assert.equal(f.body,'根据现有情况。')
  assert.ok(!f.stats?.question)
  assert.equal(f.stats?.cancelledAfterProjection,true)
  const g=await play([message('选择如下')],[ask('哪些选择？','g1','保留。')],{input:{independent:false},
    side:side({corrections:[{subject:'路线',slot:'limit',old:'甲',new:'乙',from:from('选择如下')}]}),
    guard:verdict(v=>{ if(v.q) Object.assign(v.q,refused);if(v.fq) Object.assign(v.fq,refused) })})
  assert.equal(g.body,'保留。')
})
test('G1-8 direct 仅补答一次，无工具且带空引用，强制把关，未过审一字不发',async()=>{
  const first = tools(call('answer',{text:12}))
  for (const fail of [false,true]) {
    const f = await play(rows,[first,plain('补充。'),plain('不应派发')],{guard:verdict(v=>{if(fail) Object.assign(v.s[0],stale)})})
    assert.equal(f.sent.body.length,2)
    assert.deepEqual(f.sent.body[1].tools,[])
    assert.equal(f.sent.body[1].toolChoice,'none')
    assert.equal(f.stats?.citationMode,'unstructured_direct')
    assert.equal(f.stats?.direct,true)
    assert.deepEqual(f.guards[0].segments,[{i:0,text:'补充。',cites:[]}])
    assert.equal(f.out.source,fail?'program':'model')
    intact(f,fail?[]:['补充。'])
    // 首审被拒可改写一次。改写稿不合格时照旧不发。
    assert.equal(f.sent.rewrite.length,fail?1:0)
    assert.equal(f.final.status,fail?'failed':'done')
  }
})
test('G1-9 已发完整段后不重试，整轮超时不采用迟到片段，主路首片钟独立',async()=>{
  for(const late of [true,false]) {
    let frames = 0
    const f = await play(rows,[stream,plain('重放')],{setup(h){
      h.frame=async(lane,e)=>{
        if(lane!=='body'||e.type!=='tool_call_delta')return
        await setImmediate()
        if(++frames===(late?1:2))h.advance(late?8001:20001)
      }
    }})
    assert.equal(f.sent.body.length,1)
    intact(f,late?[]:['第一段。'])
    assert.equal(f.out.source,late?'program':'model')
    assert.ok(f.stats?.reasons.includes('timeout'))
    assert.doesNotMatch(JSON.stringify(f.events),/第二段|重放/)
  }
})
test('正文完整但单独缺回执时保留正文、追记待核，不算作内容剔除', async () => {
  const f = await play([message('请比较')], [{ events: [{ type: 'text_delta', text: '先看时间。' },
    { type: 'done', stopReason: 'stop' }] }])
  assert.equal(f.body, '先看时间。')
  assert.ok('delivery' in f.out)
  assert.equal(f.out.delivery.disposition, 'clean')
  assert.match(f.trace.join(), /missing_receipt/)
  assert.ok(f.final.budget.money.pending > 0)
})
test('D4 需审轮主路漏票、旁路漏票都封锁新调用，失败待核且绝不落提案',async()=>{
  for(const mode of ['risk','question','side']) {
    const body = mode==='question' ? ask('要选哪些？','g1','不要显示') : answer('不要显示')
    const s = mode==='risk'?block():side({},[note])
    const omit = (script:typeof body) => ({events:script.events.filter(e=>e.type!=='usage')})
    const f=await play(rows,[mode==='side'?body:omit(body)],{input:{independent:mode!=='question'},side:mode==='side'?omit(s):s})
    assert.equal(f.out.source,'program')
    assert.equal(f.final.status,'failed')
    assert.equal(f.final.budget.calls,2)
    assert.equal(f.final.budget.money.pending,mode==='side'?12000:32000)
    assert.equal(f.database.operations.size,0)
    assert.doesNotMatch(JSON.stringify(f.events),/不要显示/)
  }
})
test('旁路错误、假引、重复键或软超时携原话把关，有票照结且不推进游标',async()=>{
  for(const s of [plain('{}'),side({refusals:[{topic:'不谈',from:from('根本没说')}]}),
    plain('{"boundaries":{},"boundaries":{},"ops":[]}'),side({},[note])]) {
    const f=await play(rows,[answer('已知。')],{side:s,setup(h){
      h.frame=(lane,e)=>{if(lane==='side'&&e.type==='done'&&s.events[0].type==='text_delta'&&s.events[0].text.includes('add_note'))h.advance(1600)}
    }})
    assert.deepEqual(f.guards[0].user_turn,['请比较'])
    assert.equal(f.final.budget.money.settled,840)
    assert.equal(f.final.status,'done')
    assert.equal(f.database.operations.size,0)
    assert.deepEqual(await f.runs.chatHistory(row.scope),[])
  }
})
test('把关首段拒绝只改违规段一次，联合复验后才能发布全部正文',async()=>{
  const f=await play(rows,[answer('旧值。','可保留。')],{side:block(),
    guard:verdict((v,p,n)=>{if(n===1) Object.assign(v.s[0],stale)}),
    rewrite:json({segments:[seg('新值。')],question:null})})
  intact(f,['新值。','可保留。'])
  assert.equal(f.final.status,'done')
  assert.equal(f.sent.rewrite.length,1)
  assert.equal(f.final.budget.calls,5)
  assert.deepEqual(f.guards[1].segments.map(s=>s.text),f.deltas)
  assert.ok(f.timeline.indexOf('settled:104')<f.timeline.indexOf('answer_delta'))
  assert.deepEqual(f.stats?.replacedSegments,[{index:0,reason:'stale_value'}])
})

test('逐段复验权限，在同批前段显示后立刻撤权时不泄露后段', async () => {
  for (const guarded of [false, true]) {
    const f = await play(rows, [answer('前文。', '中段。', '尾段。')], {
      side: guarded ? block() : side(),
      setup(h) {
        h.publish = e => {
          if (e.type === 'answer_delta' && e.text === (guarded ? '中段。' : '前文。')) Object.assign(h.access, {grantVersion: 2})
        }
      },
    })
    assert.equal(f.displayed, guarded ? '前文。中段。' : '前文。')
    assert.equal(f.out.source, 'stale')
    assert.deepEqual(f.events.at(-1), { type: 'reset', reason: 'security_abort' })
    assert.equal(f.final.budget.money.reserved, 0)
    assert.equal(f.final.budget.actions, 0)
  }
})

test('G5 归因和引文跨段，先验拼接后的实际展示内容，拒绝伪引并保留真引', async () => {
  for (const guarded of [false, true]) for (const streaming of [false, true]) {
    const segments = [seg('你说：'), seg('“并不存在”。'), seg('“请比较”。')]
    const script = streaming ? chunks(JSON.stringify({segments, next: []})) : answer(...segments)
    const f = await play(rows, [script], { setup: delay, side: guarded ? block() : side() })
    intact(f, ['你说：', '“请比较”。'])
    assert.equal(f.final.status, 'done')
    assert.deepEqual(f.stats?.reasons, ['invalid_quote'])
  }
  const q = await play(rows, [ask('“未说过”吗？', undefined, '你说：')])
  assert.equal(q.body, '你说：')
  assert.deepEqual(q.stats?.reasons, ['invalid_quote'])
})

test('许可理由仅展示、审核和持久化净化后的同一份文字', async () => {
  for (const guarded of [false, true]) {
    const request = {purpose: 'search', reason: '[m1] 需要<tool_call>内部</tool_call>核对',
      search: { queries: ['来源'], platforms: ['web'] }}
    const f = await play(rows, [tools(call('request_permission', {request}))], {side: guarded ? block() : side()})
    assert.ok(f.out.source === 'model' && f.out.reply.name === 'request_permission')
    assert.equal(f.out.reply.args.reason, '需要核对')
    assert.equal(f.final.status, 'done')
    assert.doesNotMatch(JSON.stringify([f.guards, f.events, [...f.database.steps.values()]]), /内部|tool_call|\[m1\]/)
    if (guarded) assert.equal(f.guards[0].segments[0].text, '需要核对')
  }
})

test('所有结构化引文失效仅发程序提示，不记空答、不写旁路提案', async () => {
  const f = await play(rows, [answer(seg('不应发送。','m9'))], {side:side({},[note])})
  assert.equal(f.out.source, 'program')
  assert.equal(f.displayed, '')
  assert.equal(f.final.status, 'failed')
  assert.equal(f.database.operations.size, 0)
  assert.equal(f.sent.body.length, 1)
  assert.ok(![...f.database.attempts.values()].some(a => a.decision === 'body_ready'))
})

test('D4 主路漏票仅保留正常结束的免审正文，不展示半截工具前的进度或残缺包装', async () => {
  for (const stopReason of ['stop', 'tool_calls'] as const) {
    const f = await play(rows, [{events:[
      {type:'text_delta', text:'先查一下。'},
      ...(stopReason === 'stop' ? [delta('{"segments":[')] : []),
      {type:'done',stopReason},
    ]}], {side:side({},[note])})
    assert.equal(f.out.source,'program')
    assert.equal(f.displayed,'')
    assert.equal(f.final.status,'failed')
    assert.equal(f.final.budget.money.pending,32000)
    assert.equal(f.database.operations.size,0)
  }
})

test('自由档无论成败都只补审一次实际显示的正文，安全中止不向评测端发送', async () => {
  const duplicate = chunks(prefix, '],"next":[],"segments":[]}')
  const noReceipt = {events:plain('保留本段。').events.filter(e=>e.type!=='usage')}
  for (const script of [duplicate, noReceipt, stream]) {
    const audits: Payload[] = []
    const f = await play(rows,[script],{setup:delay, input:{audit(p){audits.push(p as Payload)}}})
    assert.equal(f.out.source,'model')
    assert.equal(f.final.status,script === stream ? 'done' : 'failed')
    assert.equal(f.stats?.tier,'free')
    assert.equal(f.stats?.readSteps,0)
    assert.equal(audits.length,1)
    assert.deepEqual(audits[0].segments.map(s=>s.text),f.deltas)
  }
  let count = 0
  const f = await play(rows,[answer('甲。','乙。')],{setup(h) {
    h.publish = () => Object.assign(h.access,{grantVersion:2})
  },input:{audit(){count++}}})
  assert.equal(f.out.source,'stale')
  assert.equal(count,0)
})

test('G1 已经闭合的无句号正文在超时后保留，不能提交迟到尾段或提案', async () => {
  const first = prefix.replace('第一段。','无句号')
  let n = 0
  const f = await play(rows, [chunks(first,suffix)], {side:side({},[note]), setup(h) {
    h.frame = async (lane,e) => {
      if (lane !== 'body' || e.type !== 'tool_call_delta') return
      await setImmediate()
      if (++n === 2) h.advance(20_001)
    }
  }})
  intact(f,['无句号'])
  assert.equal(f.final.status,'failed')
  assert.equal(f.database.operations.size,0)
})

test('G1 同批确认限制后撤下原问与备用问，不因模型同批给出多个结束动作重复发布', async () => {
  const input = {independent:false}
  const known = await play([message('选甲还是乙，我倾向甲，最多两周')],[ask('限制？','g1','已记下。')],{
    side:side({},[{op:'set_fact',slot:'limit',value:'最多两周',from:from('最多两周')}]),input,
  })
  assert.equal(known.stats?.choice?.key,'limit')
  assert.equal(known.stats?.cancelledAfterProjection,true)
  assert.equal(known.guards.length,0)
  assert.equal(known.body,'已记下。')
  assert.equal([...known.database.operations.values()][0].effects[0].mode,'direct')
  const end = call('answer',{segments:[seg('重复。')],next:[]})
  const f = await play(rows,[tools(end,end),plain('核对。')])
  intact(f,['核对。'])
  assert.equal(f.events.filter(e=>e.type==='reply').length,1)
  assert.equal(f.sent.body.length,2)
})
