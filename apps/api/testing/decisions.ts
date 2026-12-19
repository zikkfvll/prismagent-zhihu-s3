import assert from 'node:assert/strict'
import { randomUUID,createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { sql } from 'kysely'
import type { Config, Decision, DecisionReceipt, Draft, Job } from '@prism/contracts/decision'
import { connect, migrateDecision, type Db } from '@prism/db'
import { migrateRetrieval } from '@prism/retrieval'
import type { Model } from '@prism/model'
import type { FakeOptions } from '@prism/search-mcp'
import { decisionOptions } from '../src/decision/index.ts'
import type { Options } from '../src/decision/types.ts'
import type { ApiOptions } from '../src/routes/types.ts'
import { startApi } from '../src/start.ts'

type Case = {
  id:string,text:string,revision:string,refusal:string,config:Config,query:string,
  web:string[],material:string,expectedWeeks:number[],draft:Omit<Draft,'declined'>,alternative:string,
}
const raw=readFileSync(new URL('../../../eval/fixtures/phase2/decisions.json',import.meta.url))
assert.equal(createHash('sha256').update(raw).digest('hex'),'140bebc21a0410dbf43aac3163f0bdf89b768542e3a53c7c69b76c65468dfb48')
export const {scenarios,deliveryProbes}=JSON.parse(raw.toString()) as {
  scenarios:Case[],deliveryProbes:{claim:string,source:string,allowed:boolean}[],
}
export const quick={kind:'decision_run',tier:'quick',funding:'team',approvedCostLimit:300_000}
export function provider(id:'alpha'|'beta',text:string,respond?:FakeOptions['respond']) {
  return {records:[{sourceId:id,title:'离线示例',text,url:'https://'+id+'.example/test',
    addresses:['1.1.1.1'],robots:'allow' as const}],respond}
}

// split 时把一条消息按句号拆成两段原话，一轮就有两份不重叠的证据。
export function seededUnderstandingModel(split=false):Model {
  return {
    async *generate(req) {
      const payload=JSON.parse(req.messages[0].content) as {user_messages:{ref:string,text:string}[]}
      const current=payload.user_messages.at(-1)
      if (!current) throw new Error('missing_user_message')
      const quotes=split ? current.text.split('。').filter(Boolean).slice(0,2) : [current.text]
      const coverage=quotes.flatMap(q=>['p','c','v','l','a','u'].map(dim=>[dim,3,current.ref,q,q.slice(0,14)]))
      yield {type:'text_delta' as const,text:JSON.stringify({boundaries:{corrections:[],refusals:[],reopened:[],stop_asking:false},ops:[],cov:coverage})}
      yield {type:'usage' as const,providerRequestId:randomUUID(),usage:{inputMissTokens:40,inputHitTokens:0,outputTokens:20}}
      yield {type:'done' as const,stopReason:'stop' as const}
    },
    discardReasoning() {},
  }
}

export async function fixture(t:TestContext,overrides:Options={},extra:ApiOptions={}) {
  const env:NodeJS.ProcessEnv={...process.env,FEATURE_DECISIONS:'true',FEATURE_TASK_MODE:'true',
    FEATURE_RETRIEVAL_CHAT:'true',FEATURE_CLAIM_CHECK:'true',FEATURE_MEMORY_CHAT:'false'}
  const db=connect()
  try {await migrateDecision(db);await migrateRetrieval(db)}
  finally {await db.destroy()}
  const open=()=>startApi(env,0,{
    ...decisionOptions(env,overrides),
    modelFor:({lane})=>lane==='side' ? seededUnderstandingModel() : undefined,
    ...extra,
    // 决策任务的故障注入不作用于准备账本的聊天。
    safety:extra.safety?.reserve ? {...extra.safety,reserve:input=>input.profile.mode==='task'
      ? extra.safety!.reserve!(input) : Promise.resolve(()=>{})} : extra.safety,
  })
  let api=await open()
  t.after(()=>api.close())
  const session=async()=>{
    const r=await fetch(api.origin+'/api/p1/session',{method:'POST'})
    assert.equal(r.status,204)
    return r.headers.get('set-cookie')!.split(';')[0]
  }
  const cookie=await session()
  function matter(id=randomUUID() as string,as=cookie) {
    const url=()=>api.origin+'/api/p1/matters/'+id
    let version=0
    const get=(path='')=>fetch(url()+path,{headers:{cookie:as}})
    const snapshot=async()=>{
      const r=await get()
      assert.equal(r.status,200)
      const body=await r.json()
      version=body.version
      return body
    }
    const post=(cmd:object)=>fetch(url()+'/commands',{method:'POST',headers:{cookie:as,'content-type':'application/json'},
      body:JSON.stringify({topic:1,requestId:randomUUID(),expectedVersion:version,...cmd})})
    const send=async(cmd:object):Promise<DecisionReceipt>=>{
      const r=await post(cmd), receipt=await r.json()
      assert.equal(r.status,200,JSON.stringify(receipt))
      if (!('kind' in cmd && cmd.kind==='material_add')) version=Math.max(version,receipt.version ?? 0)
      return receipt
    }
    const chat=async(text:string)=>{
      const messageId=randomUUID()
      await send({kind:'chat',requestId:messageId,text})
      const {progress}=await snapshot()
      return {basis:{messageId,version:1},progress}
    }
    return {id,get,post,send,snapshot,chat,version:()=>version,
      view:async():Promise<Decision>=>(await snapshot()).extensions.decision,
      init:(x:Case,config:Config=x.config)=>send({kind:'decision_init',text:x.text,config}),
      initProfile:async(x:Case,config:Config=x.config)=>{
        const first=await chat(`我只有${x.config.weekLimit}周，担心${x.config.conditions[0].label}会影响进度。`)
        const {basis,progress}=await chat(x.text)
        assert.ok(progress.ready && progress.understanding>=60)
        await send({kind:'decision_configure',config:{...config,basis}})
        return {basis,first:first.basis}
      },
    }
  }
  const peer=async()=>{
    const second=await open()
    t.after(()=>second.close())
    return second
  }
  return {env,session,matter,peer,db:()=>api.db,restart:async()=>{await api.close();api=await open()},sweep:()=>api.sweep()}
}

export async function accounts(db:Db,job:Job) {
  const {rows} = await sql<{layer:string,settled:string,reserved:string,pending:string,available:string}> `
    select h.layer,sum(h.settled) settled,sum(h.reserved) reserved,sum(h.pending) pending,
      min(cast(b.cap as signed)-b.settled-b.reserved-b.pending) available
    from attempt_hold h join budget_bucket b using(layer,payer,subject_key,period)
    where h.run_id=${job.runId} group by h.layer order by h.layer`.execute(db)
  assert.deepEqual(rows.map(r=>r.layer),['run','team','user'])
  for (const r of rows) {
    for (const key of ['settled','reserved','pending'] as const) assert.equal(Number(r[key]),job.budget[key])
    assert.ok(Number(r.available)>=0)
  }
  assert.equal(job.budget.reserved,0)
  const {rows:[count]}=await sql<{calls:number,actions:number,status:string}>`
    select calls,actions,status from agent_run where run_id=${job.runId}`.execute(db)
  return count
}

export function blocker() {
  let open!:()=>void, notify!:()=>void
  const started=new Promise<void>(resolve=>{notify=resolve})
  const halt=new Promise<void>(resolve=>{open=resolve})
  return {started,open,async hold(){notify();await halt}}
}
