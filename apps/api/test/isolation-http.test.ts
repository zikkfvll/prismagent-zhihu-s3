import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { sql } from 'kysely'
import { hash } from '../src/isolation/access.ts'
import { withMaterials } from '../src/adapters/materials.ts'
import { startApi } from '../src/start.ts'
import type { ApiOptions } from '../src/routes/types.ts'
import { base, command, enter, http, pathFor, stream, task } from '../testing/beta-http.ts'
import { invite, isolated, origin } from '../testing/isolation.ts'
import { plan } from '../testing/pressure.ts'
import { seededUnderstandingModel } from '../testing/decisions.ts'
import { linkedDecisions, scenes } from '../testing/linked-decisions.ts'

const [first,second] = plan.erase.messages
function latch() {
  let resolve!: () => void
  const promise = new Promise<void>(r=>{resolve=r})
  return {promise,resolve}
}
const ip = () => '2001:db8::'+randomBytes(2).toString('hex')+':'+randomBytes(2).toString('hex')
async function fixture(t: TestContext, options: ApiOptions = {}) {
  const core = await isolated(t)
  const {env,tokens} = core
  const flags = {
    FEATURE_MEMORY_CHAT:'true',FEATURE_RETRIEVAL_CHAT:'true',FEATURE_TASK_MODE:'true',FEATURE_DECISIONS:'true',
  }
  const server = await startApi({...env,...flags},0,options)
  t.after(server.close)
  const host = server.origin, matter = randomUUID()
  const owner = await enter(host,tokens[0],ip())
  const root = pathFor(matter)
  const get = (suffix='') => http(host,root+suffix,owner)
  const post = (body:unknown,suffix='/commands') => http(host,root+suffix,{...owner,body})
  async function send(body:unknown) {
    const result = await post(body)
    assert.equal(result.status,200,result.body?.error)
    return result.body
  }
  return {...core,matter,server,host,owner,root,get,post,send,flags}
}

test('公开入口无需邀请，每位访客独立，暂停和切回受限模式后不能继续写入',async t=>{
  const {host,control,owner,tokens} = await fixture(t)
  const path = base+'/session', address=ip()
  const settings = {stage:'public' as const,invites:[hash(tokens[0])],operators:[]}
  const start = () => http(host,path,{method:'POST',ip:address})
  assert.equal((await start()).status,403)
  control(settings)
  assert.equal((await http(host,base+'/access')).body.mode,'open')
  assert.equal((await http(host,base+'/matters')).status,401)
  assert.equal((await http(host,path,{method:'POST',headers:{Origin:'https://example.test'}})).status,403)
  assert.equal((await http(host,path,{token:tokens[1]})).status,400)
  assert.equal((await http(host,base+'/access',owner)).body.mode,'open')
  const [one,two]=await Promise.all([start(),start()])
  const guests=[one,two].map(res=>{
    assert.equal(res.status,204)
    const value=res.headers['set-cookie']?.[0] ?? ''
    assert.match(value,/^__Host-prism_beta=.*; Path=\/; Secure; HttpOnly; SameSite=Strict/)
    return {ip:address,cookie:value.split(';')[0]}
  })
  const [a,b]=guests
  assert.ok(a.cookie!==b.cookie)
  assert.equal((await http(host,path,{...a,method:'POST'})).headers['set-cookie'],undefined)
  const matter=randomUUID(), root=pathFor(matter)
  const chat=()=>http(host,root+'/commands',{...a,body:command('chat',0,{text:first})})
  assert.equal((await chat()).status,200)
  assert.equal((await http(host,root,a)).status,200)
  assert.equal((await http(host,root,b)).status,404)
  assert.equal((await http(host,base+'/internal/traces?matterId='+matter,a)).status,403)
  control({...settings,enabled:false})
  assert.equal((await start()).status,503)
  assert.equal((await http(host,base+'/access')).body.mode,'paused')
  assert.equal((await http(host,base+'/access',a)).body.mode,'readonly')
  assert.equal((await http(host,root,a)).status,200)
  assert.notEqual((await chat()).status,200)
  control()
  assert.equal((await http(host,root,a)).status,403)
  control({stage:'public',invites:[],operators:[]})
  assert.equal((await http(host,base+'/access',owner)).status,403)
  assert.equal((await http(host,root,a)).status,200)
})

