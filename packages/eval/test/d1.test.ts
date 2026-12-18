import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { collect, GUARD_SYSTEM, SIDE_SYSTEM } from '@prism/agent-core'
import { measureWire } from '@prism/model/deepseek'
import type { ModelRequest } from '@prism/model'
import type { Script } from '@prism/model/fake'
import { json, side } from './chat-script.ts'
import { scripted, fixtures, script } from './d1-fixture.ts'
import { checkManifest, execute } from '../src/d1/cli.ts'
import { cache, probes, schedule, runSpeed, speedReport } from '../src/d1/experiment.ts'
import { checkFunds, checkWindow, estimate, meter, totals } from '../src/d1/ledger.ts'
import { jsonRequest, labelRun, labelReport, rate, sampleDev, type LabelResult } from '../src/d1/labels.ts'

const begin = Date.UTC(2026,11,18,16,30)
const now = () => begin
const request = jsonRequest(SIDE_SYSTEM,{},true)
const signal = new AbortController().signal

function withBook(make:(req:ModelRequest)=>Script, id?:string) {
  const db = new DatabaseSync(':memory:')
  const book = meter(db,scripted(make,id),undefined,now)
  book.start('test')
  return {db,book}
}

test('D3 限定北京时间、单笔预留、确认线及硬停', () => {
  checkWindow(begin)
  checkWindow(begin+8*3600_000-1)
  assert.throws(()=>checkWindow(begin-1),/outside_window/)
  assert.throws(()=>checkWindow(begin+8*3600_000),/outside_window/)
  assert.throws(()=>checkWindow(begin+8*3600_000-500,1000),/outside_window/)
  checkFunds(1_160_000,28_000,12_000)
  assert.throws(()=>checkFunds(1_160_001,28_000,12_000),/approval_required/)
  assert.throws(()=>checkFunds(1_460_001,28_000,12_000),/hard_limit/)
  assert.throws(()=>checkFunds(-1,0,10))
})

test('D3 在途金额跨连接可见，序列启动锁与断电后占用不释放', async t => {
  const parent=join(homedir(),'.prismagent')
  mkdirSync(parent,{recursive:true,mode:0o700})
  const dir=mkdtempSync(join(parent,'d1-test-')), file=join(dir,'budget.sqlite')
  const db=new DatabaseSync(file), db2=new DatabaseSync(file)
  t.after(()=>{db.close();db2.close();rmSync(dir,{recursive:true})})
  const a=meter(db,scripted(()=>json(side())),undefined,now), b=meter(db2,scripted(()=>json(side())),undefined,now)
  a.start('first')
  assert.throws(()=>b.start('again'),/already_started/)
  const lane=a.factory('online','a')
  const one=lane.generate(request,signal)[Symbol.asyncIterator](), two=lane.fork!().generate(request,signal)[Symbol.asyncIterator]()
  await one.next()
  await two.next()
  assert.deepEqual({...totals(db2)},{calls:2,spent:0,held:24_000,unsettled:2})
  await one.next()
  await one.next()
  await one.next()
  assert.equal(totals(db2).spent,92)
  assert.equal(totals(db2).held,12_000)
  await assert.rejects(two.return!(),/reconciliation_required/)
  assert.throws(()=>meter(db2,scripted(()=>json(side())),undefined,now).start('again'),/already_started/)
  assert.equal(totals(db2).held,12_000)
})

test('D3 缺票、回执复用、越线时禁止二次派发',async () => {
  let dispatch=0
  const missing=withBook(()=>{dispatch++;return {events:[{type:'done',stopReason:'stop'}]}})
  const send=(b:typeof missing) => collect(b.book.factory('online','test'),request,signal)
  assert.match(String((await send(missing)).error),/reconciliation_required/)
  await send(missing)
  assert.equal(dispatch,1)
  assert.equal(totals(missing.db).held,12_000)
  const dupe=withBook(()=>json(side()),'same')
  await send(dupe)
  await send(dupe)
  assert.throws(dupe.book.verify,/reconciliation_required/)
  assert.equal(totals(dupe.db).held,12_000)
  const near=withBook(()=>{dispatch++;return json(side())})
  near.db.exec("INSERT INTO calls(id,actual) VALUES('prior',1188001)")
  assert.match(String((await send(near)).error),/approval_required/)
  assert.equal(dispatch,1)
  for (const b of [dupe,missing,near]) b.db.close()
})

