import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { migrateMemory } from '@prism/memory/mysql'
import { migrateRetrieval } from '@prism/retrieval'
import { connect, migrateSearch } from '@prism/db'
import { startApi } from '../src/start.ts'
import type { ApiOptions } from '../src/routes/types.ts'

let setup:Promise<void>|undefined
async function migrate() {
  const db = connect()
  try { await migrateMemory(db); await migrateRetrieval(db); await migrateSearch(db) } finally { await db.destroy() }
}

export async function fixture(t:TestContext,options:ApiOptions={},enabled=true) {
  const env = {...process.env,FEATURE_MEMORY_CHAT:String(enabled),FEATURE_RETRIEVAL_CHAT:String(enabled),FEATURE_TASK_MODE:String(enabled)}
  await (setup ??= migrate())
  const server = await startApi(env,0,options)
  t.after(server.close)
  const base = server.origin + '/api/p1', matterId = randomUUID()
  const root = base + '/matters/' + matterId
  const session = async () => {
    const response = await fetch(base+'/session',{method:'POST'})
    assert.equal(response.status,204)
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  const cookie = await session()
  const get = (path='',as=cookie) => fetch(root+path,{headers:{cookie:as}})
  const snapshot = async () => { const r = await get(); assert.equal(r.status,200); return r.json() }
  const post = (input:object,as=cookie) => fetch(root+'/commands',{method:'POST',
    headers:{cookie:as,'content-type':'application/json'},body:JSON.stringify({requestId:randomUUID(),topic:1,...input})})
  const send = async (input:object) => {
    const r = await post(input)
    const body = await r.json()
    assert.equal(r.status,200,JSON.stringify(body))
    return body
  }
  return {base,matterId,server,root,env,cookie,session,get,snapshot,post,send}
}
export const first = {kind:'chat',text:'我喜欢清晨',expectedVersion:0,requestId:'start'}
export const job = {kind:'task_start',tier:'quick',funding:'team',plan:['核资料','写报告'],approvedCostLimit:300_000,expectedVersion:1}


export const rights = {retain:true,excerpt:true,recommend:true,cite:true,crossDomain:false}
export const grant = {kind:'memory_grant',expectedConsentVersion:0,rights,expectedVersion:1}
export const save = {kind:'memory_save',expectedConsentVersion:1,messageId:'start',sourceVersion:1,quote:first.text,expectedVersion:1}

export function barrier() {
  let open!:()=>void
  const wait = new Promise<void>(resolve=>{ open=resolve })
  return {open,wait}
}
export async function listen(root:string,cookie:string,lastId?:string) {
  const ctrl = new AbortController()
  const reply = await fetch(root+'/events',{signal:ctrl.signal,headers:{cookie,...lastId ? {'Last-Event-ID':lastId} : {}}})
  assert.equal(reply.status,200)
  const reader = reply.body!.getReader(), decoder = new TextDecoder()
  let input = ''
  async function next() {
    for (;;) {
      const end = input.indexOf('\n\n')
      if (end < 0) {
        const {done,value} = await reader.read()
        if (done) throw new Error('event stream ended')
        input += decoder.decode(value,{stream:true})
        continue
      }
      const data = input.slice(0,end).split('\n').find(line=>line.startsWith('data:'))
      input = input.slice(end+2)
      if (data) return JSON.parse(data.slice(5))
    }
  }
  return {next,close:()=>ctrl.abort()}
}

type Model = import('@prism/agent-core').Model
type Request = import('@prism/agent-core').ModelRequest

export function scripted(response:(req:Request)=>{name:string,args:unknown}):Model {
  return {
    async *generate(req,signal,first) {
      signal.throwIfAborted()
      const {name,args} = response(req)
      first?.('tool')
      yield {type:'tool_call',name,argsJson:JSON.stringify(args),callId:randomUUID(),index:0}
      yield {type:'usage',providerRequestId:randomUUID(),usage:{inputMissTokens:80,inputHitTokens:0,outputTokens:20}}
      yield {type:'done',stopReason:'tool_calls'}
    },
    discardReasoning(){},
  }
}
export function paragraph(req:Request,text:string,cites:string[]=[]) {
  const ask = req.tools.find(t=>t.function.name === 'ask_user')
  const segments = [{text,cites}]
  if (!ask) return {name:'answer',args:{segments,next:[]}}
  const target = (ask.function.parameters.properties as {target:{enum:string[]}}).target.enum[0]
  return {name:'ask_user',args:{target,question:'接下来最想核对哪一点？',segments}}
}