test('isolated HTTP requires a trusted origin, one invitation and a host-only cookie, including repeated visits',async t=>{
  const {tokens,control,host,owner,env,root} = await fixture(t)
  const session = base+'/session'
  const token = tokens[1], source = ip()
  assert.equal((await http(host,'/api/session',{method:'POST'})).status,404)
  assert.equal((await http(host,root,{cookie:'prism_guest='+invite()})).status,401)
  assert.equal((await http(host,root,{cookie:owner.cookie+'; '+owner.cookie})).status,401)
  assert.equal((await http(host,session,{token:invite()})).status,403)
  assert.equal((await http(host,session,{token,headers:{Origin:'https://example.test'}})).status,403)
  assert.equal((await http(host,session,{token,headers:{Host:'example.test'}})).status,403)
  assert.equal((await http(host,session,{token,headers:{'X-Forwarded-For':'192.0.2.1, 192.0.2.2'}})).status,403)
  const invited = await http(host,base+'/access')
  assert.equal(invited.body.mode,'invite')
  assert.deepEqual(invited.body.features,{memory:true,retrieval:true,taskMode:true,webSearch:false,decisions:true})
  const response = await http(host,session,{token,ip:source})
  assert.equal(response.status,204)
  const cookie = response.headers['set-cookie']![0]
  assert.ok(/^__Host-prism_beta=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/.test(cookie))
  assert.equal((await http(host,session,{token,ip:source})).status,403)
  const again = await http(host,session,{...owner,method:'POST'})
  assert.equal(again.status,204)
  assert.equal(again.headers['set-cookie'],undefined)
  control({version:'v2'})
  const pinned = await http(host,base+'/access',owner)
  assert.equal(pinned.body.version,'v1')
  assert.equal(pinned.body.mode,'readonly')
  control({invites:[hash(token)],operators:[]})
  assert.equal((await http(host,base+'/access',owner)).status,403)
  await assert.rejects(startApi({...env,P2_ISOLATED:'false'},0),/isolated_mode_required/)
})