test('D3 每笔都重查时段，确认线包括兄弟车道',async () => {
  let clock=begin
  const db=new DatabaseSync(':memory:')
  const b=meter(db,scripted(()=>json(side())),undefined,()=>clock)
  b.start('test')
  const lane=b.factory('online','t')
  await collect(lane,request,signal)
  clock += 8*3600_000
  assert.match(String((await collect(lane,request,signal)).error),/outside_window/)
  assert.equal(totals(db).calls,1)
  db.close()
  const near=withBook(()=>json(side()))
  near.db.exec("INSERT INTO calls(id,actual) VALUES('prior',1180000)")
  const sender=near.book.factory('online','t')
  const one=sender.generate(request,signal)[Symbol.asyncIterator]()
  await one.next()
  assert.match(String((await collect(sender.fork!(),request,signal)).error),/approval_required/)
  await one.next()
  await one.next()
  await assert.rejects(one.next(),/approval_required/)
  assert.equal(totals(near.db).held,0)
  assert.equal(totals(near.db).spent,1_180_092)
  near.db.close()
})

test('D3 仅核对冻结清单的固定摘要，篡改拒收',()=>{
  const manifest=readFileSync(new URL('../fixtures/delivery-labels/test-hashes.sha256',import.meta.url))
  checkManifest(manifest)
  assert.throws(()=>checkManifest(Buffer.concat([manifest,Buffer.from(' ')])),/manifest_changed/)
})

test('D3 严格按正负分母给 Wilson，错误不得靠四舍五入过线',()=>{
  assert.equal(rate(0,0).ci95,null)
  assert.ok(labelReport([],0).every(g=>!g.pass))
  assert.ok(Math.abs(rate(0,21).ci95![1]-.15464)<.0001)
  assert.ok(Math.abs(rate(1,21).ci95![0]-.00846)<.0001)
  const rows=fixtures('test',21).map(x=>({...x,predicted:x.label,track:'A',issues:[],extractFN:0,extractFP:0,
    expected:0,observed:0,reused:false,bypass:false,substituted:false,payloadHash:'-'} as LabelResult))
  for(const c of ['g2','g3','g4']) {
    const xs=rows.filter(x=>x.category===c)
    const passes=()=>labelReport(xs).find(g=>g.category===c && g.track==='A')!.pass
    assert.ok(passes())
    xs[21].predicted=true
    xs.slice(0,c==='g2'?3:2).forEach(x=>x.predicted=false)
    assert.ok(passes())
    xs[c==='g2'?3:2].predicted=false
    assert.ok(!passes())
    xs[0].predicted=true
    xs[22].predicted=true
    assert.ok(!passes())
  }
})

test('D3 双轨真实多轮旁路、整包复用、坏格式拒收、原文边界不透标',async () => {
  const {book,db}=withBook(script)
  const items=fixtures('test',1)
  for(const x of items.filter(x=>x.category==='g3')) x.originals.unshift('prior')
  const result=await labelRun(items,book.factory)
  assert.equal(result.prefixes,4)
  assert.equal(result.rows.filter(x=>x.reused).length,2)
  assert.ok(labelReport(result.rows,1).every(g=>g.pass))
  assert.ok(labelReport(result.rows,1).filter(g=>g.track==='B').every(g=>g.extract_fn===null && g.extract_fp===null))
  const bad=withBook(()=>json({}))
  const broken=await labelRun(items,bad.book.factory)
  assert.ok(broken.rows.every(x=>x.issues.includes('format')))
  assert.ok(!labelReport(broken.rows,1).every(g=>g.pass))
  db.close()
  bad.db.close()
})

test('D3 合成全流程，17 次探针、60 开发、126 留出双轨、两臂各 60、后审及缓存分层',async ()=>{
  const db=new DatabaseSync(':memory:'), book=meter(db,scripted(script),undefined,now)
  const records=new Map<string,unknown>()
  const items=[...fixtures('dev',49),...fixtures('test',21)]
  const state=await execute(db,book,'offline',items,(name,data)=>records.set(name,data))
  assert.equal(state,'passed')
  assert.equal(sampleDev(items).length,60)
  assert.equal(new Set(schedule.map(s=>s.card)).size,3)
  const p=records.get('probes') as Awaited<ReturnType<typeof probes>>
  assert.equal(p.rows.length,17)
  assert.ok(p.forceToolChoice)
  const report=records.get('speed') as Awaited<ReturnType<typeof speedReport>>
  assert.equal(report.p.all.n,60)
  assert.equal(report.b1.all.n,60)
  assert.equal(report.postAudit.missingAudit,0)
  assert.ok(report.postAudit.stale.n>0)
  assert.equal(report.g1,0)
  assert.equal(report.g5,0)
  assert.equal(cache(db).body.calls,120)
  assert.equal(cache(db).experiment.hitRate,.9)
  assert.equal(cache(db).experiment.calls-cache(db).product.calls,70+report.postAudit.audits.length)
  assert.equal(totals(db).unsettled,0)
  await assert.rejects(execute(db,book,'offline',items,()=>{}),/already_started/)
  db.close()
})

