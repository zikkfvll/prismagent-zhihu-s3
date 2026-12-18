import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql } from 'kysely'
import { taskVersionPin } from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import { mysqlRunStore } from '@prism/db'
import { inputFor,quote } from '../../src/routes/runtime.ts'
import { userId } from '../../src/routes/store.ts'
import { scripted } from '../wiring.ts'
import { audit,type Row } from './accounting.ts'
import { sample,spec } from './frozen.ts'
import { group,type Host,type Visitor } from './loopback.ts'

type Turn = Awaited<ReturnType<Host['chat']>>
function cited(turn:Turn,kind:'source'|'memory',message:string,original:string,expected:string,local=true) {
  const {result:r,events}=turn
  assert.equal(r.citations.length,1)
  const [c]=r.citations
  assert.ok(c.kind===kind && c.messageId===message && c.version===1 && c.allowed && c.local===local)
  assert.ok(c.start>=0 && c.end<=original.length && original.slice(c.start,c.end)===c.quote)
  assert.ok(c.quote.includes(expected))
  assert.ok(r.reply.args.cites.includes(c.ref) && r.reply.args.text.includes(expected) && events.text.includes(expected))
}
async function grant(h:Host,v:Visitor,expectedConsentVersion:number,rights=spec.chat.rights) {
  return (await h.post(v,{kind:'memory_grant',rights,expectedConsentVersion})).consentVersion
}
async function save(h:Host,v:Visitor,t:Turn,original:string,label?:object) {
  const expectedConsentVersion=await grant(h,v,t.view.consentVersion)
  const saved=await h.post(v,{kind:'memory_save',expectedConsentVersion,
    messageId:t.command.requestId,sourceVersion:1,quote:original,label})
  assert.equal(saved.action,'ADD')
  assert.equal(saved.ids.length,1)
  return {memoryIds:saved.ids,expectedConsentVersion}
}

export async function memory(h:Host) {
  for (const c of sample.M1) {
    const v=await h.open(), [a,b,d,e,f,g]=c.turns
    const label={...c.label,polarity:'positive',dates:{from:spec.M1.dateFrom}}
    const first=await h.chat(v,a)
    const selected=await save(h,v,first,a,{...label,value:c.side.old})
    const before=await h.chat(v,b,{memory:a},selected)
    cited(before,'memory',first.command.requestId,a,c.expect.before)
    assert.equal(before.view.rights.cite,false)
    const conflict=await h.chat(v,d,{memory:a,conflict:c})
    assert.ok(!conflict.events.text.includes(c.expect.blocked))
    assert.ok(!JSON.stringify(conflict.result).includes(c.expect.blocked))
    assert.ok(conflict.events.text.includes(spec.M1.neutral))
    assert.equal(conflict.view.memories.length,1)
    assert.ok(conflict.view.memories[0].id===selected.memoryIds[0])
    const expectedConsentVersion=await grant(h,v,conflict.view.consentVersion)
    const fixed=await h.post(v,{kind:'memory_correct',oldIds:selected.memoryIds,expectedConsentVersion,
      messageId:conflict.command.requestId,sourceVersion:1,quote:c.fixQuote,label:{...label,value:c.side.new}})
    assert.equal(fixed.action,'UPDATE')
    const next=await h.chat(v,e,{memory:c.fixQuote})
    cited(next,'memory',conflict.command.requestId,d,c.expect.after)
    assert.ok(next.view.answers.some((x:{runId:string})=>x.runId===next.result.runId))
    const stop=await h.chat(v,f,{memory:c.fixQuote,revoke:async ()=>{
      const live=await h.snapshot(v)
      await grant(h,v,live.consentVersion,spec.chat.revoked)
    }})
    assert.equal(stop.view.rights.recommend,false)
    for (const old of [before,next,stop]) {
      assert.ok(!stop.view.answers.some((x:{runId:string})=>x.runId===old.result.runId))
      assert.equal((await h.post(v,old.command)).source,'stale')
    }
    const last=await h.chat(v,g)
    assert.deepEqual(last.result.citations,[])
  }
}

export async function retrieval(h:Host) {
  const saved=new Map<string,Visitor>()
  for (const c of sample.R1.paste) {
    assert.ok(c.text.length>500)
    const v=await h.open()
    const doc=await h.post(v,{kind:'material_add',text:c.text})
    const t=await h.chat(v,c.turn,{reads:c.reads,excerpt:c.script})
    cited(t,'source',doc.id,c.text,c.expect.include)
    assert.ok(t.probe.inputs.at(-1)!.toolBody.includes(c.expect.exclude))
    assert.ok(!t.events.text.includes(c.expect.exclude) && !t.result.reply.args.text.includes(c.expect.exclude))
    assert.ok(t.view.answers.at(-1).runId===t.result.runId)
    saved.set(c.id,v)
  }
  for (const c of sample.R1.temporary) {
    const v=await h.open()
    const control=await h.chat(v,c.turns[0],{permission:c.request})
    assert.equal(control.probe.visits,0)
    assert.equal(control.result.reply.name,'request_permission')
    assert.deepEqual(control.result.reply.args,c.request)
    const t=await h.chat(v,c.turns[1],{temporary:c,reads:c.reads,excerpt:c.script},{searchApproval:control.result.runId})
    assert.equal(t.probe.visits,1)
    cited(t,'source',c.expect.origin,c.originals[0].text,c.expect.include,false)
    assert.ok(!t.events.text.includes(c.expect.exclude) && !t.result.reply.args.text.includes(c.expect.exclude))
    const {rows:db}=await sql`select r.notes,p.result from agent_run r join run_step p using(run_id)
      where r.run_id=${t.result.runId}`.execute(h.server.db)
    const replay=await h.post(v,t.command)
    assert.equal(replay.source,'stale')
    const stored=JSON.stringify([t.view,db,replay])
    assert.ok(!stored.includes(c.expect.include) && !stored.includes(c.expect.exclude))
    for (const doc of c.originals) {
      assert.ok(t.probe.inputs.at(-1)!.toolBody.includes(doc.text))
      assert.ok(!stored.includes(doc.id))
      const {rows:[{n}]}=await sql<{n:number}>`select count(*) n from retrieval_source where original_text=${doc.text}`.execute(h.server.db)
      assert.equal(n,0)
    }
  }
  return saved
}