test('privacy HTTP checks the owner and version, deletes while streaming and never re-emits a late result',async t=>{
  const pending = latch(), release = latch()
  let paused = false,deleted = false,after = 0,bodySignal:AbortSignal|undefined
  const {owner,host,root,get,post,send,matter,tokens,db} = await fixture(t,{
    async beforeModel({lane,signal}) {
      if (!paused) return
      if (deleted) after++
      if (lane==='body') { bodySignal=signal; pending.resolve(); await release.promise }
    },
  })
  const other = await enter(host,tokens[1],ip())
  const original = command('chat',0,{text:first})
  const answer = await send(original)
  assert.equal(answer.source,'model')
  const detail = await get('/privacy')
  assert.equal(detail.status,200)
  assert.equal(detail.body.version,1)
  assert.equal(detail.body.counts.messages,1)
  assert.equal(detail.body.retention.matterDays,30)
  const file = await get('/export')
  assert.equal(file.status,200)
  assert.ok(file.headers['content-disposition']?.startsWith('attachment'))
  assert.equal(file.body.messages[0].text,first)
  assert.equal((await post({approved:false},'/evaluation')).status,400)
  assert.equal((await post({approved:true},'/evaluation')).status,204)
  const audit = base+'/internal/traces?matterId='+matter
  assert.equal((await http(host,audit,other)).status,403)
  assert.equal((await http(host,audit,owner)).body.reviews.length,1)
  assert.equal((await http(host,root+'/export',other)).status,404)
  const del = {requestId:randomUUID(),expectedVersion:2,expectedScopeRevision:detail.body.scopeRevision,confirm:true}
  assert.equal((await post({...del,expectedVersion:1},'/delete')).status,409)
  assert.equal((await post(del,'/delete')).status,409)
  assert.equal((await post({...del,expectedVersion:1,extra:true},'/delete')).status,400)
  assert.equal((await post('{"requestId":"a","requestId":"b","expectedVersion":1,"confirm":true}','/delete')).status,400)
  assert.equal((await http(host,root+'/delete',{...other,body:{...del,expectedVersion:1}})).status,404)
  const page = audit.replace('/traces?', '/inspection?')
  const inspector = await stream(host,page,owner)
  assert.equal(inspector.statusCode,200)
  let auditText = ''
  for await (const chunk of inspector) auditText+=String(chunk)
  assert.ok(auditText.includes('获准评测副本 1 条') && !auditText.includes(first))
  const events = await stream(host,root+'/events',owner)
  assert.equal(events.statusCode,200)
  const chunks: string[] = []
  events.on('data',part=>chunks.push(String(part)))
  const ended = once(events,'end')
  paused = true
  const running = post(command('chat',1,{text:second}))
  await Promise.race([pending.promise,running.then(()=>assert.fail('no model start'))])
  try {
    del.expectedScopeRevision=(await get('/privacy')).body.scopeRevision
    assert.equal((await post(del,'/delete')).status,204)
    deleted = true
    await ended
  } finally { release.resolve() }
  const final = await running
  assert.notEqual(final.status,200)
  assert.equal(after,0)
  assert.equal(bodySignal?.aborted,true)
  assert.ok(chunks.every(s=>!s.includes('answer_delta') && !s.includes('reply')))
  assert.equal((await post(del,'/delete')).status,204)
  for (const suffix of ['','/privacy','/export','/events']) assert.equal((await get(suffix)).status,404)
  assert.equal((await http(host,audit,owner)).status,404)
  assert.equal((await http(host,page,owner)).status,404)
  assert.equal((await post(original)).status,404)
  assert.equal((await post(command('chat',0,{text:'再次打开'}))).status,404)
  const {rows} = await sql`select 1 from matter_message where matter_id=${matter}
    union all select 1 from agent_run where matter_id=${matter}
    union all select 1 from isolation_trace where matter_id=${matter}`.execute(db)
  assert.equal(rows.length,0)
})

test('an atomic read-only switch preserves a paused task, a committed edit and an earlier deletion',async t=>{
  let calls = 0
  const {send,get,host,post,control,owner,tokens,env,db,matter} = await fixture(t,{async beforeModel(){calls++}})
  const firstRequest = command('chat',0,{text:first})
  await send(firstRequest)
  const edit = command('edit',1,{messageId:firstRequest.requestId,sourceVersion:1,text:second})
  await send(edit)
  const job = task(2)
  const waiting = await send(job)
  assert.equal(waiting.status,'paused')
  const old = pathFor(randomUUID())
  const deleted = await http(host,old+'/commands',{...owner,body:command('chat',0,{text:first})})
  assert.equal(deleted.status,200)
  const revision=(await http(host,old+'/privacy',owner)).body.scopeRevision
  assert.equal((await http(host,old+'/delete',{...owner,body:{requestId:randomUUID(),expectedVersion:1,
    expectedScopeRevision:revision,confirm:true}})).status,204)
  const before = calls
  control({enabled:false})
  const visitor = await http(host,base+'/access')
  assert.equal(visitor.body.mode,'legacy')
  assert.equal(visitor.body.legacyOrigin,env.P2_LEGACY_ORIGIN)
  assert.equal((await http(host,base+'/access',owner)).body.mode,'readonly')
  assert.equal((await http(host,base+'/session',{token:tokens[1]})).status,503)
  assert.equal((await post(command('chat',2,{text:'关闭后不应派发'}))).body.error,'read_only')
  assert.equal((await post(command('task_resume',2,{runId:waiting.runId,runVersion:waiting.runVersion,approved:true}))).status,503)
  assert.equal((await send(job)).runId,waiting.runId)
  assert.equal((await send(edit)).replayed,true)
  assert.equal((await get()).body.messages[0].text,second)
  assert.equal((await get('/export')).body.readonly,true)
  assert.equal((await get('/task/'+waiting.runId)).body.status,'paused')
  assert.equal((await http(host,old,owner)).status,404)
  assert.equal((await post({approved:true},'/evaluation')).status,503)
  assert.equal(calls,before)
  const {rows} = await sql`select 1 from prism_p1.matter where matter_id=${matter}`.execute(db)
  assert.equal(rows.length,0)
  control()
  assert.equal((await http(host,base+'/access',owner)).body.mode,'open')
  assert.equal((await get()).body.activeTask.runId,waiting.runId)
  assert.equal((await send(command('task_resume',2,{runId:waiting.runId,runVersion:waiting.runVersion,approved:true}))).status,'done')
  assert.ok(calls>before)
})

