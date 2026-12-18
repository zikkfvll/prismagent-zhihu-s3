import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Model, ModelRequest } from '@prism/agent-core'
import { connect } from '@prism/db'
import { sql } from 'kysely'
import { startApi } from '../../src/start.ts'
import type { ApiOptions } from '../../src/routes/types.ts'
import { paragraph, scripted } from '../wiring.ts'
import { audit, type Row } from './accounting.ts'
import { sample, spec, type Group, type Lane } from './frozen.ts'

// 仅接受本机公开测试库的端口。没有通用环境透传、上游选择、转发 URL 或密钥入口。
const env = {P1_DB_PORT:process.env.P1_DB_PORT,MODEL_MODE:'fake',ZHIHU_MODE:'fake',
  FEATURE_MEMORY_CHAT:'true',FEATURE_RETRIEVAL_CHAT:'true',FEATURE_TASK_MODE:'true'}

export async function preflight() {
  const db = connect(env)
  try {
    const {rows:[row]} = await sql<{version:string,busy:number}>`select version() version,
      exists(select 1 from agent_run r where r.team_id='team' and (r.status in ('running','paused') or
        exists(select 1 from run_attempt a where a.run_id=r.run_id and a.settlement='started'))) or
      exists(select 1 from memory_outbox) busy`.execute(db)
    assert.match(row.version,/^8\.4\./u)
    assert.equal(row.busy,0,'请使用没有其他在途运行和待发撤销的独立测试库')
    return row.version
  } finally { await db.destroy() }
}

export interface Visitor {matter:string,cookie:string,version:number}

export async function group<T>(key:Group,rows:Row[],run:(host:Host)=>Promise<T>) {
  const host = await openHost(key,rows)
  try { return await run(host) }
  finally { await host.server.close() }
}

export type Host = Awaited<ReturnType<typeof openHost>>
async function openHost(key:Group,rows:Row[]) {
  const options:ApiOptions = {}
  const server = await startApi(env,0,options)
  const base = server.origin+'/api/p1'
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+\/api\/p1$/u)
  const address = (v:Visitor) => base+'/matters/'+v.matter
  function local(url:string,init:RequestInit) {
    assert.equal(new URL(url).origin,server.origin)
    return fetch(url,{...init,redirect:'error',signal:init.signal??AbortSignal.timeout(30_000)})
  }
  async function open() {
    const r = await local(base+'/session',{method:'POST'})
    assert.equal(r.status,204)
    return {cookie:r.headers.get('set-cookie')!.split(';')[0],matter:randomUUID(),version:0}
  }
  async function snapshot(v:Visitor,taskId?:string) {
    const r = await local(address(v)+(taskId ? '/task/'+encodeURIComponent(taskId) : ''),{headers:{cookie:v.cookie}})
    assert.equal(r.status,200)
    const body = await r.json()
    if (!taskId) v.version = body.version
    return body
  }
  async function post(v:Visitor,command:object) {
    const body = JSON.stringify({topic:1,requestId:randomUUID(),expectedVersion:v.version,...command})
    const r = await local(address(v)+'/commands',{method:'POST',headers:{'content-type':'application/json',cookie:v.cookie},body})
    const data = await r.json()
    assert.equal(r.status,200,key+' '+data.error)
    return data
  }
  async function chat(v:Visitor,text:string,script:Script={},params:object={}) {
    const probe = install(options,script)
    const command = {kind:'chat',text,requestId:randomUUID(),expectedVersion:v.version,...params}
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)])
    try {
      const stream = await local(address(v)+'/events',{signal,headers:{cookie:v.cookie}})
      assert.equal(stream.status,200)
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
      const start = performance.now()
      const [result,events] = await Promise.all([post(v,command),collect(reader,v,command.requestId,start)])
      const complete = performance.now()-start
      const reads = script.reads?.length ?? 0
      assert.equal(events.reads,reads)
      assert.equal(probe.inputs.length,reads+1)
      assert.equal(probe.inputs[0].hasSearch,!!reads)
      assert.ok(probe.inputs.every(x=>x.memory===!!script.memory))
      if (script.revoke) {
        assert.equal(result.source,'stale')
        assert.equal(events.final.reason,'security_abort')
        assert.equal(events.text.length,0)
        assert.ok(!result.reply && !result.citations)
        assert.equal(probe.revoked,true)
      } else {
        assert.equal(result.source,'model')
        assert.equal(events.final.type,'reply')
        assert.ok(events.final.runId===result.runId)
        assert.ok(isDeepStrictEqual(events.final.reply,result.reply))
        assert.ok(isDeepStrictEqual(events.final.citations,result.citations))
      }
      const clock = script.timing && {lane:script.timing,first:events.first,complete}
      const row=await audit(server.db,key,result.runId,reads,clock)
      if (script.revoke) {
        assert.equal(row.zero,1)
        assert.equal(row.guards,1)
      } else {
        assert.equal(row.zero,0)
        assert.equal(row.status,'done')
      }
      rows.push(row)
      const view = await snapshot(v)
      return {result,view,command,events,probe}
    } finally {
      controller.abort()
      delete options.modelFor
      delete options.beforeModel
      delete options.originals
    }
  }
  return {server,options,open,snapshot,post,chat}
}

