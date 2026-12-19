import { statedSlots } from '../src/gaps.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesLean, routeNamed, statedReason, statesLean, statesNoLean, reasonRoute, reported } from '../src/stance.ts'
import { answer, ask, from, json, play, side } from './chat-fixture.ts'
import { message, row } from './turn-fixture.ts'

const at = (text: string, quote = text) => ({ start:text.indexOf(quote), end:text.indexOf(quote)+quote.length })
const lean = (text: string, quote?: string) => { const s = at(text,quote); return statesLean(text,s.start,s.end) }

test('只有本人当前的明确表态才算倾向，提到选项、好处、假设、转述、疑问和否定都不算',()=>{
  for (const s of ['我更倾向甲班。','还是想去甲班，离家近。','算了，还是先不报了。','我改主意了，选乙班。','偏向乙班吧。',
    '如果只能选一个，我更愿意去甲班。','我决定去乙班，前提是能调课。','我和家人都倾向甲班。']) assert.equal(lean(s),true,s)
  for (const s of ['另一个选择是先自学，不报班。','乙班也不是不行。','乙班的好处是老师多。','如果涨价，我可能会选乙班。','我妈更喜欢乙班。',
    '同事说，更喜欢乙班。','我该选甲班吗？','我没有明显倾向。','还没决定去哪个班。','我在纠结要不要选乙班。','最近有点忙。']) assert.equal(lean(s),false,s)
  // 同一句里的表态不能借给另一分句的选项。
  const both = '我还是倾向甲班，另一个选择是先自学'
  assert.equal(lean(both,'另一个选择是先自学'),false)
  assert.equal(lean(both,'倾向甲班'),true)
  for (const [s,v] of [['我现在没有倾向',true],['现在没有明确倾向',true],['又动摇了',true],['价格这块有点犹豫',false],['我妈没想好',false]] as const)
    assert.equal(statesNoLean(s,0,s.length),v,s)
})
test('理由只归到本人点名或紧跟表态的路线，转折后、别人说的和两条都提到的不归属',()=>{
  const routes = [{ref:'r1',label:'甲班'},{ref:'r2',label:'乙班'}]
  const bind = (text: string, reason: string, stance?: string) =>
    reasonRoute(text,at(text,reason),routes,stance ? {...at(text,stance),ref:'r1'} : undefined)
  assert.equal(bind('我倾向甲班，老师熟。','老师熟','我倾向甲班'),'r1')
  assert.equal(bind('乙班的好处是便宜。','便宜'),'r2')
  assert.equal(bind('我倾向甲班。但是路太远。','路太远','我倾向甲班'),undefined)
  assert.equal(bind('我倾向甲班，乙班便宜。','乙班便宜','我倾向甲班'),undefined)
  assert.equal(bind('甲班和乙班都便宜。','便宜'),undefined)
  assert.equal(bind('我妈说甲班便宜。','便宜'),undefined)
  assert.equal(bind('便宜一点好。','便宜'),undefined)
  assert.equal(reported('我觉得甲班便宜',0,7),false)
  const text = '我倾向甲班，主要是离公司近，但不确定能不能请假。'
  assert.deepEqual(statedReason(text,at(text,'我倾向甲班')),{text:'离公司近',quote:'主要是离公司近'})
  assert.equal(statedReason('我倾向甲班，路也不远。',{start:0,end:5}),undefined)
  assert.equal(routeNamed('暂不报班',[{label:'报班'},{label:'暂不报班'}])?.label,'暂不报班')
  assert.equal(routeNamed('都行',[{label:'甲班'},{label:'乙班'}]),undefined)
})