test('another matter cannot export a revoked history copy or recover it after source deletion',async t=>{
  const {host,owner,db}=await fixture(t)
  const {source,target,copyId,label}=await linkedDecisions(host,owner)
  const get = async ()=>(await http(host,target.path,owner)).body.extensions.decision
  const file = async ()=>(await http(host,target.path+'/export',owner)).body.decision
  const before = await get()
  assert.ok(before.versions.some((v:{id:string,readOnly:boolean})=>v.id===copyId && v.readOnly))
  const visible=await file()
  assert.equal(visible.versions.length,1)
  assert.equal(visible.versions[0].id,target.saved)
  assert.ok(!JSON.stringify(visible).includes(label))
  assert.equal((await http(host,source.path+'/delete',{...owner,body:{
    requestId:randomUUID(),expectedVersion:source.version(),confirm:true,
    expectedScopeRevision:(await http(host,source.path+'/privacy',owner)).body.scopeRevision,
  }})).status,204)
  assert.ok(!JSON.stringify(await get()).includes(label))
  assert.ok(!JSON.stringify(await file()).includes(label))
  const {rows}=await sql`select 1 from decision_state where matter_id=${target.matter} and payload like ${'%'+label+'%'}
    union all select 1 from decision_reference where source_matter_id=${source.matter}
    union all select 1 from decision_version where version_id in (${source.saved},${copyId})`.execute(db)
  assert.equal(rows.length,0)
})

test('revoked and expired materials disappear from the live snapshot, export, replay and internal audit',async t=>{
  const {host,owner,send,get,post,server,db,matter}=await fixture(t)
  const {text,config,material}=scenes[0]
  await send(command('decision_init',0,{text,config}))
  const upload = command('material_add',1,{text:material})
  await send(upload)
  const chat = command('chat',1,{text:'见习排班'})
  const reply = await send(chat)
  assert.ok(reply.citations.some((c:{kind:string})=>c.kind==='source'))
  assert.ok(JSON.stringify((await get('/export')).body).includes(material))
  await send(command('material_revoke',2,{id:upload.requestId}))
  assert.equal((await send(chat)).source,'stale')
  assert.ok(!JSON.stringify((await get('/export')).body).includes(material))
  assert.ok(!JSON.stringify((await get()).body).includes(material))
  assert.equal((await http(host,base+'/session',{...owner,method:'POST'})).status,204)
  assert.ok(!JSON.stringify((await get('/export')).body).includes(material))
  assert.ok(!JSON.stringify((await http(host,base+'/internal/traces?matterId='+matter,owner)).body).includes(material))
  await send(command('material_delete',2,{id:upload.requestId}))
  await send(command('material_add',2,{text:material}))
  assert.ok(JSON.stringify((await get('/export')).body).includes(material))
  const damaged='不应导出的错误原文'
  await sql`update retrieval_source d join retrieval_scope s using(scope_id)
    set d.original_text=${damaged} where s.matter_id=${matter}`.execute(db)
  assert.ok(!JSON.stringify((await get('/export')).body).includes(damaged))
  await sql`update retrieval_source d join retrieval_scope s using(scope_id)
    set d.original_text=${material},d.valid_to=null,d.recorded_at=${Date.now()-7*86_400_000}
    where s.matter_id=${matter}`.execute(db)
  // An old backup can lack valid_to. No sweep has executed yet.
  assert.ok(!JSON.stringify((await get('/export')).body).includes(material))
  assert.equal((await get()).body.materials.length,0)
  await server.sweep()
  assert.ok(!JSON.stringify((await get('/export')).body).includes(material))
  assert.equal((await get()).body.materials.length,0)
  assert.equal((await post(upload)).status,200)
  assert.equal((await get()).body.materials.length,0)
})