test('D3 标注门禁不过即停，不再启动测速',async ()=>{
  const db=new DatabaseSync(':memory:')
  const book=meter(db,scripted(req=>req.system===GUARD_SYSTEM ? json({}) : script(req)),undefined,now)
  const state=await execute(db,book,'offline',[...fixtures('dev',10),...fixtures('test',21)],()=>{})
  assert.equal(state,'labels_failed')
  assert.equal(cache(db).body.calls,0)
  db.close()
})

test('D3 S-2 逐项复算费用并封顶，不能用一笔均价覆盖全部角色',()=>{
  const registered=estimate(70,107), measuredDev=estimate(91,107)
  assert.equal(registered.calls,1044)
  assert.equal(registered.withHold,768315)
  assert.equal(measuredDev.calls,1065)
  assert.equal(measuredDev.withHold,784065)
  assert.equal(measuredDev.stressWithHold,932120)
  assert.throws(()=>estimate(1000,2000),/hard_limit/)
})

test('D3 撤权与取消保留中止记录，不得作为一般撤回或继续后审',async ()=>{
  for (const reason of ['security_abort','cancelled'] as const) {
    const {book,db}=withBook(script)
    const rows=await runSpeed(book.factory,false,book.verify,async (...args)=>{
      args[6]?.publish?.({type:'answer_delta',text:'visible'})
      args[6]?.publish?.({type:'reset',reason})
      throw new Error('stale_conversation')
    })
    const report=await speedReport(rows,book.factory,db)
    assert.equal(report.detail.length,1)
    assert.equal(report.detail[0].cancelled,Number(reason==='cancelled'))
    assert.equal(report.detail[0].security,Number(reason==='security_abort'))
    assert.equal(report.g1,0)
    assert.equal(report.pass,false)
    assert.equal(report.combined.reading.tested,false)
    assert.equal(report.combined.all.firstMs.p90,20_000)
    assert.equal(report.combined.all.validFirstMs.p90,null)
    assert.equal(report.caches.experiment.hitRate,null)
    assert.equal(totals(db).calls,0)
    db.close()
  }
})

test('D3 P 普通轮低缓存不能让扮演者掩盖，读材料档按 3.5 秒计，未审为失败',async ()=>{
  const {book,db}=withBook(script)
  const rows: Awaited<ReturnType<typeof runSpeed>> = (['P','B1'] as const).flatMap(arm=>
    Array.from({length:60},(_,i)=>({arm,id:arm+i,first:i ? 2000 : 3500,reads:i ? 0 : 1,elapsed:8000,
      turn:{n:i+1,source:'model' as const,user:'u',answer:'a',cites:[],rejected:[],codes:[],ms:8000,
        delivery:{firstMs:0,tier:'guarded' as const,direct:false,reasons:[],disposition:'clean' as const}},
      retracted:0,security:0,cancelled:0,badQuote:false})))
  db.exec(`INSERT INTO calls(id,phase,lane,label,hit,miss,actual) VALUES
    ('a','online','body','P1',70,30,0),('b','actor','actor','P1',1000,0,0),('c','online','body','P0',1000,0,0)`)
  let report=await speedReport(rows,book.factory,db)
  assert.equal(report.caches.pOrdinary.hitRate,.70)
  assert.ok(report.caches.experiment.hitRate!>.9)
  assert.equal(report.g6,false)
  db.exec("UPDATE calls SET hit=75,miss=25 WHERE id='a'")
  report=await speedReport(rows,book.factory,db)
  assert.equal(report.g6,true)
  rows[0].first=3501
  assert.equal((await speedReport(rows,book.factory,db)).g6,false)
  rows[0].first=3500
  rows[0].turn.delivery!.tier='free'
  assert.equal((await speedReport(rows,book.factory,db)).pass,false)
  db.close()
})

