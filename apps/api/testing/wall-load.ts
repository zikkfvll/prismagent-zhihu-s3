import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { fork, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { sql } from 'kysely'
import { connect, type Db } from '@prism/db'
import { hash } from '../src/isolation/access.ts'
import type { SlotSample } from '../src/isolation/admission.ts'
import { migrateIsolation } from '../src/isolation/index.ts'
import { arrivals, plan, summarize, type Record as Measurement, type Resources } from './pressure.ts'
import { directory, invite, origin } from './isolation.ts'
import { command, enter, http, pathFor, task } from './beta-http.ts'

const smoke = process.argv.includes('--smoke')
const load = plan.load
const duration = smoke ? 12_000 : load.durationMs
const midpoint = smoke ? 6_000 : load.interruptAtMs
const seed = JSON.parse(readFileSync(new URL('../../../eval/fixtures/phase2/decisions.json',import.meta.url),'utf8')).scenarios[0]
const clock = () => Math.round(performance.now())
const id = (ms:number) => 'load_'+ms+'_'+randomUUID()
const serviceTime = (ms:number) => smoke ? ms/8 : ms
type Visitor = Awaited<ReturnType<typeof enter>>
type Dispatch = {id:string,lane:string,at:number,delay:number}
type Sample = {
  type:string, host:string, acquired:number[], slots:SlotSample[], loop:number, uptimeMs:number,rss:number,
} & Dispatch

function trial() {
  const resources: Resources = {connectionMs:[],loopMs:[],rssBytes:[]}
  const slots: SlotSample[] = []
  const records: Measurement[] = []
  const active = new Map<string,number>()
  const dispatched: Dispatch[] = []
  const receipts = new Map<string,number>()
  const agents = new Set<ChildProcess>()
  function sample(s:Sample,index:number) {
    switch(s.type) {
      case 'batch':
        resources.connectionMs.push(...s.acquired)
        slots.push(...s.slots)
        break
      case 'resource':
        resources.loopMs.push(s.loop)
        resources.rssBytes.push({process:index,uptimeMs:s.uptimeMs,value:s.rss})
        break
      case 'dispatch':
        if (s.delay) active.set(s.id,s.at)
        dispatched.push({id:s.id,lane:s.lane,at:s.at,delay:s.delay})
        break
      case 'returned':
        active.delete(s.id)
        break
    }
  }
  function recordStatus(name:string) { receipts.set(name,(receipts.get(name) ?? 0)+1) }
  async function boot(env:NodeJS.ProcessEnv,index:number) {
    const child = fork(new URL('./load-worker.ts',import.meta.url),[],{env,stdio:['ignore','ignore','inherit','ipc']})
    agents.add(child)
    const events = new EventEmitter()
    child.on('message',(s:Sample) => { sample(s,index); events.emit(s.type,s) })
    child.once('exit',() => { agents.delete(child); events.emit('exit') })
    async function expect(name:string,message?:string) {
      const arrived = once(events,name,{signal:AbortSignal.timeout(90_000)})
      const exited = once(events,'exit')
      if (message) child.send(message)
      return (await Promise.race([arrived,exited.then(()=>{ throw new Error('worker_exited') })]))[0] as Sample
    }
    const {host} = await expect('ready')
    return {host,
      begin:()=>expect('begun','begin'),
      async stop(hard:boolean) {
        await expect('flushed','flush')
        const exit = once(child,'exit',{signal:AbortSignal.timeout(30_000)})
        if (hard) child.kill('SIGKILL')
        else child.send('close')
        await exit
        active.clear()
      },
    }
  }
  return {resources,slots,records,active,dispatched,recordStatus,receipts,boot,
    close(){ for (const agent of agents) agent.kill('SIGKILL') },
  }
}

async function cohort(host:string,tokens:string[]) {
  const visitors = await Promise.all(tokens.map((token,i) => enter(host,token,'192.0.2.'+(i+1))))
  const tasks: {matter:string,visitor:Visitor}[] = []
  const next = arrivals()
  while (tasks.length < visitors.length*2) {
    const row = next()
    if (row.kind !== 'task') continue
    tasks.push({matter:id(serviceTime(row.duration)),visitor:visitors[tasks.length % visitors.length]})
  }
  // Prepare the actual mutable matters through HTTP before the timed trial.
  // New task admissions are still checked against each visitor's hourly cap.
  for (let i=0;i<tasks.length;i+=6) await Promise.all(tasks.slice(i,i+6).map(async ({matter,visitor}) => {
    const {status} = await http(host,pathFor(matter)+'/commands',{...visitor,
      body:command('decision_init',0,{text:seed.text,config:seed.config})})
    assert.equal(status,200)
  }))
  return {visitors,tasks}
}

async function run(db:Db,env:NodeJS.ProcessEnv,level:number,out:string) {
  const tokens = Array.from({length:50},invite)
  const file = env.P2_CONTROL_FILE!
  writeFileSync(file+'.tmp',JSON.stringify({enabled:true,version:'load-v1',stage:'pilot',invites:tokens.map(hash)}),{mode:0o600})
  renameSync(file+'.tmp',file)
  const t = trial()
  const {resources,slots,records,active,dispatched} = t
  try {
    let api = await t.boot(env,0)
    const {visitors,tasks} = await cohort(api.host,tokens)
    let chats = 0,jobs = 0
    const next = arrivals()
    const pending = new Map<string,{visitor:Visitor,requestId:string,kind:'chat'|'task'}>()
    const states = new Map<string,Measurement>()
    let cancelAck = 0, cancelled = '', cancelledRun = '', cancelledRequest = '', atCancel = 0
    let resetting: Promise<void> | undefined
    let restartMs = 0, interruptAt = 0
    await api.begin()
    const began = clock()
    const remaining = () => duration-(clock()-began)
    async function execute() {
      while (remaining()>0) {
        if (resetting) await resetting
        if (remaining()<=0) break
        const row = next(), current = api
        const {kind} = row
        const chat = kind==='chat'
        const index = chat ? chats++ : jobs++
        const visitor = visitors[index % visitors.length]
        // More than two starts per visitor must still reach admission for
        // a real matter. Never turn a rate denial into a missing-matter 404.
        const matter = chat ? id(serviceTime(row.duration)) : tasks[index % tasks.length].matter
        const body = chat ? command('chat',0,{text:plan.erase.messages[index % plan.erase.messages.length]}) : task()
        pending.set(matter,{visitor,requestId:body.requestId,kind})
        let state:Measurement['state'] = 'failed', backoff = 0, responseCode = 0
        const started = clock()
        try {
          const response = await http(current.host,pathFor(matter)+'/commands',{...visitor,body})
          const {status,body:result,headers} = response
          responseCode=status
          const outcome = status===200 ? chat ? result.source : result.status : result?.error
          t.recordStatus(kind+'_'+status+'_'+outcome)
          if (status===429) {
            state='denied'
            backoff=Math.max(1000,Number(headers['retry-after'] ?? 1)*1000)
          } else if (status===200 && (chat ? outcome==='model' : ['paused','done'].includes(outcome))) state='served'
          else backoff=1000
        } catch {
          state = resetting ? 'restart' : 'failed'
          backoff=1000
          t.recordStatus(kind+'_'+state)
        }
        pending.delete(matter)
        const record = {...row,state,elapsedMs:clock()-started,arrivalMs:started-began,responseCode}
        records.push(record)
        states.set(body.requestId,record)
        if (backoff && remaining()>0) await wait(Math.min(backoff,remaining()))
      }
    }
    const bookings = Array.from({length:level},execute)
    await wait(Math.max(0,midpoint-(clock()-began)))
    // A closed-loop client may be observing Retry-After at the midpoint.
    // Record any drift while waiting for the first cancellable model call.
    while (remaining()>0 && !cancelled) {
      const victim = [...active.keys()].find(key=>pending.has(key))
      if (!victim) { await wait(20); continue }
      const {visitor,requestId,kind} = pending.get(victim)!
      const response = await http(api.host,pathFor(victim)+'/commands',{...visitor,
        body:command(kind+'_cancel',0,{targetRequestId:requestId})})
      if (response.status!==200 || (response.body.source ?? response.body.status)!=='cancelled') {
        active.delete(victim)
        continue
      }
      cancelled=victim
      cancelledRequest=requestId
      cancelledRun=response.body.runId
      cancelAck=Date.now()
      const {rows:[row]} = await sql<{n:number}>`select count(*) n from run_attempt where run_id=${cancelledRun}`.execute(db)
      atCancel=row.n
    }
    interruptAt=clock()-began
    resetting=(async ()=>{
      await api.stop(true)
      api=await t.boot(env,1)
      await api.begin()
      restartMs=clock()-began-interruptAt
    })()
    await resetting
    resetting=undefined
    await Promise.all(bookings)
    await api.stop(false)
    if (cancelled) {
      const victim = states.get(cancelledRequest)
      if (!victim) throw new Error('missing_cancelled_request')
      victim.state='cancelled'
    }
    const {rows:[run]} = await sql<{n:number,status:string}>`select count(a.run_id) n,max(r.status) status
      from agent_run r left join run_attempt a using(run_id) where r.run_id=${cancelledRun}`.execute(db)
    const after = dispatched.filter(s=>s.id===cancelled && s.at>cancelAck).length
    const summary = summarize(level,records,slots,Math.max(after,run.n-atCancel),resources)
    if (!cancelled || run.status!=='cancelled') summary.failures.push('cancellation_unverified')
    const result = {
      ...summary,interruptedAtMs:interruptAt,restartMs,wallMs:clock()-began,cancelled:run.status,
      attemptsAtCancel:atCancel,attemptsAfterRestart:run.n,dispatchAfterCancel:after,
      peakWaiting:Math.max(0,...slots.map(s=>s.waiting)),statusCounts:Object.fromEntries(t.receipts),
      calls:Object.fromEntries(['body','task','guard','side','rewrite'].map(lane=>
        [lane,dispatched.filter(s=>s.lane===lane).length])),
    }
    writeFileSync(join(out,'level-'+level+'.json'),JSON.stringify({
      result,records,slots,resources,cancelAck,
      dispatched:dispatched.map(({id,lane,delay,at})=>({lane,delay,at,victim:id===cancelled})),
    }),{mode:0o600})
    return result
  } finally { t.close() }
}

if (import.meta.main) {
  const env:NodeJS.ProcessEnv = {
    ...process.env,P1_DB_NAME:'prism_p1_beta',P2_ISOLATED:'true',MODEL_MODE:'fake',ZHIHU_MODE:'fake',
    FEATURE_DECISIONS:'true',FEATURE_TASK_MODE:'true',FEATURE_MEMORY_CHAT:'true',FEATURE_RETRIEVAL_CHAT:'true',
    P2_ORIGIN:origin,P2_LEGACY_ORIGIN:'https://example.test',P2_TRUSTED_PROXY:'127.0.0.1',
  }
  const db = connect(env)
  try {
    if (process.env.P2_LOCAL_REHEARSAL!=='true') throw new Error('local_rehearsal_required')
    await migrateIsolation(db)
    const dir = env.P2_JOURNAL_DIR = await directory(db)
    const control = env.P2_CONTROL_FILE = join(dir,'pressure-control.json')
    const {rows} = await sql`select 1 from isolation_member limit 1`.execute(db)
    if (rows.length && !existsSync(control)) throw new Error('use_empty_load_schema')
    const out = join(homedir(),'.prismagent','beta-load',String(Date.now()))
    mkdirSync(out,{mode:0o700,recursive:true})
    const results = []
    for (const level of smoke ? [4] : load.levels) {
      const result = await run(db,env,level,out)
      console.log(JSON.stringify({clock:smoke?'smoke':'wall',...result}))
      results.push(result)
    }
    const failed = results.findIndex(r=>r.failures.length)
    console.log(JSON.stringify({clock:smoke?'smoke':'wall',lastPassingLevel:failed<0?results.at(-1)?.level:
      failed===0?0:results[failed-1].level,raw:out}))
  } finally { await db.destroy() }
}