test('the sixth new session from one address waits, while the five existing sessions remain accessible',async t=>{
  const {host,control}=await fixture(t)
  const tokens = Array.from({length:20},invite)
  control({stage:'pilot',invites:tokens.map(hash),operators:[]})
  const address=ip()
  const sessions=[]
  for (const token of tokens.slice(0,5)) sessions.push(await enter(host,token,address))
  const denied = await http(host,base+'/session',{token:tokens[5],ip:address})
  assert.equal(denied.status,429)
  assert.ok(Number(denied.headers['retry-after'])>0)
  for (const visitor of sessions) assert.equal((await http(host,base+'/session',{...visitor,method:'POST'})).status,204)
  assert.ok(await enter(host,tokens[5],ip()))
})

test('hot close settles an actual in-flight task receipt without projecting the late report',async t=>{
  const pending = latch(), complete = latch()
  let issued=0
  const {control,send,post,db,matter,get}=await fixture(t,{
    modelFor:()=>({
      async *generate() {
        issued++
        pending.resolve()
        await complete.promise
        yield {type:'tool_call',index:0,callId:randomUUID(),name:'report',
          argsJson:JSON.stringify({summary:'迟到的结果',findings:[],open_questions:[]})}
        yield {type:'usage',providerRequestId:randomUUID(),usage:{inputMissTokens:41,inputHitTokens:0,outputTokens:2}}
        yield {type:'done',stopReason:'tool_calls'}
      },
      discardReasoning(){},
    }),
  })
  const {text,config}=scenes[0]
  await send(command('decision_init',0,{text,config}))
  const running=post(task())
  await Promise.race([pending.promise,running.then(()=>assert.fail('no task dispatch'))])
  control({enabled:false})
  complete.resolve()
  const final=await running
  assert.ok(!JSON.stringify(final.body).includes('迟到的结果'))
  assert.equal((await post(command('chat',1,{text:'关闭期间'}))).status,503)
  assert.equal(issued,1)
  const {rows}=await sql<{paid:number}>`select paid from attempt_receipt t join agent_run r using(run_id)
    where r.matter_id=${matter}`.execute(db)
  assert.equal(rows.length,1)
  assert.equal(rows[0].paid,49)
  assert.ok(!JSON.stringify((await get('/export')).body).includes('迟到的结果'))
})