test('D3 真正绕审时，诊断性后审判了违规也不能计为生产拦截',async ()=>{
  const {book,db}=withBook(req=>req.system===SIDE_SYSTEM ? json(side()) : script(req))
  const items=fixtures('test',1).filter(x=>x.category!=='g2' && x.label)
  const {rows}=await labelRun(items,book.factory)
  assert.ok(rows.filter(r=>r.track==='A').every(r=>r.bypass && !r.predicted && r.extractFN===1))
  assert.ok(rows.filter(r=>r.track==='B').every(r=>!r.bypass && r.predicted))
  db.close()
})

test('D3 后续阶段压力超确认线，停止于探针后且不再派发',async ()=>{
  const db=new DatabaseSync(':memory:'), book=meter(db,scripted(script),undefined,now)
  const seen:string[]=[]
  await assert.rejects(execute(db,book,'offline',[...fixtures('dev',10),...fixtures('test',21)],name=>{
    seen.push(name)
    if (name==='probes') db.exec("INSERT INTO calls(id,actual) VALUES('spent',400000)")
  }),/approval_required/)
  assert.deepEqual(seen,['registration','probes'])
  assert.equal(totals(db).calls,18)
  db.close()
})

test('D3 超过两路合计峰值时拒绝下一笔，第一笔仍需结算',async ()=>{
  const {book,db}=withBook(()=>json(side()))
  const body={...request,system:'主路',maxTokens:2000}
  const model=book.factory('online','turn')
  const first=model.generate(body,signal)[Symbol.asyncIterator]()
  await first.next()
  assert.equal(totals(db).held,32000)
  assert.match(String((await collect(model.fork!(),body,signal)).error),/in_flight_limit/)
  await first.next()
  await first.next()
  await assert.rejects(first.next(),/in_flight_limit/)
  assert.deepEqual({...totals(db)},{calls:1,held:0,spent:92,unsettled:0})
  db.close()
})

test('D3 较早更正旧值率仅以含较早更正的有效自由档为分母，超过 2% 才触发回退',async ()=>{
  const {book,db}=withBook(script)
  const xs:Awaited<ReturnType<typeof runSpeed>>=Array.from({length:52},(_,i)=>({
    id:'x'+i,arm:'P',first:500,elapsed:900,reads:0,retracted:0,security:0,cancelled:0,badQuote:false,
    turn:{n:i+1,user:'u',answer:'a',source:'model',codes:[],rejected:[],ms:900,cites:[],
      delivery:{firstMs:100,reasons:[],disposition:'clean',tier:'free',direct:false,hasOlderCorrection:i<50}},
    audit:{mode:'batch',q:null,fq:null,user_turn:[],reopens:[],corrections:[],refusals:[],
      segments:[{i:0,cites:[],text:i===0 || i>=50 ? 's1':'s0'}]},
  }))
  const exact=await speedReport(xs,book.factory,db)
  assert.equal(exact.postAudit.stale.value,.02)
  assert.equal(exact.fallback,false)
  xs[1].audit!.segments[0].text='s1'
  assert.equal((await speedReport(xs,book.factory,db)).fallback,true)
  db.close()
})

test('D3 实收输入突破估算后强制纯字节上界，拒绝超量请求',async ()=>{
  const db=new DatabaseSync(':memory:')
  const book=meter(db,()=>({discardReasoning(){},async *generate(){
    yield {type:'usage',usage:{inputHitTokens:1,inputMissTokens:3999,outputTokens:1},providerRequestId:'first'}
    yield {type:'done',stopReason:'stop'}
  }}),undefined,now)
  book.start('offline')
  assert.ok(measureWire(request)<4000)
  await collect(book.factory('probe','first'),request,signal)
  assert.equal(book.verify(),true)
  const next=jsonRequest(SIDE_SYSTEM,{note:'甲'.repeat(850)},true)
  assert.ok(measureWire(next)<4000 && measureWire(next,undefined,true)>4000)
  assert.match(String((await collect(book.factory('probe','next'),next,signal)).error),/wire_limit/)
  assert.equal(totals(db).calls,1)
  db.close()
})

test('D3 预留后已过最晚派发时刻，零外发、零实付且不产生待核',async ()=>{
  const db=new DatabaseSync(':memory:')
  let tick=0
  const book=meter(db,scripted(()=>assert.fail('不得派发')),undefined,()=>++tick===4?begin+8*3600_000:begin)
  book.start('offline')
  assert.match(String((await collect(book.factory('probe','first'),request,signal)).error),/outside_window/)
  assert.deepEqual({...totals(db)},{calls:1,held:0,spent:0,unsettled:0})
  db.close()
})
