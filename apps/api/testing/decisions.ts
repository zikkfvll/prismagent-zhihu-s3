import assert from 'node:assert/strict'
import { randomUUID,createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { sql } from 'kysely'
import type { Config, Decision, DecisionReceipt, Draft, Job } from '@prism/contracts/decision'
import { connect, migrateDecision, type Db } from '@prism/db'
import { migrateRetrieval } from '@prism/retrieval'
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

export async function fixture(t:TestContext,overrides:Options={},extra:ApiOptions={}) {
  const env:NodeJS.ProcessEnv={...process.env,FEATURE_DECISIONS:'true',FEATURE_TASK_MODE:'true',
    FEATURE_RETRIEVAL_CHAT:'true',FEATURE_CLAIM_CHECK:'true',FEATURE_MEMORY_CHAT:'false'}
  const db=connect()
  try {await migrateDecision(db);await migrateRetrieval(db)}
  finally {await db.destroy()}
  const open=()=>startApi(env,0,{...decisionOptions(env,overrides),...extra})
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
    return {id,get,post,send,snapshot,version:()=>version,
      view:async():Promise<Decision>=>(await snapshot()).extensions.decision,
      init:(x:Case,config:Config=x.config)=>send({kind:'decision_init',text:x.text,config}),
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