test('duplicate and cancellation can pass an occupied visitor slot, then task starts share one persistent hourly cap',async t=>{
  const entered=latch(), release=latch()
  const secondId=randomUUID()
  let calls=0
  const {post,send,server,env,flags,host,owner,root,get}=await fixture(t,{
    async beforeModel({lane}) {
      if (lane==='body') { entered.resolve(); await release.promise }
    },
    modelFor({lane,scope}) {
      if (scope.matterId===secondId) return lane==='side' ? seededUnderstandingModel() : undefined
      if (lane==='body') return {
        async *generate() { calls++; throw new Error('unexpected_dispatch') },
        discardReasoning(){},
      }
    },
  })
  const first=command('chat',0,{text:plan.erase.messages[0]})
  const running=post(first)
  await Promise.race([entered.promise,running.then(()=>assert.fail('missing body dispatch'))])
  const duplicate=post(first)
  try {
    const denied=await post(command('chat',1,{text:'并发请求'}))
    assert.equal(denied.status,429)
    assert.ok(Number(denied.headers['retry-after'])>=1)
    const stopped=await send(command('chat_cancel',1,{targetRequestId:first.requestId}))
    assert.equal(stopped.source,'cancelled')
  } finally { release.resolve() }
  assert.deepEqual((await running).body,(await duplicate).body)
  assert.equal(calls,0)
  const second=pathFor(secondId)
  const sendAt=(host:string,body:unknown)=>http(host,second+'/commands',{...owner,body})
  const latest=command('chat',1,{text:scenes[0].text})
  const basis={messageId:latest.requestId,version:1}
  for (const cmd of [command('chat',0,{text:'我只有七周，担心导师反馈不及时。'}),latest,
    command('decision_configure',2,{config:{...scenes[0].config,basis}})]) {
    assert.equal((await sendAt(host,cmd)).status,200)
  }
  const job=task()
  const start=await send(job)
  assert.equal(start.status,'paused')
  const decision=command('decision_run',3,{purpose:'profile',tier:'quick',funding:'team',approvedCostLimit:300_000})
  const result=await sendAt(host,decision)
  assert.equal(result.status,200)
  // 每小时 6 次，剖面与任务合计。前面已用 2 次，受理与否都计入。
  for (let i=0;i<4;i++) assert.notEqual((await sendAt(host,task(3))).status,429)
  const denied=await sendAt(host,task(3))
  assert.equal(denied.status,429)
  assert.ok(Number(denied.headers['retry-after'])>3500)
  assert.equal((await sendAt(host,decision)).status,200)
  assert.equal((await get()).body.activeTask.runId,start.runId)
  assert.equal((await send(command('task_cancel',1,{runId:start.runId}))).status,'cancelled')
  await send(command('edit',1,{messageId:first.requestId,sourceVersion:1,text:'仍然可以手动修订'}))
  await server.close()
  const restarted=await startApi({...env,...flags},0)
  try {
    assert.equal((await sendAt(restarted.origin,task(3))).status,429)
    assert.equal((await sendAt(restarted.origin,decision)).status,200)
    assert.equal((await http(restarted.origin,root,owner)).body.messages[0].text,'仍然可以手动修订')
  } finally { await restarted.close() }
})

test('a second upload at matter version zero requires reconfirmation and replay never increments the scope',async t=>{
  const {send,post,get,control}=await fixture(t)
  const first=command('material_add',0,{text:plan.erase.material})
  await send(first)
  const old=(await get('/privacy')).body
  assert.equal(old.version,0)
  assert.equal(old.counts.materials,1)
  assert.ok(old.scopeRevision>=1)
  await send(first)
  assert.equal((await get('/privacy')).body.scopeRevision,old.scopeRevision)
  await send(command('material_add',0,{text:scenes[0].material}))
  const unsafe={requestId:randomUUID(),expectedVersion:0,confirm:true}
  assert.equal((await post(unsafe,'/delete')).status,400)
  assert.equal((await post({...unsafe,expectedScopeRevision:old.scopeRevision},'/delete')).status,409)
  const current=(await get('/privacy')).body
  assert.equal(current.version,0)
  assert.ok(current.scopeRevision>old.scopeRevision)
  assert.equal(current.counts.materials,2)
  control({enabled:false})
  const confirmed={...unsafe,expectedScopeRevision:current.scopeRevision}
  assert.equal((await post(confirmed,'/delete')).status,204)
  assert.equal((await post(confirmed,'/delete')).status,204)
  assert.equal((await get('/privacy')).status,404)
})