const rows = (text: string) => [...['甲班','乙班'].map((t,i) => ({...row,id:'r-'+i,kind:'route' as const,text:t,pending:true})),message(text)]
async function ledger(text: string, ops: unknown[], corrections: never[] | object[] = []) {
  const f = await play(rows(text),[answer('先看课表。')],{input:{riskStreaming:true},side:side({corrections} as never,ops)})
  assert.equal(f.final.status,'done',JSON.stringify(f.trace))
  return (await f.runs.chatHistory(row.scope)).flatMap(x => x.ops)
}
test('旁路把另一个选项误报为改口或更正时不入账，本人改口照记',async()=>{
  const other = '另一个选择是乙班，不去甲班。'
  assert.deepEqual(await ledger(other,[{op:'set_lean',route:'r2',from:from('另一个选择是乙班')}]),[])
  assert.deepEqual(await ledger(other,[],[{subject:'倾向',old:'甲班',new:'乙班',slot:'lean',target_id:null,from:from('另一个选择是乙班')}]),[])
  const changed = await ledger('想了想，我更倾向乙班。',[{op:'set_lean',route:'r2',from:from('我更倾向乙班')}])
  assert.deepEqual(changed.map(o => [o.op,o.args.route]),[['set_lean','r-1']])
})
test('理由带错字段名、漏归属或整条漏交时，按原话补到本人表态的路线并保持待确认',async()=>{
  const text = '我更倾向乙班，因为下课早。', stance = {op:'set_lean',route:'r2',from:from('我更倾向乙班')}
  const reason = {op:'add_reason',text:'下课早',from:from('因为下课早')}
  for (const extra of [[{...reason,route:'reason_for'}],[reason],[]]) {
    const ops = await ledger(text,[stance,...extra]), found = ops.filter(o => o.op === 'add_reason')
    assert.deepEqual(found.map(o => [o.args.text,o.args.route]),[['下课早','r-1']])
    assert.deepEqual(found[0].effects.at(-1),{part:'assignment',mode:'confirm'})
  }
  const unsure = await ledger('下课早一点比较好。',[{op:'add_reason',text:'下课早',route:'reason_for',from:from('下课早一点')}])
  assert.deepEqual(unsure.map(o => o.args.route),[undefined])
})

test('旁路只在理解覆盖里标了理由时，能唯一归属才补成待确认理由，顾虑和转述不补',async()=>{
  const cov = async (text: string, quote: string, ops: unknown[] = []) => {
    const boundaries = {corrections:[],refusals:[],reopened:[],stop_asking:false}
    const f = await play(rows(text),[answer('先看课表。')],{input:{riskStreaming:true},side:json({boundaries,ops,cov:[['v',2,'m1',quote,'理由']]})})
    return (await f.runs.chatHistory(row.scope)).flatMap(x => x.ops).filter(o => o.op === 'add_reason').map(o => [o.args.text,o.args.route])
  }
  assert.deepEqual(await cov('乙班也不错，晚上有人答疑。','晚上有人答疑'),[['晚上有人答疑','r-1']])
  assert.deepEqual(await cov('我更倾向甲班，老师很耐心。','我更倾向甲班，老师很耐心',[{op:'set_lean',route:'r1',from:from('我更倾向甲班')}]),[['老师很耐心','r-0']])
  for (const [text,quote] of [['乙班我担心太累。','担心太累'],['我妈说乙班便宜。','乙班便宜'],['老师很耐心。','老师很耐心'],['甲班乙班都近。','都近']])
    assert.deepEqual(await cov(text,quote),[],text)
})

test('不能从引号、条件、过去的想法或他人主语中截出本人表态，局部犹豫也不清除倾向', async () => {
  for (const [s,q] of [
    ['我妈自己更想选乙班。','更想选乙班'],['老师说：“我更愿意选乙班。”','我更愿意选乙班'],
    ['父亲说，我更倾向乙班。','我更倾向乙班'],['如果有奖学金，我更倾向乙班。','我更倾向乙班'],
    ['我之前倾向乙班，现在还没想好。','倾向乙班'],['我没有说我更想选乙班。','我更想选乙班'],
    ['要是只能明天请假，我会选乙班。','我会选乙班'],['我倾向甲班，乙班老师好。','乙班老师好'],
  ]) assert.deepEqual(await ledger(s,[{op:'set_lean',route:'r2',from:from(q)}]),[],s)
  for (const s of ['两边都有好处','乙班的学费我还没想好怎么筹','我妈自己没有倾向','如果换了老师，我还没想好','两边都很忙'])
    assert.deepEqual(await ledger(s,[{op:'mark',slot:'lean',status:'unsure',from:from(s)}]),[],s)
})