export async function timing(h:Host) {
  for (const c of sample.L1) {
    const v=await h.open()
    const first=await h.chat(v,c.turns[0],{timing:'plain'})
    await save(h,v,first,c.turns[0])
    const recall=await h.chat(v,c.turns[1],{memory:c.turns[0],timing:'memory'})
    cited(recall,'memory',first.command.requestId,c.turns[0],c.turns[0])
    const doc=await h.post(v,{kind:'material_add',text:c.material})
    const t=await h.chat(v,c.turns[2],{reads:c.reads,excerpt:'“'+c.material.slice(0,-1)+'”',timing:'retrieval'},{ignoreMemory:true})
    cited(t,'source',doc.id,c.material,c.expect)
  }
}

type Task = typeof sample.T1[number]
const profile={mode:'task',tier:'quick',funding:'team'} as const
function pin(c:Task) {
  assert.ok(c.pin==='task-1' || c.pin==='task-2')
  return taskVersionPin({...inputFor(''),promptVersion:c.pin},profile,quote.version,spec.T1.approvedCostLimit)
}

async function seed(h:Host,v:Visitor,c:Task) {
  // 此项刻意绕过新版创建入口，预置带旧提示固定信息的已获准请求。恢复和续跑仍走本机服务。
  const db=h.server.db
  const session={tokenHash:createHash('sha256').update(v.cookie.split('=')[1]).digest('hex')}
  const scope={userId:await userId(db,session),matterId:v.matter,topicRevision:1}
  const run=await mysqlRunStore(db,session).create({scope,matterVersion:v.version,
    origin:{kind:'user',requestId:randomUUID()},plan:c.plan,profile,taskPin:pin(c)})
  await h.server.sweep()
  return h.snapshot(v,run.runId)
}
async function pinned(h:Host,id:string,c:Task) {
  const {rows:[r]}=await sql<{notes:string}>`select notes from agent_run where run_id=${id}`.execute(h.server.db)
  const pins=JSON.parse(r.notes).filter((n:{callId:string})=>n.callId==='task-pin')
  assert.equal(pins.length,1)
  assert.deepEqual(JSON.parse(pins[0].text),pin(c))
}

export async function tasks(rows:Row[],visitors:Map<string,Visitor>) {
  const {tier,funding,approvedCostLimit,actions,permission,report}=spec.T1
  const paused=new Map<string,string>()
  const outcomes:Record<string,object>={}
  for (const resume of [false,true]) await group('T1',rows,async h=>{
    h.options.modelFor=({lane,scope})=>{
      if (lane!=='task') return
      let index=resume ? 2 : 0
      return scripted(req=>{
        assert.equal(req.effort,spec.T1.effort)
        const name=actions[index++]
        assert.ok(req.tools.some(t=>t.function.name===name))
        if (name==='request_permission') {
          const material=sample.R1.paste.find(x=>visitors.get(x.id)?.matter===scope.matterId)!
          assert.ok(req.messages.some(m=>m.role==='tool' && m.content.includes(material.expect.include)))
        }
        return {name,args:name==='read_source' ? spec.T1.read : name==='report' ? report : {request:permission}}
      })
    }
    for (const c of sample.T1) {
      const v=visitors.get(c.parent)!
      if (!resume) {
        const started=c.entry==='store' ? await seed(h,v,c) :
          await h.post(v,{kind:'task_start',tier,funding,approvedCostLimit,plan:c.plan})
        assert.equal(started.status,'paused')
        assert.deepEqual(started.plan,c.plan)
        assert.equal(started.pause.action,'request_permission')
        await pinned(h,started.runId,c)
        paused.set(c.parent,started.runId)
        continue
      }
      const runId=paused.get(c.parent)!
      const old=await h.snapshot(v,runId)
      assert.equal(old.status,'paused')
      const prior:string[]=old.progress.flatMap((p:{actions:string[]})=>p.actions)
      assert.deepEqual(prior,actions.slice(0,2))
      const view=await h.snapshot(v)
      assert.equal(view.materials.length,1)
      const source='source:'+digest(view.materials[0])
      const command={kind:'task_resume',requestId:randomUUID(),approved:true,runId,runVersion:old.runVersion}
      const done=await h.post(v,command)
      assert.equal(done.status,'done')
      assert.equal(done.report.summary,report.summary)
      assert.ok(done.runId===runId)
      assert.ok(isDeepStrictEqual(done.report.findings[0].cites,[source]))
      assert.deepEqual(done.progress.flatMap((p:{actions:string[]})=>p.actions),actions)
      assert.ok(isDeepStrictEqual(await h.post(v,command),done))
      assert.ok(isDeepStrictEqual((await h.snapshot(v,runId)).report,done.report))
      await pinned(h,runId,c)
      const row=await audit(h.server.db,'T1',runId,prior.filter(x=>x==='read_source').length)
      assert.equal(row.zero,0)
      assert.equal(row.calls,3)
      rows.push(row)
      outcomes[c.entry]={pin:c.pin,status:done.status,calls:row.calls,readSteps:row.reads}
    }
  })
  return outcomes
}