test('sharing, revocation and erasure invalidate both confirmations but not an unrelated matter',async t=>{
  const {host,owner,tokens}=await fixture(t)
  const other=await enter(host,tokens[1],ip())
  async function setup(i:number,id=randomUUID() as string,visitor=owner) {
    const matter=pathFor(id),scene=scenes[i]
    const privacy=async()=> {
      const response=await http(host,matter+'/privacy',visitor)
      assert.equal(response.status,200)
      return response.body as {version:number,scopeRevision:number,counts:{references:number}}
    }
    let version=0
    async function send(kind:string,fields:Record<string,unknown>={}) {
      const body=command('decision_'+kind,version,fields)
      const repeat=async()=>http(host,matter+'/commands',{...visitor,body})
      const reply=await repeat()
      assert.equal(reply.status,200,reply.body?.error)
      version=reply.body.version
      return {repeat,id:reply.body.id as string}
    }
    const remove=async (s:Awaited<ReturnType<typeof privacy>>)=> (await http(host,matter+'/delete',{...visitor,
      body:{requestId:randomUUID(),expectedVersion:s.version,expectedScopeRevision:s.scopeRevision,confirm:true}})).status
    await send('init',{text:scene.text,config:scene.config})
    await send('value',{conditionId:scene.config.conditions[0].id,value:0})
    await send('draft',scene.draft)
    const saved=await send('save')
    return {id,privacy,send,remove,versionId:saved.id}
  }
  const source=await setup(0), a=await setup(1), b=await setup(1)
  const unrelated=await setup(1), peer=await setup(0,source.id,other)
  const safe=await unrelated.privacy(), otherSafe=await peer.privacy()
  const grant={sourceMatterId:source.id,sourceTopic:1,versionId:source.versionId,
    conditionId:scenes[0].config.conditions[0].id}
  const old=await source.privacy()
  const link=await a.send('history_grant',grant)
  const after=await source.privacy(), first=await a.privacy()
  assert.equal(after.counts.references,1)
  assert.equal(after.version,old.version)
  assert.ok(after.scopeRevision>old.scopeRevision)
  assert.equal((await link.repeat()).status,200)
  assert.deepEqual(await source.privacy(),after)
  assert.equal(await source.remove(old),409)
  const revoke=await a.send('history_revoke',{referenceId:link.id})
  const revoked=await source.privacy()
  assert.ok(revoked.scopeRevision>after.scopeRevision)
  assert.equal(await source.remove(after),409)
  assert.equal(await a.remove(first),409)
  assert.equal((await revoke.repeat()).status,200)
  assert.deepEqual(await source.privacy(),revoked)
  assert.equal(await a.remove(await a.privacy()),204)
  const removed=await source.privacy()
  assert.equal(removed.counts.references,0)
  assert.equal(await source.remove(revoked),409)
  const used=await b.send('history_grant',grant)
  await b.send('history_use',{referenceId:used.id})
  const target=await b.privacy()
  assert.equal(await source.remove(await source.privacy()),204)
  const remaining=await b.privacy()
  assert.equal(remaining.counts.references,0)
  assert.ok(remaining.scopeRevision>target.scopeRevision)
  assert.equal(await b.remove(target),409)
  assert.deepEqual(await unrelated.privacy(),safe)
  assert.deepEqual(await peer.privacy(),otherSafe)
})

test('a legacy material expiring during a turn is excluded from a mixed search and export before sweeping',async t=>{
  const {server,send,get,matter}=await fixture(t)
  const old=command('material_add',0,{text:'见习排班可查往期记录。'})
  const fresh=command('material_add',0,{text:'见习排班请看本期公告。'})
  await send(old)
  await send(fresh)
  const db=server.db
  const {rows:[scope]}=await sql<{matterId:string,userId:string,topicRevision:number}>`
    select owner_id userId,matter_id matterId,topic topicRevision from matter where matter_id=${matter}`.execute(db)
  const controller=new AbortController()
  const temporary='见习排班仅供这次查阅。'
  const card=await withMaterials(db,scope,controller.signal,[{kind:'web',id:'temp',version:1,text:temporary}],async m=>{
    assert.equal(m.count,3)
    await sql`update retrieval_source set valid_to=null,recorded_at=${Date.now()-7*86_400_000}
      where source_id=${old.requestId}`.execute(db)
    const result=await m.searchMaterials('见习排班')
    const texts=result.hits.map(h=>h.excerpt)
    assert.ok(texts.includes(temporary))
    assert.ok(texts.includes('见习排班请看本期公告。'))
    assert.ok(!JSON.stringify(result).includes('往期记录'))
    controller.abort()
    await assert.rejects(m.searchMaterials('见习排班'))
    return m
  })
  assert.equal(card.rows.length,0)
  await assert.rejects(card.searchMaterials('见习排班'))
  const file=(await get('/export')).body
  assert.deepEqual(file.materials.map((m:{id:string})=>m.id),[fresh.requestId])
  assert.ok(!JSON.stringify(file).includes(temporary))
  const {rows}=await sql`select 1 from retrieval_source where original_text=${temporary}`.execute(db)
  assert.equal(rows.length,0)
})