async function collect(reader:ReadableStreamDefaultReader<string>,v:Visitor,id:string,start:number) {
  let buffer='',text='',first=0,reads=0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error('SSE 提前结束')
    buffer+=chunk.value
    const frames = buffer.split('\n\n')
    buffer=frames.pop()!
    for (const frame of frames) {
      const line=frame.split('\n').find(s=>s.startsWith('data:'))
      if (!line) continue
      const e=JSON.parse(line.slice(5))
      assert.ok(e.matterId===v.matter)
      if (e.type==='refresh') return {first,reads,text,final:e}
      assert.ok(e.requestId===id)
      assert.notEqual(e.type,'reset')
      if (e.type==='reading_material') {
        assert.equal(first,0)
        reads++
      }
      if (e.type==='answer_delta' && e.text.trim()) {
        first ||= performance.now()-start
        text+=e.text
      }
      if (e.type==='reply') return {first,reads,text,final:e}
    }
  }
}

interface Script {
  memory?:string
  conflict?:typeof sample.M1[number]
  revoke?:()=>Promise<void>
  permission?:object
  temporary?:typeof sample.R1.temporary[number]
  reads?:string[]
  excerpt?:string
  timing?:Lane
}
function correction(c:typeof sample.M1[number]):Model {
  return {async *generate(req,signal,first) {
    signal.throwIfAborted()
    const {ref,text}=JSON.parse(req.messages[0].content).user_messages.at(-1)
    const change={...c.side,from:{ref,quote:text}}
    const boundaries={corrections:[change],refusals:[],reopened:[],stop_asking:false}
    first?.('text')
    yield {type:'text_delta',text:JSON.stringify({boundaries,ops:[]})}
    yield {type:'usage',providerRequestId:randomUUID(),usage:{inputMissTokens:80,inputHitTokens:0,outputTokens:20}}
    yield {type:'done',stopReason:'stop'}
  },discardReasoning(){}}
}
function install(options:ApiOptions,s:Script) {
  const inputs:{memory:boolean,hasSearch:boolean,toolBody:string}[]=[]
  const probe={inputs,revoked:false,visits:0}
  options.originals=async ({permission})=>{
    probe.visits++
    const data=s.temporary
    assert.ok(data)
    assert.deepEqual(permission,data.request)
    return data.originals.map(doc=>({...doc,kind:'zhihu' as const}))
  }
  options.beforeModel=async ({lane})=>{
    if (lane===spec.M1.revokeBefore && s.revoke && !probe.revoked) {
      await s.revoke()
      probe.revoked=true
    }
  }
  options.modelFor=({lane})=>{
    if (lane==='side' && s.conflict) return correction(s.conflict)
    if (lane!=='body') return
    return scripted((req:ModelRequest)=>{
      const query=s.reads?.[inputs.length]
      inputs.push({hasSearch:req.tools.some(t=>t.function.name==='search_materials'),
        memory:req.messages.some(m=>m.content.includes('<memory_block>')),
        toolBody:req.messages.filter(m=>m.role==='tool').map(m=>m.content).join('')})
      if (query) return {name:'search_materials',args:{query}}
      if (s.permission) return {name:'request_permission',args:{request:s.permission}}
      const text=s.memory ? '“'+s.memory+'”' : s.excerpt ?? spec.chat.plain
      const ref=s.memory ? spec.M1.ref : s.excerpt ? spec.R1.ref : undefined
      const answer=paragraph(req,text,ref ? [ref] : [])
      if ('question' in answer.args) assert.equal(answer.args.question,spec.chat.question)
      if (s.conflict) answer.args.segments.push({text:spec.M1.neutral,cites:[]})
      return answer
    })
  }
  return probe
}