test('表态和路线代号必须一致，转述结束后允许本人明确改口',async()=>{
  const text = '他偏好乙班，我自己更倾向甲班，因为老师熟悉。'
  const candidate = {op:'set_lean',from:from('我自己更倾向甲班')}
  assert.deepEqual(await ledger(text,[{...candidate,route:'r2'}]),[])
  assert.deepEqual((await ledger(text,[{...candidate,route:'r1'}])).map(o=>[o.op,o.args.route]),
    [['set_lean','r-0'],['add_reason','r-0']])
  assert.deepEqual(await ledger('我倾向乙班。',[],[{subject:'倾向',old:'乙班',new:'甲班',slot:'lean',from:from('我倾向乙班')}]),[])
  assert.equal(routeNamed('报',[{label:'报班'},{label:'不报班'}]),undefined)
  assert.equal(routeNamed('不报班',[{label:'报班'}]),undefined)
  assert.equal(routeNamed('甲班还是乙班',[{label:'甲班'},{label:'乙班'}]),undefined)
})

test('答非所问、转述、顾虑和错误代号都不能借上一问补上理由归属',async()=>{
  for (const [text,quote,route,expected] of [
    ['家离学校很近。','家离学校很近','reason_for','r-0'],
    ['乙班离学校近。','乙班离学校近','reason_for',undefined],
    ['同事说甲班很便宜。','甲班很便宜','r1',undefined],
    ['甲班我担心跟不上。','担心跟不上','r1',undefined],
    ['甲班与乙班都很方便。','都很方便','r1',undefined],
    ['乙班的优点是有晚课。','有晚课','r1',undefined],
  ] as const) {
    const bot={...row,id:'bot',kind:'message' as const,role:'assistant' as const,text:'选甲班有什么好处？',askedKey:'reason:r-0'}
    const f=await play([...rows(text).slice(0,-1),bot,message(text)],[answer('先看课表。')],{input:{riskStreaming:true},
      side:side({},[{op:'add_reason',text:quote,from:from(quote,'m2'),route}])})
    const [entry]=await f.runs.chatHistory(row.scope)
    assert.deepEqual(entry.ops.map(o=>o.args.route),[expected],text)
    assert.equal(entry.ops[0].effects.at(-1)?.mode,'confirm',text)
  }
})

test('未通过唯一定位的表态不能派生理由，不能挪用另一句的原因',async()=>{
  for (const text of ['我倾向甲班，我倾向甲班，因为老师很耐心。','我倾向乙班，因为老师很耐心。']) {
    assert.deepEqual(await ledger(text,[{op:'set_lean',route:'r1',from:from('我倾向甲班')}]),[])
  }
  const other = await ledger('我倾向甲班。不过乙班也不错，因为老师很耐心。',[{op:'set_lean',route:'r1',from:from('我倾向甲班')}])
  assert.deepEqual(other.map(o=>o.op),['set_lean'])
})

test('“主要是”不是假设，条件、转述和不同路线则不能补录',async()=>{
  const op={op:'set_lean',route:'r1',from:from('我更倾向甲班')}
  for (const [tail,count] of [['主要是因为周末有空',1],['因为朋友劝我选乙班',0],['主要是担心太累',0],['要是方便我会再来',0]] as const) {
    const result = await ledger('我更倾向甲班，'+tail+'。',[op])
    assert.equal(result.filter(o=>o.op==='add_reason').length,count,tail)
  }
})

