import type { IncomingMessage, ServerResponse } from 'node:http'
import { uniqueKeys } from '@prism/agent-core'
import { digest, identifier } from '@prism/agent-core/run-store'
import type { Db } from '@prism/db'
import type { Boundary } from '../isolation/server.ts'
import { sessionFor } from '../session/index.ts'
import { commands } from './commands.ts'
import { listMatters } from './ledger.ts'
import { modelAccess, setModelAccess } from '../model-access.ts'
import { userId } from './store.ts'
import { fail, features, type ApiOptions, type Command, type Context, type Event } from './types.ts'

async function body(req:IncomingMessage,turn:boolean) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(400,'invalid')
  const parts:Buffer[] = []
  let length = 0
  for await (const part of req.iterator({destroyOnReturn:false})) {
    length += part.length
    if (length > 400_000) { req.resume(); fail(413,'too_large') }
    parts.push(part)
  }
  let c:Command
  try {
    const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts))
    uniqueKeys(raw)
    c = JSON.parse(raw)
  } catch { fail(400,'invalid') }
  if (!c || typeof c !== 'object' || Array.isArray(c) || identifier(c.requestId).startsWith('__prism_')) fail(400,'invalid')
  if (turn && c.kind === undefined) c.kind = 'chat'
  if (turn && c.kind !== 'chat' || typeof c.kind !== 'string') fail(400,'invalid')
  const cancel = c.kind === 'chat_cancel' || c.kind === 'task_cancel'
  if ((!cancel || c.topic !== undefined) && (!Number.isSafeInteger(c.topic) || c.topic < 1) ||
    !cancel && (!Number.isSafeInteger(c.expectedVersion) || c.expectedVersion < 0)) fail(400,'invalid')
  return c
}
function json(res:ServerResponse,status:number,result:unknown) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(result))
}
async function accessBody(req:IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(400,'invalid')
  const parts:Buffer[] = []
  for await (const part of req.iterator({destroyOnReturn:false})) {
    if ((parts.reduce((n,p)=>n+p.length,0) + part.length) > 4096) { req.resume(); fail(413,'too_large') }
    parts.push(part)
  }
  try {
    const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)); uniqueKeys(raw)
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value,'key') ||
      Object.keys(value).length !== 1 || (value.key !== null && typeof value.key !== 'string')) fail(400,'invalid')
    return value.key as string|null
  } catch (e) { if (e instanceof Error && e.message === 'invalid') throw e; fail(400,'invalid') }
}
function rejected(res:ServerResponse,err:unknown) {
  const e = (err instanceof Error ? err : new Error('unavailable')) as Error & {statusCode?:number,retryAfter?:number,task?:unknown}
  const known:Record<string,number> = {invalid:400,unauthenticated:401,permission:403,not_found:404,conflict:409,
    expired:409,stale:409,stale_version:409,source_unavailable:409,grant_mismatch:409,stale_index:409}
  const status = e?.statusCode ?? (e instanceof RangeError ? 400 : Object.hasOwn(known,e?.message) ? known[e.message] : 503)
  if (status === 429) res.setHeader('Retry-After',String(Math.max(1,Math.ceil(e.retryAfter ?? 1))))
  const error = status === 429 ? 'rate_limited' : (e.statusCode || Object.hasOwn(known,e.message)) &&
    /^[a-z_]{1,64}$/.test(e.message) ? e.message : status === 400 ? 'invalid' : 'unavailable'
  json(res,status,{error,...(error === 'migration_required' && {task:e.task})})
}
const stream = ({scope,session}:Context) => digest([scope,session.tokenHash])
export function routes(db:Db,env:NodeJS.ProcessEnv,options:ApiOptions,boundary?:Boundary) {
  const clients = new Map<string,Set<ServerResponse>>()
  let seq = 0, stopped = false
  function emit(ctx:Context,event:Event,only?:ServerResponse) {
    if (boundary && !boundary.canPublish(ctx.scope)) return
    const receivers = only ? [only] : clients.get(stream(ctx))
    if (!receivers) return
    const payload = JSON.stringify({...event,matterId:ctx.scope.matterId,seq:++seq})
    for (const res of receivers ?? []) {
      if (res.writableLength > 256_000) res.destroy()
      else if (!res.destroyed) res.write('id: '+seq+'\ndata: '+payload+'\n\n')
    }
  }
  function subscribe(ctx:Context,req:IncomingMessage,res:ServerResponse,current?:()=>boolean) {
    const key = stream(ctx)
    const set = clients.get(key) ?? new Set<ServerResponse>()
    set.add(res)
    clients.set(key,set)
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'})
    res.write(': connected\n\n')
    if (req.headers['last-event-id']) emit(ctx,{type:'refresh'},res)
    const keep = setInterval(()=>{
      if (current && !current()) res.end()
      else res.write(': alive\n\n')
    },15_000).unref()
    res.on('close',()=>{
      clearInterval(keep)
      set.delete(res)
      if (!set.size) clients.delete(key)
    })
  }
  const service = commands(db,env,options,emit)
  function createSession(req:IncomingMessage) {
    const local = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?$/.test(options.origin ?? 'http://'+req.headers.host)
    return sessionFor(db,req.headers.cookie,!local,true,()=>service.newSession?.(req))
  }
  async function handle(req:IncomingMessage,res:ServerResponse) {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    try {
      if (stopped) fail(503,'unavailable')
      const site = req.headers['sec-fetch-site'], origin = req.headers.origin
      if (site && site !== 'same-origin' && site !== 'none' || origin && origin !== (options.origin ?? 'http://'+req.headers.host)) fail(403,'permission')
      const verified = await boundary?.open(req,res,service.snapshot)
      if (verified === 'handled') return
      if (!boundary && req.method === 'POST' && req.url === '/api/p1/session') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) fail(400,'invalid')
        if (options.safety?.allow && !await options.safety.allow(req)) fail(403,'permission')
        const {setCookie} = await createSession(req)
        if (setCookie) res.setHeader('Set-Cookie',setCookie)
        res.writeHead(204).end()
        return
      }
      const [pathname,queryString] = (req.url ?? '').split('?',2)
      const match = /^\/api\/p1\/matters\/([\w-]{1,64})(?:\/(commands|turns|events|task\/([\w-]{1,64})|materials\/([\w-]{1,64})))?$/.exec(pathname)
      const flags = pathname === '/api/p1/features'
      const modelAccessPath = pathname === '/api/p1/model-access'
      const directory = pathname === '/api/p1/matters'
      if (!match && !flags && !directory && !modelAccessPath) fail(404,'not_found')
      const [,matterId,action,task,materialId] = match ?? []
      const post = action === 'commands' || action === 'turns'
      if (req.method !== (post || modelAccessPath && req.method === 'POST' ? 'POST' : 'GET')) fail(404,'not_found')
      const session = verified ?? (await sessionFor(db,req.headers.cookie,false,false)).session
      if (options.safety?.allow && !await options.safety.allow(req,session)) fail(403,'permission')
      if (flags) return json(res,200,features(env))
      const owner = await userId(db,session)
      if (modelAccessPath) {
        if (!boundary || (env.MODEL_MODE ?? 'fake') !== 'live') fail(404,'not_found')
        await boundary.modelAccessAllowed(owner,req.method === 'POST')
        const value = req.method === 'POST' ? await accessBody(req) : undefined
        await boundary.modelAccessAllowed(owner,req.method === 'POST')
        const result = req.method === 'POST' ? await setModelAccess(db,owner,env,value!) : await modelAccess(db,owner,env)
        await boundary.modelAccessAllowed(owner,req.method === 'POST')
        return json(res,200,result)
      }
      if (directory) {
        const validate = await boundary?.observeDirectory(owner)
        const result = await listMatters(db,session,options,env)
        if (boundary) for (const {matterId,topic} of result.matters) {
          await options.safety?.check?.(db,{userId:owner,matterId,topicRevision:topic})
        }
        validate?.(result.matters)
        return json(res,200,result)
      }
      const command = post && await body(req,action === 'turns')
      const current = await db.selectFrom('matter').select('topic').where('owner_id','=',owner).where('matter_id','=',matterId).executeTakeFirst()
      const scope = {userId:owner,matterId,topicRevision:current?.topic ?? 1}
      const ctx = {db,scope,session}
      await options.safety?.check?.(db,scope)
      if (command && command.topic !== undefined && command.topic !== scope.topicRevision) fail(409,'conflict')
      const valid = boundary?.observe(scope,res,action === 'events',service.abort)
      if (action === 'events') return subscribe(ctx,req,res,valid)
      const versionParam = materialId && queryString ? new URLSearchParams(queryString).get('version') : null
      const materialVersion = versionParam !== null ? (/^[1-9]\d{0,8}$/.test(versionParam) ? Number(versionParam) : fail(400,'invalid')) : undefined
      const result = command ? await service.submit(ctx,req,command) : task ?
        await service.inspect(ctx,task) : materialId ?
        await service.material(ctx,materialId,materialVersion) : await service.snapshot(ctx)
      if (boundary) await options.safety?.check?.(db,scope)
      if (valid && !valid()) fail(404,'not_found')
      json(res,200,result)
    } catch (error) {
      req.resume()
      if (!res.headersSent) rejected(res,error)
    }
  }
  let pending:Promise<void>|undefined
  function sweep(background=false,boot=false) {
    const run = () => service.sweep(background,boot)
    return pending ??= (boundary ? boundary.context(run) : run()).finally(()=>{pending=undefined})
  }
  const interval = options.sweepMs === 0 ? undefined : setInterval(()=>{
    void sweep().catch(()=>console.error('任务回收失败，下次扫描重试'))
  },options.sweepMs ?? 60_000).unref()
  return {handle:boundary ? (req:IncomingMessage,res:ServerResponse)=>boundary.context(()=>handle(req,res)) : handle,
    sweep,session:createSession,status:()=>({ ...service.status(), ...(boundary?.status() ?? {}) }),async close() {
      stopped = true
      clearInterval(interval)
      for (const set of clients.values()) for (const res of set) res.end()
      const closing = service.close()
      boundary?.close()
      await closing
      await pending?.catch(()=>{})
    }}
}