test('理由先于表态时可凭明确因果归属，单问好处和第三人未定不会关闭倾向问题',async()=>{
  const text='因为作息更合适，所以我更愿意选乙班。'
  const result=await ledger(text,[{op:'set_lean',route:'r2',from:from('我更愿意选乙班')},
    {op:'add_reason',text:'作息更合适',from:from('因为作息更合适')}])
  assert.deepEqual(result.map(x=>[x.op,x.args.route]),[['set_lean','r-1'],['add_reason','r-1']])
  for(const s of ['我爸没有倾向。','我更想知道乙班的费用。','选乙班的好处是作息灵活。','假设我更倾向乙班。'])
    assert.ok(!statedSlots([message(s)]).includes('lean'),s)
  for(const s of ['我不想说倾向。','我更愿意选乙班。','我没有明显倾向。'])
    assert.ok(statedSlots([message(s)]).includes('lean'),s)
})

test('明确说在考虑两条路线、旁路只给决策引文时补待确认选项，转述和模糊引文不补',async()=>{
  const ask = '在考虑留校任教还是去企业研发'
  const boundaries={corrections:[],refusals:[],reopened:[],stop_asking:false}
  for(const [text,quote,expected] of [
    ['我明年毕业，'+ask+'。',ask,['留校任教','去企业研发']],
    ['我'+ask+'。',ask,['留校任教','去企业研发']],
    ['朋友说，'+ask+'。',ask,[]],
    ['我妈今年退休，'+ask+'。',ask,[]],
    ['我'+ask+'。','考虑留校任教',[]],
    ['我'+ask+'，'+ask+'。',ask,[]],
  ] as const) {
    const f=await play([message(text)],[answer('先看岗位。')],{input:{riskStreaming:true},
      side:json({boundaries,ops:[],cov:[['p',2,'m1',quote,'就业选择']]})})
    const ops=(await f.runs.chatHistory(row.scope)).flatMap(x=>x.ops)
    assert.deepEqual(ops.map(o=>o.args.label),expected,text)
    assert.ok(ops.every(o=>o.op==='add_route' && o.effects[0].mode==='confirm' && o.source?.quote.includes(String(o.args.label))))
  }
})

test('新增选项的引导语须紧贴本人的唯一引文，不能借转述、别句或其他路线的文字',async()=>{
  const label='周末自学', extra={op:'add_route',label,from:from(label)}
  for(const [text,n] of [['另一个选择是周末自学。',1],['我妈说，另一个选择是周末自学。',0],
    ['另一个选择是换班。我朋友周末自学。',0],['另一个选择是周末自学，周末自学比较累。',0]] as const) {
    const ops=await ledger(text,[extra,{op:'set_lean',route:'r2',from:from(label)}])
    assert.deepEqual(ops.map(o=>o.op),n?['add_route']:[],text)
  }
})

test('主回答把同一问题写进正文和提问栏时，违规段必须改写并复审，用户只收到一次问题',async()=>{
  const q='你最看重哪一项？'
  const f=await play([message('我在两个项目间犹豫。')],[ask(q,'g1','先看最在意的一条。',q)],{
    input:{riskStreaming:true,independent:false},
    rewrite:json({segments:[{text:'可以按重要性排个序。',cites:[]}],question:null})})
  assert.equal(f.final.status,'done')
  assert.equal(f.sent.rewrite.length,1)
  assert.equal(f.guards.length,2)
  assert.ok(f.guards[1].segments.some(s=>s.text==='可以按重要性排个序。'))
  assert.equal(f.body.split(q).length,2)
})

test('理由用简称时须有代号和唯一同向主语，含疑虑、两条路线共用简称时不分配',()=>{
  const routes=[{ref:'r1',label:'坐直达快车'},{ref:'r2',label:'乘坐慢车'}]
  for(const [s,r,expect] of [
    ['慢车可以省钱。','r2','r2'],['慢车可以省钱。','r1',undefined],['慢车可以省钱。',undefined,undefined],
    ['慢车能不能赶上我没底。','r2',undefined],['乘坐慢车能不能准点。','r2',undefined],
    ['乘坐慢车到底行不行，我没把握。','r2',undefined]
  ] as const) assert.equal(reasonRoute(s,at(s),routes,undefined,r),expect,s)
  const text='慢车能多看风景。'
  assert.equal(reasonRoute(text,at(text),[...routes,{ref:'r3',label:'夜班慢车'}],undefined,'r2'),undefined)
})

test('省略代词时须有同一动作与方向，来去不同、目的地不唯一均不改倾向',()=>{
  const text='我更倾向送过去。'
  const routes=[{ref:'r1',label:'送他去学校'},{ref:'r2',label:'送他来公司'}]
  assert.ok(matchesLean(text,at(text),routes,'r1'))
  assert.ok(!matchesLean(text,at(text),routes,'r2'))
  assert.ok(!matchesLean(text,at(text),[...routes,{ref:'r3',label:'送他去车站'}],'r1'))
  assert.ok(!matchesLean(text,at(text),[{ref:'r1',label:'带他去学校'}],'r1'))
})

test('理由内容长于引文时只接受能覆盖原引文的连续原话，拼接或臆造的内容不分配',async()=>{
  const text='甲班的好处是下课早，可以回家做饭。'
  for(const value of ['下课早，可以回家做饭','下课早还包饭','可以回家做饭']) {
    const [r]=await ledger(text,[{op:'add_reason',text:value,route:'r1',from:from('下课早')}])
    if(value==='下课早，可以回家做饭') {
      assert.equal(r.args.route,'r-0')
      assert.equal(r.source?.quote,value)
    } else assert.equal(r.args.route,undefined)
    assert.equal(r.effects.at(-1)?.mode,'confirm')
  }
})

test('上一问只补省略的主语，不能覆盖本轮明确点名的路线简称',async()=>{
  const bot={...row,id:'bot',kind:'message' as const,role:'assistant' as const,text:'坐大巴有什么好处？',askedKey:'reason:r-0'}
  for (const [text,third,proposed,expected] of [
    ['高铁的理由是时间短。','夜间轮渡',undefined,'r-1'],
    ['高铁的理由是时间短。','夜间高铁',undefined,undefined],
    ['高铁的理由是时间短。','夜间轮渡','r1',undefined],
    ['飞机的优势是时间短。','夜间轮渡',undefined,undefined],
    ['时间短。','夜间轮渡',undefined,'r-0'],
  ] as const) {
    const routes=['坐长途大巴','乘坐高铁',third].map((text,i)=>({...row,id:'r-'+i,kind:'route' as const,text,pending:true}))
    const f=await play([...routes,bot,message(text)],[answer('先核对班次。')],{input:{riskStreaming:true},
      side:side({},[{op:'add_reason',text:'时间短',from:from('时间短','m2'),...(proposed && {route:proposed})}])})
    const [entry]=await f.runs.chatHistory(row.scope)
    assert.deepEqual(entry.ops.map(o=>o.args.route),[expected],text)
    assert.equal(entry.ops[0].effects.at(-1)?.mode,'confirm')
  }
})

test('表态引文包含句末标点时同句理由仍然归属，下一句不能借用表态',async()=>{
  for(const [text,expected] of [['我倾向乙班，因为下课早。','r-1'],['我倾向乙班。下课早。',undefined]] as const) {
    const ops=await ledger(text,[{op:'set_lean',route:'r2',from:from(text)},
      {op:'add_reason',text:'下课早',route:'r2',from:from('下课早')}])
    assert.deepEqual(ops.map(o=>[o.op,o.args.route]),[['set_lean','r-1'],['add_reason',expected]])
    assert.equal(ops[1].effects.at(-1)?.mode,'confirm')
  }
})
